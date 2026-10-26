"""节点自己记账：引擎会话绑定 + 按 10 分钟累加入账。

桌面只在一轮收尾时上报用量，桌面不在场（关机、重启、断网）、一轮迟迟不结束（goal、
后台子 agent）时用量就晚到或丢掉。节点改为直接读引擎自己的调用记录入账（见
``awb_node.usage_meter``），这里提供三件事：

* **绑定**：引擎会话号（Claude CLI session uuid / Codex 根 threadId）归属哪条 Server
  会话。桌面一拿到引擎会话号就经 ``usage_bind`` 报上来。只有绑定过的会话由节点记账；
  它们的客户端 ``usage_report`` 只同步 resume 标识、不再计 token，两条路不会记两份。
  没绑定的会话（旧客户端、直接调接口的脚本）照旧走 ``usage_report``。
* **累加入账**：同一个「引擎会话 + 线程 + 轮次 + 模型 + 10 分钟」只占 turns 一行，
  后到的用量累加进去——行数和以前一轮一报在同一个量级，长轮也只每 10 分钟多一行。
  Codex 子 agent 是单独的线程，单独一行。
* **去重**：每笔调用记录的键先查 ``usage_meter_applied``，入过账的跳过；新键和累加
  在同一个事务里提交。节点重启重读、记账文件重导都不会重复记。
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Iterable

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from awb_common.engine.engine_auth import get_mode
from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id
from awb_common.store.models import TurnRow, UsageBindingRow, UsageMeterAppliedRow
from awb_common.store.types import Operator, _now
from awb_common.store.usage import USER_TURN_SOURCE, normalize_model_id, usage_note

#: 合并入账的时间粒度。按小时统计、5 小时额度窗口的边界误差都在这个范围内。
BUCKET_MINUTES = 10
#: 一条 ``IN (...)`` 最多带这么多个值。
_IN_CHUNK = 500


def _normalize_engine_session_id(engine: str, value: Any) -> str | None:
    if engine == "codex":
        return normalize_codex_resume_id(value)
    return normalize_claude_resume_id(value)


def _digest(*parts: str) -> str:
    return hashlib.sha1("\0".join(parts).encode()).hexdigest()


def bucket_start(created_at: str) -> str:
    """时间串所在 10 分钟段的起点，同口径（上海时区、到秒）。"""
    dt = datetime.fromisoformat(created_at)
    dt = dt.replace(minute=dt.minute - dt.minute % BUCKET_MINUTES, second=0, microsecond=0)
    return dt.isoformat(timespec="seconds")


@dataclass
class MeteredCall:
    """一笔已经找到归属会话、等着入账的调用用量。"""

    key: str
    session_id: str
    engine: str
    engine_session_id: str
    thread: str
    created_at: str
    model: str | None
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    total_cost_usd: float | None = None
    turn_group: str | None = None


def _chunks(items: list[str]) -> Iterable[list[str]]:
    for i in range(0, len(items), _IN_CHUNK):
        yield items[i : i + _IN_CHUNK]


class UsageMeteringMixin:
    def bind_usage_session(
        self, operator: Operator, session_id: str, engine_session_id: Any
    ) -> dict[str, Any]:
        """把引擎会话号绑到 operator 名下的会话行；引擎以会话行为准。

        同一个引擎会话号改绑到另一条会话时以最后一次为准（桌面重建了 Server 会话）。
        """
        sess = self.get_session(operator, session_id)
        if not sess:
            raise ValueError(f"usage_bind: session {session_id!r} not found for operator {operator.name!r}")
        engine = str(sess.get("engine") or "").strip()
        if not engine:
            raise ValueError(f"usage_bind: session {session_id!r} has no engine")
        esid = _normalize_engine_session_id(engine, engine_session_id)
        if not esid:
            raise ValueError(f"usage_bind: engine_session_id {engine_session_id!r} is not a real {engine} session id")
        key = {"operator_id": operator.id, "engine": engine, "engine_session_id": esid}
        try:
            with self._session() as s:
                row = s.get(UsageBindingRow, key)
                if row is None:
                    s.add(UsageBindingRow(**key, session_id=session_id, created_at=_now()))
                elif row.session_id != session_id:
                    row.session_id = session_id
        except IntegrityError:
            # 并发的另一次 bind 抢先插了同一行：再按「最后一次为准」改一遍。
            with self._session() as s:
                row = s.get(UsageBindingRow, key)
                if row is not None:
                    row.session_id = session_id
        return {"metered": True, "session_id": session_id, "engine": engine, "engine_session_id": esid}

    def metered_session_ids(
        self, operator_id: str, pairs: Iterable[tuple[str, str]]
    ) -> dict[tuple[str, str], str]:
        """一批 ``(引擎, 引擎会话号)`` 的绑定，按会话号一次 ``IN`` 查完。"""
        wanted = set(pairs)
        if not wanted:
            return {}
        out: dict[tuple[str, str], str] = {}
        with self._session() as s:
            for chunk in _chunks(sorted({esid for _, esid in wanted})):
                rows = s.execute(
                    select(UsageBindingRow.engine, UsageBindingRow.engine_session_id, UsageBindingRow.session_id).where(
                        UsageBindingRow.operator_id == operator_id,
                        UsageBindingRow.engine_session_id.in_(chunk),
                    )
                ).all()
                for engine, esid, sid in rows:
                    if (engine, esid) in wanted:
                        out[(engine, esid)] = sid
        return out

    def session_is_metered(self, operator_id: str, session_id: str) -> bool:
        with self._session() as s:
            return (
                s.execute(
                    select(UsageBindingRow.session_id)
                    .where(
                        UsageBindingRow.operator_id == operator_id,
                        UsageBindingRow.session_id == session_id,
                    )
                    .limit(1)
                ).first()
                is not None
            )

    def ingest_metered_calls(self, operator: Operator, calls: list[MeteredCall]) -> tuple[int, int]:
        """把一批调用累加进 turns，入过账的跳过。

        返回 ``(新入账的记录数, 新记的 token 数)``；token 数给额度增量用。
        """
        keyed = {_digest(operator.id, c.engine, c.key): c for c in calls}
        if not keyed:
            return 0, 0
        with self._session() as s:
            seen: set[str] = set()
            for chunk in _chunks(list(keyed)):
                seen.update(
                    s.scalars(
                        select(UsageMeterAppliedRow.record_key).where(UsageMeterAppliedRow.record_key.in_(chunk))
                    ).all()
                )
        fresh = {k: c for k, c in keyed.items() if k not in seen}
        if not fresh:
            return 0, 0

        buckets: dict[str, dict[str, Any]] = {}
        for c in fresh.values():
            model = normalize_model_id(c.model) if (c.model or "").strip() else None
            start = bucket_start(c.created_at)
            tid = "turn_m_" + _digest(
                operator.id, c.engine, c.engine_session_id, c.thread, c.turn_group or "", model or "", start
            )[:24]
            b = buckets.setdefault(
                tid,
                {
                    "session_id": c.session_id,
                    "engine": c.engine,
                    "model": model,
                    "turn_group": c.turn_group,
                    "created_at": start,
                    "finished_at": c.created_at,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_tokens": 0,
                    "cache_creation_tokens": 0,
                    "total_cost_usd": None,
                },
            )
            b["finished_at"] = max(b["finished_at"], c.created_at)
            for f in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"):
                b[f] += int(getattr(c, f) or 0)
            if c.total_cost_usd:
                b["total_cost_usd"] = (b["total_cost_usd"] or 0.0) + float(c.total_cost_usd)

        auth_modes = {engine: get_mode(engine, store=self) for engine in {b["engine"] for b in buckets.values()}}
        added = 0
        now = _now()
        with self._session() as s:
            s.add_all(UsageMeterAppliedRow(record_key=k, created_at=now) for k in fresh)
            for tid, b in buckets.items():
                tokens = b["input_tokens"] + b["output_tokens"] + b["cache_read_tokens"] + b["cache_creation_tokens"]
                added += tokens
                row = s.get(TurnRow, tid)
                if row is None:
                    s.add(
                        TurnRow(
                            id=tid,
                            session_id=b["session_id"],
                            operator_id=operator.id,
                            status="done",
                            note=usage_note(USER_TURN_SOURCE, None, None, b["engine"]),
                            created_at=b["created_at"],
                            finished_at=b["finished_at"],
                            input_tokens=b["input_tokens"],
                            output_tokens=b["output_tokens"],
                            cache_read_tokens=b["cache_read_tokens"],
                            cache_creation_tokens=b["cache_creation_tokens"],
                            total_cost_usd=b["total_cost_usd"],
                            model=b["model"],
                            turn_group=b["turn_group"],
                            engine=b["engine"],
                            auth_mode=auth_modes[b["engine"]],
                        )
                    )
                    continue
                row.input_tokens = int(row.input_tokens or 0) + b["input_tokens"]
                row.output_tokens = int(row.output_tokens or 0) + b["output_tokens"]
                row.cache_read_tokens = int(row.cache_read_tokens or 0) + b["cache_read_tokens"]
                row.cache_creation_tokens = int(row.cache_creation_tokens or 0) + b["cache_creation_tokens"]
                if b["total_cost_usd"] is not None:
                    row.total_cost_usd = float(row.total_cost_usd or 0.0) + b["total_cost_usd"]
                row.finished_at = max(str(row.finished_at or ""), b["finished_at"])
        return len(fresh), added

    def prune_meter_applied(self, before: str) -> int:
        """清掉早于 ``before`` 的去重键（超过节点回看窗口，不会再被重读）。"""
        with self._session() as s:
            return int(
                s.execute(delete(UsageMeterAppliedRow).where(UsageMeterAppliedRow.created_at < before)).rowcount or 0
            )
