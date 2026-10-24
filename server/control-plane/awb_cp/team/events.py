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


def fetch_events(ctx: TeamContext, user_id: str, after: int, limit: int = BATCH) -> tuple[list[dict[str, Any]], bool]:
    """取 after 之后这个人能看见的事件；第二个返回值表示「要补的已被清理，需要 reset」。"""
    with ctx.session() as session:
        min_seq = session.scalar(select(func.min(tm.TeamEvent.seq)))
        gap = after > 0 and min_seq is not None and int(min_seq) > after + 1
        spaces = user_space_ids(session, user_id)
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
    cutoff = iso(now_dt() - RETENTION)
    with ctx.session() as session:
        result = session.execute(delete(tm.TeamEvent).where(tm.TeamEvent.created_at < cutoff))
        return int(result.rowcount or 0)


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
            yield _frame({"type": "ready", "seq": head})
            version = ctx.hub.version
            reset_sent = False
            while True:
                if await request.is_disconnected():
                    return
                events, gap = await asyncio.to_thread(fetch_events, ctx, user["id"], cursor)
                if gap and not reset_sent:
                    reset_sent = True
                    yield _frame({"type": "reset", "seq": head})
                for event in events:
                    cursor = event["seq"]
                    yield _frame(event, event["seq"])
                if len(events) >= BATCH:
                    continue
                new_version = await ctx.hub.wait_async(version, KEEPALIVE_SEC)
                if new_version == version:
                    yield b": ping\n\n"
                version = new_version

        return StreamingResponse(
            gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
