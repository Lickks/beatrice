"""节点自己记账：引擎会话绑定 + 按调用幂等入账。

桌面只在一轮收尾时上报用量，桌面不在场（关机、重启、断网）、一轮迟迟不结束（goal、
后台子 agent）时用量就晚到或丢掉。节点改为直接读引擎自己的调用记录入账（见
``awb_node.usage_meter``），这里提供两件事：

* **绑定**：引擎会话号（Claude CLI session uuid / Codex 根 threadId）归属哪条 Server
  会话。桌面一拿到引擎会话号就经 ``usage_bind`` 报上来。只有绑定过的会话由节点记账；
  它们的客户端 ``usage_report`` 只同步 resume 标识、不再计 token，两条路不会记两份。
  没绑定的会话（旧客户端、直接调接口的脚本）照旧走 ``usage_report``。
* **幂等入账**：每笔调用记录带一个稳定的 key，turn id 由它派生；同一笔重复导入撞主键
  直接跳过。
"""

from __future__ import annotations

import hashlib
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id
from awb_common.store.models import UsageBindingRow
from awb_common.store.types import Operator, _now
from awb_common.store.usage import USER_TURN_SOURCE


def _normalize_engine_session_id(engine: str, value: Any) -> str | None:
    if engine == "codex":
        return normalize_codex_resume_id(value)
    return normalize_claude_resume_id(value)


def metered_turn_id(operator_id: str, engine: str, key: str) -> str:
    """一笔调用记录的确定性 turn id：同一 key 永远落同一行。"""
    digest = hashlib.sha1(f"{operator_id}\0{engine}\0{key}".encode()).hexdigest()[:24]
    return f"turn_m_{digest}"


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

    def metered_session_id(self, operator_id: str, engine: str, engine_session_id: str) -> str | None:
        with self._session() as s:
            row = s.get(
                UsageBindingRow,
                {"operator_id": operator_id, "engine": engine, "engine_session_id": engine_session_id},
            )
            return row.session_id if row else None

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

    def record_metered_usage(
        self,
        operator: Operator,
        *,
        key: str,
        engine: str,
        engine_session_id: str,
        created_at: str,
        model: str | None,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_creation_tokens: int = 0,
        total_cost_usd: float | None = None,
        turn_group: str | None = None,
    ) -> str:
        """记一笔节点从引擎调用记录里读到的用量。

        返回 ``recorded`` / ``duplicate``（已经记过）/ ``unbound``（引擎会话还没绑定，
        调用方稍后重试或丢弃）/ ``empty``。
        """
        if not (input_tokens or output_tokens or cache_read_tokens or cache_creation_tokens or total_cost_usd):
            return "empty"
        session_id = self.metered_session_id(operator.id, engine, engine_session_id)
        if not session_id:
            return "unbound"
        row = self.record_usage(
            operator,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cache_read_tokens=cache_read_tokens,
            cache_creation_tokens=cache_creation_tokens,
            total_cost_usd=total_cost_usd,
            model=model,
            session_id=session_id,
            source=USER_TURN_SOURCE,
            turn_group=turn_group,
            turn_id=metered_turn_id(operator.id, engine, key),
            created_at=created_at,
        )
        return "recorded" if row else "duplicate"
