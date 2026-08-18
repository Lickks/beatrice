from __future__ import annotations

import json
from pathlib import Path
from threading import Lock
from typing import Any

from .store import Operator, Store


class NodeOpsError(ValueError):
    def __init__(self, message: str, code: str = "node_operation_failed") -> None:
        super().__init__(message)
        self.code = code


class UserProjectionStore:
    def __init__(self, store: Store, path: Path) -> None:
        self.store = store
        self.path = path
        self._lock = Lock()
        self._revisions = self._load()

    def _load(self) -> dict[str, int]:
        try:
            value = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return {str(key): int(revision) for key, revision in value.items() if int(revision) > 0}

    def revision(self, user_id: str) -> int | None:
        with self._lock:
            return self._revisions.get(user_id)

    def reconcile(self, active_user_ids: set[str]) -> None:
        with self._lock:
            removed = set(self._revisions) - active_user_ids
            for user_id in removed:
                self._revisions.pop(user_id, None)
                operator = self.store.get_operator_by_name(user_id)
                if operator is not None and operator.active:
                    self.store.set_operator_active(operator.id, False)
            if removed:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                temp = self.path.with_suffix(".tmp")
                temp.write_text(json.dumps(self._revisions, sort_keys=True), encoding="utf-8")
                temp.replace(self.path)

    def upsert(self, payload: dict[str, Any]) -> Operator:
        user_id = str(payload.get("user_id") or payload.get("id") or "").strip()
        revision = int(payload.get("assignment_revision") or 0)
        if not user_id or revision < 1:
            raise NodeOpsError("user_id and positive assignment_revision are required", "bad_params")
        display_name = str(
            payload.get("display_name") or payload.get("username") or payload.get("name") or user_id
        ).strip()
        operator = self.store.get_operator_by_name(user_id)
        if operator is None:
            operator = self.store.create_operator(user_id, display_name)
        if display_name and display_name != operator.display_name:
            operator = self.store.update_operator(operator.id, display_name=display_name) or operator
        active = bool(payload.get("active", True))
        if operator.active != active:
            operator = self.store.set_operator_active(operator.id, active) or operator
        with self._lock:
            self._revisions[user_id] = revision
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.path.with_suffix(".tmp")
            temp.write_text(json.dumps(self._revisions, sort_keys=True), encoding="utf-8")
            temp.replace(self.path)
        return operator


class NodeOperations:
    def __init__(self, store: Store, *, projections: UserProjectionStore, resources: Any, ccmgr: Any, procs: Any, settings: Any) -> None:
        self.store = store
        self.projections = projections
        self.resources = resources
        self.ccmgr = ccmgr
        self.procs = procs
        self.settings = settings

    def dispatch(self, method: str, params: dict[str, Any] | None) -> Any:
        values = params or {}
        handlers = {
            "user_projection_upsert": self.user_projection_upsert,
            "node_status": self.node_status,
            "claude_status": self.claude_status,
            "session_list": self.session_list,
            "session_stop": lambda p: self.session_stop(str(p.get("session_id") or "")),
            "orphan_reap": self.orphan_reap,
            "credential_status": self.credential_status,
            "resource_snapshot": self.resource_snapshot,
            "subscription_status": self.claude_status,
            "process_list": self.process_list,
            "process_reap": self.orphan_reap,
            "ccmgr_status": self.ccmgr_status,
        }
        handler = handlers.get(method)
        if handler is None:
            raise NodeOpsError(f"unknown node operation {method}", "unknown_method")
        return handler(values)

    def user_projection_upsert(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self.projections.upsert(params)
        return {"operator_id": operator.id, "name": operator.name, "display_name": operator.display_name, "active": operator.active}

    def node_status(self, params: dict[str, Any]) -> dict[str, Any]:
        return {
            "ok": True,
            "role": "execution-node",
            "node_id": str(getattr(self.settings, "node_id", "") or ""),
            "node_name": str(getattr(self.settings, "node_name", "") or ""),
            "public_url": str(getattr(self.settings, "node_public_url", "") or ""),
            "processes": len(self.procs.list_alive()),
            "ccmgr": self.ccmgr.status(),
        }

    def claude_status(self, params: dict[str, Any]) -> Any:
        from . import engine_auth
        status = engine_auth.status()
        return status.__dict__ if hasattr(status, "__dict__") else status

    def session_list(self, params: dict[str, Any]) -> dict[str, Any]:
        sessions = self.store.list_sessions_all()
        tracked = {str(row.get("session_id")): row for row in self.procs.list_alive()}
        for session in sessions:
            session["process"] = tracked.get(str(session.get("id")))
        return {"sessions": sessions}

    def session_stop(self, session_id: str) -> dict[str, Any]:
        session = next((row for row in self.store.list_sessions_all() if str(row.get("id")) == session_id), None)
        if session is None:
            raise NodeOpsError("session not found", "not_found")
        killed = sum(
            1 for process in self.procs.list_alive()
            if str(process.get("session_id")) == session_id and self.procs.kill_turn(str(process["turn_id"]))
        )
        notified = 0
        for daemon in self.ccmgr.status().get("daemons", []):
            if daemon.get("alive"):
                try:
                    self.ccmgr.request(str(daemon.get("operator") or ""), "session/kill", {"sessionId": session_id})
                    notified += 1
                except Exception:
                    pass
        self.store.update_session(session_id, status="interrupted", operator_id=str(session.get("operator_id") or "") or None)
        return {"ok": True, "session_id": session_id, "killed_processes": killed, "notified_daemons": notified}

    def orphan_reap(self, params: dict[str, Any]) -> dict[str, Any]:
        max_age = params.get("max_age_sec")
        if max_age is None:
            max_age = getattr(self.settings, "orphan_max_age_sec", 3600.0)
        max_age = float(max_age)
        if max_age <= 0:
            raise NodeOpsError("max_age_sec must be positive", "bad_params")
        return {"ok": True, "reaped": self.procs.reap_orphans(max_age_sec=max_age)}

    def credential_status(self, params: dict[str, Any]) -> dict[str, Any]:
        configured = bool(str(getattr(self.settings, "node_credential", "") or ""))
        return {"ok": configured, "configured": configured, "node_id": str(getattr(self.settings, "node_id", "") or ""), "control_plane_url": str(getattr(self.settings, "control_plane_url", "") or ""), "rotation_owner": "control-plane"}

    def resource_snapshot(self, params: dict[str, Any]) -> Any:
        return self.resources.snapshot(refresh=bool(params.get("refresh")))

    def process_list(self, params: dict[str, Any]) -> dict[str, Any]:
        return {"processes": self.procs.list_alive()}

    def ccmgr_status(self, params: dict[str, Any]) -> Any:
        return self.ccmgr.status()
