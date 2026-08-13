from __future__ import annotations

from typing import Any

from .store import Operator, Store


class AdminService:
    """Single orchestration layer for admin mutations (Web + future remote ctl)."""

    def __init__(self, store: Store, *, public_base_url: str | None = None) -> None:
        self.store = store
        self.public_base_url = (public_base_url or "").rstrip("/") or None

    def create_operator(
        self,
        name: str,
        display_name: str | None = None,
        *,
        create_default_workspace: bool = True,
    ) -> dict[str, Any]:
        op = self.store.create_operator(name, display_name)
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
            detail={"name": op.name, "default_workspace": bool(ws)},
        )
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
            "default_workspace": ws,
        }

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
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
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
