from __future__ import annotations

from pathlib import Path
from typing import Any

from .config import Settings
from .isolation import (
    doctor_operator,
    ensure_os_tree,
    operator_identity,
    sanitize_unix_user,
)
from .store import Operator, Store


class AdminService:
    """Single orchestration layer for admin mutations (Web + future remote ctl)."""

    def __init__(
        self,
        store: Store,
        *,
        public_base_url: str | None = None,
        settings: Settings | None = None,
        ccmgr: Any | None = None,
        process_registry: Any | None = None,
    ) -> None:
        self.store = store
        self.settings = settings or Settings()
        self.public_base_url = (public_base_url or "").rstrip("/") or None
        self.ccmgr = ccmgr
        self.procs = process_registry

    def _stop_operator_runtime(self, op: Operator) -> dict[str, Any]:
        """Stop the operator's live processes + cc-mgr daemon.

        Called on suspend/archive so a deactivated operator cannot keep running
        turns (burning subscription quota) or leave orphaned processes.
        """
        stopped: dict[str, Any] = {"killed_turns": 0, "ccmgr_daemon": False}
        if self.procs is not None:
            stopped["killed_turns"] = self.procs.kill_operator(op.id)
        if self.ccmgr is not None:
            try:
                stopped["ccmgr_daemon"] = self.ccmgr.stop_daemon(op.id)
            except Exception:  # noqa: BLE001
                stopped["ccmgr_daemon"] = False
        return stopped

    def create_operator(
        self,
        name: str,
        display_name: str | None = None,
        *,
        create_default_workspace: bool = True,
        isolation_mode: str | None = None,
        unix_user: str | None = None,
        unix_uid: int | None = None,
        unix_gid: int | None = None,
        home_dir: str | None = None,
        credential_mode: str | None = None,
        create_unix_user: bool = False,
    ) -> dict[str, Any]:
        mode = (isolation_mode or self.settings.isolation_default_mode).strip().lower()
        if mode not in ("off", "os_user", "os_user_sandbox"):
            mode = "off"
        cred = (credential_mode or self.settings.credential_default_mode).strip().lower()
        if cred not in ("inherit", "operator_file", "operator_env"):
            cred = "inherit"
        # OS isolation is a no-op on non-POSIX hosts: keep the operator usable in
        # dev/demo but never pretend it is OS-isolated.
        if mode != "off":
            import os

            if os.name != "posix":
                mode = "off"
        op_unix_user = unix_user
        op_home = home_dir
        op_uid = unix_uid
        op_gid = unix_gid
        created_unix = False
        if mode != "off" and create_unix_user:
            op_unix_user = unix_user or sanitize_unix_user(name, self.settings.isolation_user_prefix)
            # create_operator persists metadata; actual useradd happens in
            # provision_operator (needs root). Store the intended identity now.
            created_unix = True
        op = self.store.create_operator(
            name,
            display_name,
            isolation_mode=mode,
            unix_user=op_unix_user,
            unix_uid=op_uid,
            unix_gid=op_gid,
            home_dir=op_home,
            credential_mode=cred,
            created_unix=created_unix,
        )
        ws = None
        if create_default_workspace:
            try:
                w = self.store.create_workspace(op, "default")
                ws = {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}
            except ValueError:
                existing = self.store.get_workspace(op, "default")
                if existing:
                    ws = {
                        "id": existing.id,
                        "name": existing.name,
                        "path": existing.path,
                        "created_at": existing.created_at,
                    }
        self.store.audit_write(
            "admin_operator_create",
            actor="admin",
            detail={
                "name": op.name,
                "default_workspace": bool(ws),
                "isolation_mode": op.isolation_mode,
                "unix_user": op.unix_user,
            },
        )
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
            "default_workspace": ws,
            "isolation_mode": op.isolation_mode,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "home_dir": op.home_dir,
            "credential_mode": op.credential_mode,
            "lifecycle": op.lifecycle,
        }

    def provision_operator(self, name_or_id: str, *, settings: Settings | None = None) -> dict[str, Any]:
        """Create/fix the operator OS tree (home/workspaces/state owners+modes).

        Runs the POSIX tree provisioning (chown 0700) and returns doctor output.
        Actual ``useradd`` (creating the Linux user + uid) is out of process and
        must be done by a privileged provisioner; this validates the result.
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        settings = settings or self.settings
        try:
            ensure_os_tree(op, settings)
        except Exception as e:  # noqa: BLE001
            self.store.audit_write(
                "admin_operator_provision",
                actor="admin",
                detail={"name": op.name, "ok": False, "error": str(e)},
                ok=False,
            )
            return {"ok": False, "code": getattr(e, "code", "isolation_error"), "error": str(e)}
        doctor = doctor_operator(op, settings)
        self.store.audit_write(
            "admin_operator_provision",
            actor="admin",
            detail={"name": op.name, "ok": doctor.get("ok")},
            ok=bool(doctor.get("ok")),
        )
        return {"ok": doctor.get("ok"), "operator": op.name, "doctor": doctor}

    def operator_doctor(self, name_or_id: str, *, settings: Settings | None = None) -> dict[str, Any]:
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        return doctor_operator(op, settings or self.settings)

    def set_operator_isolation(
        self,
        name_or_id: str,
        *,
        isolation_mode: str | None = None,
        unix_user: str | None = None,
        unix_uid: int | None = None,
        unix_gid: int | None = None,
        home_dir: str | None = None,
        created_unix: bool = False,
    ) -> dict[str, Any]:
        """Bind an admin-created Linux user to an operator (Web admin path).

        The admin creates the unix user on the host first; this only records the
        binding and (when provision requested) fixes the OS tree ownership. If
        uid/gid are omitted we resolve them from the host's passwd.
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        mode = (isolation_mode or op.isolation_mode or "off").strip().lower()
        if mode not in ("off", "os_user", "os_user_sandbox"):
            mode = "off"
        if mode != "off":
            import os

            if os.name != "posix":
                # Explicit admin binding to an OS user cannot work on a non-POSIX
                # host; fail closed instead of silently recording a fake identity.
                return {
                    "ok": False,
                    "code": "isolation_not_posix",
                    "error": "OS isolation requires a POSIX host",
                }
        user = unix_user or op.unix_user
        uid, gid = unix_uid, unix_gid
        if mode != "off" and user and (uid is None or gid is None):
            import pwd  # noqa: PLC0415

            try:
                entry = pwd.getpwnam(user)
                uid, gid = entry.pw_uid, entry.pw_gid
            except KeyError:
                return {
                    "ok": False,
                    "code": "unix_user_missing",
                    "error": f"unix user {user!r} does not exist; create it first "
                    "(sudo useradd -m -s /usr/sbin/nologin -u <uid> {user})",
                }
        home = home_dir or op.home_dir
        if mode != "off" and not home:
            home = str(Path(op.personal_root).resolve() / "home")
        try:
            updated = self.store.set_operator_isolation(
                op.id,
                isolation_mode=mode,
                unix_user=user,
                unix_uid=uid,
                unix_gid=gid,
                home_dir=home,
                created_unix=created_unix,
            )
        except ValueError as e:
            return {"ok": False, "code": "bad_params", "error": str(e)}
        if not updated:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        self.store.audit_write(
            "admin_operator_set_isolation",
            actor="admin",
            detail={
                "name": updated.name,
                "isolation_mode": updated.isolation_mode,
                "unix_user": updated.unix_user,
                "unix_uid": updated.unix_uid,
                "home_dir": updated.home_dir,
            },
        )
        return {
            "ok": True,
            "name": updated.name,
            "isolation_mode": updated.isolation_mode,
            "unix_user": updated.unix_user,
            "unix_uid": updated.unix_uid,
            "unix_gid": updated.unix_gid,
            "home_dir": updated.home_dir,
            "lifecycle": updated.lifecycle,
        }

    def suspend_operator(self, name_or_id: str, *, reason: str = "") -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "suspended")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        self.store.audit_write(
            "admin_operator_suspend",
            actor="admin",
            detail={"name": op.name, "reason": reason, "stopped": stopped},
        )
        return {"ok": True, "name": op.name, "lifecycle": op.lifecycle, "stopped": stopped}

    def resume_operator(self, name_or_id: str) -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "active")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        self.store.audit_write(
            "admin_operator_resume", actor="admin", detail={"name": op.name}
        )
        return {"ok": True, "name": op.name, "lifecycle": op.lifecycle}

    def archive_operator(self, name_or_id: str) -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "archived")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        self.store.audit_write(
            "admin_operator_archive",
            actor="admin",
            detail={"name": op.name, "stopped": stopped},
        )
        return {"ok": True, "name": op.name, "lifecycle": op.lifecycle, "stopped": stopped}

    def list_operators(self) -> list[dict[str, Any]]:
        return self.store.operator_counts()

    def get_operator(self, name_or_id: str) -> dict[str, Any] | None:
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return None
        tokens = self.store.list_tokens(op.name)
        workspaces = [
            {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}
            for w in self.store.list_workspaces(op)
        ]
        sessions = self.store.list_sessions(op)
        doctor = doctor_operator(op, self.settings)
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
            "lifecycle": op.lifecycle,
            "isolation_mode": op.isolation_mode,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "home_dir": op.home_dir,
            "credential_mode": op.credential_mode,
            "doctor": doctor,
            "tokens": tokens,
            "workspaces": workspaces,
            "sessions": sessions[:50],
        }

    def update_operator(self, name_or_id: str, *, display_name: str) -> dict[str, Any] | None:
        op = self.store.update_operator(name_or_id, display_name=display_name)
        if not op:
            return None
        self.store.audit_write(
            "admin_operator_update",
            actor="admin",
            detail={"name": op.name, "display_name": op.display_name},
        )
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "active": op.active,
        }

    def set_active(self, name_or_id: str, active: bool) -> dict[str, Any] | None:
        op = self.store.set_operator_active(name_or_id, active)
        if not op:
            return None
        self.store.audit_write(
            "admin_operator_set_active",
            actor="admin",
            detail={"name": op.name, "active": op.active},
        )
        return {"name": op.name, "active": op.active}

    def issue_token_pack(
        self,
        operator_name: str,
        *,
        label: str = "",
        server_url: str | None = None,
        with_claim: bool = True,
        claim_ttl_hours: int = 72,
    ) -> dict[str, Any]:
        tid, plain = self.store.issue_token(operator_name, label)
        op = self.store.get_operator_by_name(operator_name)
        assert op is not None
        base = (server_url or self.public_base_url or "").rstrip("/")
        if not base:
            base = "http://127.0.0.1:8788"
        profile = {
            "server_url": base,
            "access_token": plain,
            "operator": op.name,
            "display_name": op.display_name,
        }
        out: dict[str, Any] = {
            "token_id": tid,
            "access_token": plain,
            "operator": op.name,
            "label": label or "",
            "client_profile": profile,
            "note": "store access_token securely; it will not be shown again",
        }
        if with_claim:
            cid, code, meta = self.store.create_claim(
                operator=op,
                token_id=tid,
                payload=profile,
                ttl_hours=claim_ttl_hours,
                label=label or "connection-pack",
            )
            out["claim"] = {
                "id": cid,
                "code": code,
                "url": f"{base}/claim/{code}",
                "expires_at": meta["expires_at"],
            }
            self.store.audit_write(
                "admin_claim_create",
                actor="admin",
                detail={"claim_id": cid, "operator": op.name, "token_id": tid},
            )
        self.store.audit_write(
            "admin_token_issue",
            actor="admin",
            detail={"token_id": tid, "operator": op.name, "label": label or ""},
        )
        return out

    def revoke_token(self, token_id: str) -> bool:
        ok = self.store.revoke_token(token_id)
        if ok:
            self.store.audit_write(
                "admin_token_revoke",
                actor="admin",
                detail={"token_id": token_id},
            )
        return ok

    def revoke_all_tokens(self, operator_name: str) -> int:
        n = self.store.revoke_all_tokens(operator_name)
        self.store.audit_write(
            "admin_token_revoke_all",
            actor="admin",
            detail={"operator": operator_name, "count": n},
        )
        return n

    def rotate_pack(
        self,
        operator_name: str,
        *,
        label: str = "rotate",
        server_url: str | None = None,
        with_claim: bool = True,
        claim_ttl_hours: int = 72,
    ) -> dict[str, Any]:
        """Revoke all tokens for operator then issue a fresh connection pack."""
        revoked = self.revoke_all_tokens(operator_name)
        pack = self.issue_token_pack(
            operator_name,
            label=label or "rotate",
            server_url=server_url,
            with_claim=with_claim,
            claim_ttl_hours=claim_ttl_hours,
        )
        pack["revoked_count"] = revoked
        self.store.audit_write(
            "admin_token_rotate",
            actor="admin",
            detail={"operator": operator_name, "revoked": revoked, "token_id": pack.get("token_id")},
        )
        return pack

    def operator_usage(
        self, operator_name: str, *, days: int = 30
    ) -> dict[str, Any] | None:
        return self.store.operator_usage(operator_name, days=days)

    def public_base_url_info(self) -> dict[str, Any]:
        return {"public_base_url": self.public_base_url or "http://127.0.0.1:8788"}

    def create_workspace(self, operator_name: str, name: str) -> dict[str, Any]:
        op = self.store.get_operator_by_name(operator_name)
        if not op:
            raise ValueError(f"unknown operator: {operator_name}")
        w = self.store.create_workspace(op, name)
        self.store.audit_write(
            "admin_workspace_create",
            actor="admin",
            detail={"operator": op.name, "workspace": w.name},
        )
        return {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at, "operator": op.name}

    def stats(self) -> dict[str, Any]:
        return self.store.admin_stats()
