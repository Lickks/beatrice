from __future__ import annotations

import json
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, TYPE_CHECKING
from zoneinfo import ZoneInfo

if TYPE_CHECKING:
    from .store import Store

_TZ = ZoneInfo("Asia/Shanghai")


class AuditLog:
    """Audit trail: primary MySQL audit_events; optional legacy JSONL mirror."""

    def __init__(self, path: Path, store: "Store | None" = None) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.store = store
        self._lock = threading.Lock()

    def set_store(self, store: "Store") -> None:
        self.store = store

    def write(
        self,
        action: str,
        *,
        actor: str | None = None,
        method: str | None = None,
        detail: dict[str, Any] | None = None,
        ok: bool = True,
        code: str | None = None,
    ) -> None:
        if self.store is not None:
            try:
                self.store.audit_write(
                    action,
                    actor=actor,
                    method=method,
                    detail=detail,
                    ok=ok,
                    code=code,
                )
            except Exception:
                # fall through to JSONL so audit is never totally lost
                pass
        rec = {
            "ts": datetime.now(_TZ).isoformat(timespec="seconds"),
            "action": action,
            "actor": actor,
            "method": method,
            "ok": ok,
            "code": code,
            "detail": detail or {},
        }
        line = json.dumps(rec, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            with self.path.open("a", encoding="utf-8") as f:
                f.write(line + "\n")
