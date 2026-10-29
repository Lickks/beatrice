"""第 5 项：实时推送。

桌面主进程开一条 SSE：``GET /team/v1/events?after=<seq>``（Bearer 节点票）。

- 每帧 ``id: <seq>`` + ``data: {seq, type, space_id, user_id, payload, actor_type, actor_id, created_at}``
- 只发给能看见的人：团队空间事件发给当前成员，个人事件（``user_id``）只发给本人
- 断线重连带上最后的 seq（``after`` 或 ``Last-Event-ID``）按序补漏；要补的已被清理时先发
  ``{"type": "reset"}``，客户端整页重取
- 首帧 ``{"type": "ready", "seq": <当前最大序号>}``；15 秒一次 ``: ping`` 保活
- ``GET /team/v1/events/poll?after=`` 是同口径的一次性拉取（测试与兜底）
"""

from __future__ import annotations

import asyncio
import json
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, func, or_, select

from awb_cp.team import models as tm
from awb_cp.team.core import TeamContext, TeamError, authenticate_user, error_response, iso, now_dt, ok, user_space_ids

#: 事件保留时长；超过就清掉，靠 reset 让客户端整页重取
RETENTION = timedelta(days=3)
BATCH = 500
KEEPALIVE_SEC = 15.0
PRUNE_BATCH = 1000
#: 发给本人、会改变「我属于哪些团队空间」的事件；SSE 看到就重读空间集合
MEMBERSHIP_EVENTS = frozenset({"space:created", "space:deleted", "member:added", "member:removed"})
#: 空闲时每 N 次保活重读一次空间集合，兜底没发定向事件的成员变动
SPACES_REFRESH_PINGS = 4


def event_view(row: tm.TeamEvent) -> dict[str, Any]:
    return {
        "seq": int(row.seq),
        "type": row.type,
        "space_id": row.space_id,
        "user_id": row.user_id,
        "payload": row.payload_json,
        "actor_type": row.actor_type,
        "actor_id": row.actor_id,
        "created_at": row.created_at,
    }


def head_seq(ctx: TeamContext) -> int:
    with ctx.session() as session:
        return int(session.scalar(select(func.max(tm.TeamEvent.seq))) or 0)


def load_spaces(ctx: TeamContext, user_id: str) -> set[str]:
    with ctx.session() as session:
        return set(user_space_ids(session, user_id))


def fetch_events(ctx: TeamContext, user_id: str, after: int, limit: int = BATCH, *,
                 spaces: set[str] | None = None, check_gap: bool = True) -> tuple[list[dict[str, Any]], bool]:
    """取 after 之后这个人能看见的事件；第二个返回值表示「要补的已被清理，需要 reset」。

    ``spaces`` 由 SSE 连接缓存后传入，省一次查询；``check_gap`` 关掉就不查最小序号（游标已和库对齐时用）。"""
    with ctx.session() as session:
        gap = False
        if check_gap and after > 0:
            min_seq = session.scalar(select(func.min(tm.TeamEvent.seq)))
            gap = min_seq is not None and int(min_seq) > after + 1
        if spaces is None:
            spaces = set(user_space_ids(session, user_id))
        conds = [tm.TeamEvent.user_id == user_id]
        if spaces:
            conds.append(tm.TeamEvent.space_id.in_(spaces) & tm.TeamEvent.user_id.is_(None))
        rows = session.scalars(
            select(tm.TeamEvent)
            .where(tm.TeamEvent.seq > after, or_(*conds))
            .order_by(tm.TeamEvent.seq)
            .limit(limit)
        ).all()
        return [event_view(r) for r in rows], gap


def prune_events(ctx: TeamContext) -> int:
    """按主键 seq 分批删过期事件：每批只看最老的 PRUNE_BATCH 条，过期的前缀按 seq 范围删，各批单独提交，
    不在 created_at（无索引）上整表扫、整表锁。"""
    cutoff = iso(now_dt() - RETENTION)
    total = 0
    while True:
        with ctx.session() as session:
            rows = session.execute(
                select(tm.TeamEvent.seq, tm.TeamEvent.created_at).order_by(tm.TeamEvent.seq).limit(PRUNE_BATCH)
            ).all()
            last = None
            for seq, created_at in rows:
                if created_at >= cutoff:
                    break
                last = seq
            if last is not None:
                total += int(session.execute(delete(tm.TeamEvent).where(tm.TeamEvent.seq <= last)).rowcount or 0)
        if last is None or len(rows) < PRUNE_BATCH or last != rows[-1][0]:
            return total


def _frame(data: dict[str, Any], seq: int | None = None) -> bytes:
    head = f"id: {seq}\n" if seq is not None else ""
    return f"{head}data: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n".encode("utf-8")


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.jobs.add("team-events-prune", 3600.0, lambda: prune_events(ctx))

    @router.get("/v1/events/poll")
    def poll_events(after: int = Query(default=0), authorization: str | None = Header(default=None)) -> Any:
        try:
            user = authenticate_user(ctx, authorization)
            events, gap = fetch_events(ctx, user["id"], after)
            return ok({"events": events, "reset": gap, "head": head_seq(ctx)})
        except TeamError as error:
            return error_response(error)

    @router.get("/v1/events")
    async def stream_events(
        request: Request,
        after: int | None = Query(default=None),
        authorization: str | None = Header(default=None),
        last_event_id: str | None = Header(default=None),
    ) -> Any:
        try:
            user = await asyncio.to_thread(authenticate_user, ctx, authorization)
        except TeamError as error:
            return error_response(error)
        cursor = after
        if cursor is None and last_event_id and last_event_id.isdigit():
            cursor = int(last_event_id)
        head = await asyncio.to_thread(head_seq, ctx)
        if cursor is None or cursor < 0:
            cursor = head

        async def gen() -> Any:
            nonlocal cursor
            uid = user["id"]
            yield _frame({"type": "ready", "seq": head})
            version = ctx.hub.version
            spaces = await asyncio.to_thread(load_spaces, ctx, uid)
            first = True  # 只有第一次取要核对「游标之后的事件是否已被清理」；之后游标始终跟着库走
            pings = 0
            while True:
                if await request.is_disconnected():
                    return
                events, gap = await asyncio.to_thread(
                    fetch_events, ctx, uid, cursor, BATCH, spaces=spaces, check_gap=first)
                if gap and first:
                    yield _frame({"type": "reset", "seq": head})
                first = False
                refresh = False
                for event in events:
                    cursor = event["seq"]
                    yield _frame(event, event["seq"])
                    if event["user_id"] == uid and event["type"] in MEMBERSHIP_EVENTS:
                        # 成员资格变了：这条之后的事件要按新的空间集合重取，所以截在这里
                        refresh = True
                        break
                if refresh:
                    spaces = await asyncio.to_thread(load_spaces, ctx, uid)
                    continue
                if len(events) >= BATCH:
                    continue
                while True:
                    await ctx.hub.wait_async(version, KEEPALIVE_SEC)
                    relevant, latest = ctx.hub.scan(version, spaces, uid)
                    if latest == version:
                        yield b": ping\n\n"
                        pings += 1
                        if pings % SPACES_REFRESH_PINGS == 0:
                            spaces = await asyncio.to_thread(load_spaces, ctx, uid)
                            break
                    version = latest
                    if relevant:
                        break
                    if await request.is_disconnected():
                        return

        return StreamingResponse(
            gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
