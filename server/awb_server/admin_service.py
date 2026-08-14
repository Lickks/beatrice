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
        issue_connection_pack: bool = True,
        server_url: str | None = None,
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
        out: dict[str, Any] = {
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
        # Connection pack is bound to the account: create ⇒ issue one pack by default.
        if issue_connection_pack:
            pack = self.issue_token_pack(
                op.name,
                label="initial",
                server_url=server_url,
                with_claim=True,
            )
            out["connection_pack"] = pack
        return out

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
        claims = self.store.list_claims(op.name)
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
            "claims": claims,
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

    # ------------------------------------------------------------------ #
    # Platform engine auth (gateway | claude_subscription)
    # ------------------------------------------------------------------ #

    def engine_auth_get(self) -> dict[str, Any]:
        from . import engine_auth
        from . import models as modelsmod

        st = engine_auth.status()
        out = st.to_public()
        # Catalog summary for the admin UI (no secrets).
        try:
            catalog = modelsmod.list_models()
            out["catalog"] = {
                "source": catalog.get("source"),
                "default_model": catalog.get("default_model"),
                "model_count": len(catalog.get("models") or []),
                "model_ids": [m.get("id") for m in (catalog.get("models") or [])[:20]],
                "error": catalog.get("error"),
            }
        except Exception as e:  # noqa: BLE001
            out["catalog"] = {"error": str(e)}
        return out

    def engine_auth_set(self, mode: str) -> dict[str, Any]:
        from . import engine_auth
        from . import gateway_proxy as gp
        from .isolation import get_gateway_proxy, set_gateway_proxy

        prev = engine_auth.get_mode()
        new_mode = engine_auth.set_mode(mode, actor="admin")
        restarted = 0
        if self.ccmgr is not None and prev != new_mode:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        # Hot-swap auth proxy so the new mode does not leak the wrong credential
        # shape into newly spawned children (gateway key vs OAuth access).
        proxy_note = "unchanged"
        if prev != new_mode and getattr(self.settings, "isolation_gateway_proxy", True):
            old = get_gateway_proxy()
            if old is not None:
                try:
                    old.stop()
                except Exception:  # noqa: BLE001
                    pass
            set_gateway_proxy(None)
            bind_host = getattr(self.settings, "isolation_gateway_proxy_host", "127.0.0.1")
            bind_port = int(getattr(self.settings, "isolation_gateway_proxy_port", 0) or 0)
            new_proxy = None
            try:
                if new_mode == engine_auth.MODE_SUBSCRIPTION:
                    new_proxy = gp.start_subscription_proxy(
                        bind_host=bind_host, bind_port=bind_port
                    )
                else:
                    new_proxy = gp.start_from_env(
                        bind_host=bind_host, bind_port=bind_port
                    )
            except Exception as e:  # noqa: BLE001
                proxy_note = f"proxy_restart_failed:{e}"
                new_proxy = None
            set_gateway_proxy(new_proxy)
            if new_proxy is not None:
                proxy_note = f"proxy={new_proxy.purpose}:{new_proxy.listen_url}"
            elif proxy_note == "unchanged":
                proxy_note = "proxy_unavailable"
        st = engine_auth.status()
        self.store.audit_write(
            "admin_engine_auth_set",
            actor="admin",
            detail={
                "from": prev,
                "to": new_mode,
                "ready": st.ready,
                "status": st.status,
                "daemons_stopped": restarted,
                "proxy": proxy_note,
            },
        )
        out = st.to_public()
        out["daemons_stopped"] = restarted
        out["proxy"] = proxy_note
        out["note"] = (
            "cc-mgr daemons stopped; next operator activity will respawn with the new auth mode"
            if restarted
            else "mode updated"
        )
        return out

    def claude_auth_update(self, oauth: Any) -> dict[str, Any]:
        from . import engine_auth

        meta = engine_auth.save_oauth(oauth, actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        self.store.audit_write(
            "admin_claude_auth_update",
            actor="admin",
            detail={
                "configured": True,
                "has_refresh": meta.get("has_refresh"),
                "token_fingerprint": meta.get("token_fingerprint"),
                "subscription_type": meta.get("subscription_type"),
                "daemons_stopped": restarted,
            },
        )
        st = engine_auth.status()
        out = st.to_public()
        out["daemons_stopped"] = restarted
        return out

    def claude_auth_sync_host(self) -> dict[str, Any]:
        """Pull Claude login from Server host ~/.claude into platform store."""
        from . import engine_auth
        from . import gateway_proxy as gp
        from .isolation import get_gateway_proxy, set_gateway_proxy

        meta = engine_auth.sync_from_host_login(actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        # After first successful sync, ensure subscription auth proxy is up so
        # children never receive the access token in env.
        proxy_note = None
        if (
            engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION
            and getattr(self.settings, "isolation_gateway_proxy", True)
        ):
            cur = get_gateway_proxy()
            if cur is None or getattr(cur, "purpose", "") != "subscription":
                if cur is not None:
                    try:
                        cur.stop()
                    except Exception:  # noqa: BLE001
                        pass
                bind_host = getattr(self.settings, "isolation_gateway_proxy_host", "127.0.0.1")
                bind_port = int(getattr(self.settings, "isolation_gateway_proxy_port", 0) or 0)
                try:
                    new_proxy = gp.start_subscription_proxy(
                        bind_host=bind_host, bind_port=bind_port
                    )
                except Exception:  # noqa: BLE001
                    new_proxy = None
                set_gateway_proxy(new_proxy)
                proxy_note = (
                    f"proxy={new_proxy.purpose}:{new_proxy.listen_url}"
                    if new_proxy
                    else "proxy_unavailable"
                )
        self.store.audit_write(
            "admin_claude_auth_sync_host",
            actor="admin",
            detail={
                "configured": True,
                "has_refresh": meta.get("has_refresh"),
                "token_fingerprint": meta.get("token_fingerprint"),
                "host_path": meta.get("host_path"),
                "daemons_stopped": restarted,
                "proxy": proxy_note,
            },
        )
        st = engine_auth.status()
        out = st.to_public()
        out["daemons_stopped"] = restarted
        out["synced"] = meta
        return out

    def claude_auth_clear(self) -> dict[str, Any]:
        from . import engine_auth

        engine_auth.clear_oauth(actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        self.store.audit_write(
            "admin_claude_auth_clear",
            actor="admin",
            detail={"configured": False, "daemons_stopped": restarted},
        )
        st = engine_auth.status()
        out = st.to_public()
        out["daemons_stopped"] = restarted
        return out

    def claude_auth_verify(self) -> dict[str, Any]:
        """Best-effort credential check (no secret echo)."""
        from . import engine_auth

        st = engine_auth.status()
        result: dict[str, Any] = st.to_public()
        if st.mode == engine_auth.MODE_GATEWAY:
            result["verify"] = {
                "ok": st.ready,
                "kind": "gateway_env",
                "detail": "gateway base+key present" if st.ready else st.error,
            }
            return result
        oauth = engine_auth.load_oauth(refresh_if_needed=True)
        if not oauth:
            result["verify"] = {
                "ok": False,
                "kind": "subscription",
                "detail": "no credentials",
            }
            return result
        # Presence + optional refresh is enough for phase-1 verify.
        result["verify"] = {
            "ok": True,
            "kind": "subscription",
            "detail": "credentials loaded"
            + (" (refresh available)" if oauth.get("refreshToken") else " (access only)"),
            "token_fingerprint": engine_auth.public_subscription_meta(oauth).get(
                "token_fingerprint"
            ),
        }
        return result
