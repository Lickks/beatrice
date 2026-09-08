"""compliance_hits 表：引擎侧安全策略拒答的记录与概览。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import text

from awb_common.engine import VALID_ENGINES
from awb_common.store.models import ComplianceHitRow
from awb_common.store.types import _as_int, _days_ago_iso, _now


class ComplianceMixin:
    def record_compliance_hit(
        self,
        *,
        operator_id: str,
        session_id: str,
        engine: str,
        category: str,
        explanation: str | None = None,
        model: str | None = None,
    ) -> str:
        """记一条拒答。``engine`` 必填且必须是已知引擎。

        ``category`` 的取值空间跟引擎走，两边不通用，所以没有引擎就读不懂这一行。
        codex 那侧协议不带模型名，``model`` 会是空 —— 那是协议事实，不是漏采。
        """
        if engine not in VALID_ENGINES:
            raise ValueError(f"unknown engine: {engine!r}; expected one of {VALID_ENGINES}")
        hit_id = uuid.uuid4().hex
        with self._session() as s:
            s.add(
                ComplianceHitRow(
                    id=hit_id,
                    operator_id=operator_id,
                    session_id=session_id[:64],
                    engine=engine,
                    category=category[:64],
                    explanation=(explanation or "")[:2000] or None,
                    model=(model or "")[:128] or None,
                    created_at=_now(),
                )
            )
        return hit_id

    def compliance_overview(self, *, days: int = 7, limit: int = 200) -> dict[str, Any]:
        """按人聚合的命中概览 + 每人最近若干条明细。

        ``days<=0`` 表示不限时间窗（页面上的「全部」）。窗口只影响
        ``recent_hits`` 这一列，``total_hits`` 始终是累计值。
        """
        days = max(0, min(int(days), 3650))
        limit = max(1, min(int(limit), 1000))
        since = _days_ago_iso(days) if days else "0000"
        with self._session() as s:
            per_operator = [
                {
                    "operator_id": str(r["operator_id"] or ""),
                    "operator": str(r["operator"] or "unknown"),
                    "total_hits": _as_int(r["total_hits"]),
                    "recent_hits": _as_int(r["recent_hits"]),
                    "last_hit_at": str(r["last_hit_at"] or ""),
                }
                for r in s.execute(
                    text(
                        "SELECT c.operator_id, "
                        "COALESCE(o.name, CONCAT('op#', c.operator_id)) AS operator, "
                        "COUNT(*) AS total_hits, "
                        "SUM(CASE WHEN c.created_at >= :since THEN 1 ELSE 0 END) AS recent_hits, "
                        "MAX(c.created_at) AS last_hit_at "
                        "FROM compliance_hits c LEFT JOIN operators o ON o.id = c.operator_id "
                        "GROUP BY c.operator_id, operator "
                        "HAVING recent_hits > 0 "
                        "ORDER BY recent_hits DESC, last_hit_at DESC"
                    ),
                    {"since": since},
                )
                .mappings()
                .all()
            ]
            hits = [
                {
                    "id": str(r["id"] or ""),
                    "operator_id": str(r["operator_id"] or ""),
                    "operator": str(r["operator"] or "unknown"),
                    "session_id": str(r["session_id"] or ""),
                    # 补列之前写进来的老行是空串：那时没记引擎，不是 claude。
                    "engine": str(r["engine"] or ""),
                    "category": str(r["category"] or ""),
                    "explanation": str(r["explanation"] or ""),
                    "model": str(r["model"] or ""),
                    "created_at": str(r["created_at"] or ""),
                }
                for r in s.execute(
                    text(
                        "SELECT c.id, c.operator_id, "
                        "COALESCE(o.name, CONCAT('op#', c.operator_id)) AS operator, "
                        "c.session_id, c.engine, c.category, c.explanation, c.model, "
                        "c.created_at "
                        "FROM compliance_hits c LEFT JOIN operators o ON o.id = c.operator_id "
                        "WHERE c.created_at >= :since ORDER BY c.created_at DESC LIMIT :limit"
                    ),
                    {"since": since, "limit": limit},
                )
                .mappings()
                .all()
            ]
        return {"days": days, "per_operator": per_operator, "hits": hits}
