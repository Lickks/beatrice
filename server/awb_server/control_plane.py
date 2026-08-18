from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlparse

from .control_store import (
    AuthenticationError,
    ConflictError,
    ControlStoreProtocol,
    NotFoundError,
    hash_secret,
    iso_utc,
    new_opaque_token,
)
from .node_tokens import NodeTokenSigner

ROLE_CONTROL_PLANE = "control-plane"
ROLE_EXECUTION_NODE = "execution-node"
VALID_ROLES = frozenset({ROLE_CONTROL_PLANE, ROLE_EXECUTION_NODE})
VALID_NODE_STATUSES = frozenset({"offline", "online", "maintenance", "disabled"})


class ControlPlaneError(RuntimeError):
    code = "control_plane_error"


class ValidationError(ControlPlaneError):
    code = "validation_error"


class ImmutableUsernameError(ControlPlaneError):
    code = "username_immutable"


class LoginError(ControlPlaneError):
    code = "login_failed"


@dataclass
class ControlPlaneService:
    store: ControlStoreProtocol
    signer: NodeTokenSigner
    control_session_ttl_seconds: int = 30 * 24 * 60 * 60
    node_access_ttl_seconds: int = 15 * 60
    node_admin_ttl_seconds: int = 5 * 60

    def create_node(self, *, name: str, public_url: str, maintenance: bool = False) -> dict[str, Any]:
        node, credential = self.store.create_node(
            name=self._required(name, "name"),
            public_url=self._url(public_url),
            maintenance=maintenance,
        )
        return {"node": node, "credential": credential, "warnings": self._node_warnings(node)}

    def bootstrap_node(
        self,
        *,
        node_id: str,
        name: str,
        public_url: str,
        credential: str,
        maintenance: bool = False,
    ) -> dict[str, Any]:
        """Idempotently pre-register a development node with an explicit secret."""
        clean_id = self._required(node_id, "node_id")
        clean_name = self._required(name, "name")
        clean_credential = self._required(credential, "credential")
        existing_by_id = self.store.get_node(clean_id)
        existing_by_name = next(
            (node for node in self.store.list_nodes() if node["name"] == clean_name), None
        )
        if existing_by_id is not None or existing_by_name is not None:
            if (
                existing_by_id is None
                or existing_by_name is None
                or existing_by_id["id"] != existing_by_name["id"]
            ):
                raise ConflictError(f"bootstrap node id/name mismatch: {clean_id}/{clean_name}")
            if not self.store.authenticate_node_credential(clean_id, clean_credential):
                raise ConflictError(f"bootstrap credential mismatch for node: {clean_id}")
            return {
                "node": existing_by_id,
                "created": False,
                "warnings": self._node_warnings(existing_by_id),
            }
        node, _ = self.store.create_node(
            node_id=clean_id,
            name=clean_name,
            public_url=self._url(public_url),
            maintenance=maintenance,
            credential=clean_credential,
        )
        return {"node": node, "created": True, "warnings": self._node_warnings(node)}

    def list_nodes(self) -> list[dict[str, Any]]:
        return self.store.list_nodes()

    def get_node(self, node_id: str) -> dict[str, Any]:
        node = self.store.get_node(node_id)
        if node is None:
            raise NotFoundError(f"node not found: {node_id}")
        return node

    def update_node(
        self,
        node_id: str,
        *,
        name: str | None = None,
        public_url: str | None = None,
        status: str | None = None,
        maintenance: bool | None = None,
    ) -> dict[str, Any]:
        changes: dict[str, Any] = {}
        if name is not None:
            changes["name"] = self._required(name, "name")
        if public_url is not None:
            changes["public_url"] = self._url(public_url)
        if status is not None:
            if status not in VALID_NODE_STATUSES:
                raise ValidationError(f"invalid node status: {status}")
            changes["status"] = status
        if maintenance is not None:
            changes["maintenance"] = maintenance
        node = self.store.update_node(node_id, **changes)
        return {"node": node, "warnings": self._node_warnings(node)}

    def rotate_node_credential(self, node_id: str) -> dict[str, Any]:
        return {"node_id": node_id, "credential": self.store.rotate_node_credential(node_id)}

    def register_node(
        self,
        *,
        node_id: str,
        credential: str,
        public_url: str | None = None,
        server_version: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._require_node_credential(node_id, credential)
        changes: dict[str, Any] = {}
        if public_url is not None:
            changes["public_url"] = self._url(public_url)
        if server_version is not None:
            changes["server_version"] = self._required(server_version, "server_version")
        if metadata is not None:
            changes["metadata"] = metadata
        node = self.store.register_node(node_id, **changes)
        admin_token, expires_at = self.signer.issue_admin_token(
            node_id=node_id, ttl_seconds=self.node_admin_ttl_seconds
        )
        return {
            "node": node,
            "node_admin_token": admin_token,
            "node_admin_token_expires_at": self._timestamp(expires_at),
            "warnings": self._node_warnings(node),
        }

    def heartbeat_node(
        self,
        *,
        node_id: str,
        credential: str,
        server_version: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._require_node_credential(node_id, credential)
        changes: dict[str, Any] = {}
        if server_version is not None:
            changes["server_version"] = self._required(server_version, "server_version")
        if metadata is not None:
            changes["metadata"] = metadata
        node = self.store.heartbeat_node(node_id, **changes)
        return {"node": node, "warnings": self._node_warnings(node)}

    def create_user(
        self,
        *,
        username: str,
        password: str | None = None,
        display_name: str | None = None,
        node_id: str | None = None,
        active: bool = True,
    ) -> dict[str, Any]:
        initial_password = password or new_opaque_token("")[:16]
        user = self.store.create_user(
            username=self._required(username, "username"),
            password=self._password(initial_password),
            display_name=display_name.strip() if display_name and display_name.strip() else None,
            active=active,
        )
        warnings: list[str] = []
        assignment = None
        if node_id is not None:
            assigned = self.assign_user(user["id"], node_id)
            assignment = assigned["assignment"]
            warnings = assigned["warnings"]
        return {
            "user": user,
            "assignment": assignment,
            "warnings": warnings,
            "initial_password": initial_password,
        }

    def update_user(
        self,
        user_id: str,
        *,
        username: str | None = None,
        display_name: str | None = None,
        password: str | None = None,
        active: bool | None = None,
        node_id: str | None = None,
    ) -> dict[str, Any]:
        changes: dict[str, Any] = {}
        if username is not None:
            current = self.store.get_user(user_id)
            if current is None:
                raise NotFoundError(f"user not found: {user_id}")
            requested_username = self._required(username, "username")
            if requested_username != current["username"]:
                raise ImmutableUsernameError("username cannot be changed")
        if display_name is not None:
            changes["display_name"] = self._required(display_name, "display_name")
        if password is not None:
            changes["password"] = self._password(password)
        if active is not None:
            changes["active"] = active
        user = self.store.update_user(user_id, **changes)
        revoked_sessions = self.store.revoke_user_control_sessions(user_id) if password is not None else 0
        assignment = self.store.get_user_assignment(user_id)
        warnings: list[str] = []
        if node_id is not None:
            assigned = self.assign_user(user_id, node_id)
            assignment = assigned["assignment"]
            warnings = assigned["warnings"]
        elif assignment:
            node = self.store.get_node(assignment["node_id"])
            warnings = self._node_warnings(node) if node else ["assigned_node_missing"]
        return {
            "user": user,
            "assignment": assignment,
            "warnings": warnings,
            "revoked_control_sessions": revoked_sessions,
        }

    def assign_user(self, user_id: str, node_id: str) -> dict[str, Any]:
        if self.store.get_user(user_id) is None:
            raise NotFoundError(f"user not found: {user_id}")
        node = self.store.get_node(node_id)
        if node is None:
            raise NotFoundError(f"node not found: {node_id}")
        assignment = self.store.assign_user(user_id, node_id)
        return {"assignment": assignment, "warnings": self._node_warnings(node)}

    def password_login(self, *, username: str, password: str) -> dict[str, Any]:
        user = self.store.authenticate_user(username, password)
        if user is None:
            raise LoginError("invalid username or password")
        assignment = self.store.get_user_assignment(user["id"])
        if assignment is None:
            raise LoginError("user has no assigned execution node")
        node = self.store.get_node(assignment["node_id"])
        if node is None:
            raise LoginError("assigned execution node does not exist")
        control_token, control_expires_at = self._new_control_session(user["id"])
        node_token, node_expires_at = self.signer.issue_access_token(
            user_id=user["id"],
            node_id=node["id"],
            assignment_revision=int(assignment["revision"]),
            ttl_seconds=self.node_access_ttl_seconds,
        )
        return self._login_response(
            user=user,
            node=node,
            control_token=control_token,
            control_expires_at=control_expires_at,
            node_token=node_token,
            node_expires_at=node_expires_at,
            assignment_revision=int(assignment["revision"]),
        )

    def logout(self, control_token: str) -> dict[str, Any]:
        return {"logged_out": self.store.revoke_control_session(hash_secret(control_token))}

    # Admin UI/RPC adapters. Control Plane users are presented as operators there.
    def admin_node_list(self) -> list[dict[str, Any]]:
        return self.list_nodes()

    def admin_node_get(self, node_id: str) -> dict[str, Any]:
        return self.get_node(node_id)

    def admin_node_update(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self.update_node(node_id, **changes)

    def admin_node_rotate_credential(self, node_id: str) -> dict[str, Any]:
        return self.rotate_node_credential(node_id)

    def admin_operator_create(self, **params: Any) -> dict[str, Any]:
        return self.create_user(**params)

    def admin_operator_update(self, user_id: str, **changes: Any) -> dict[str, Any]:
        return self.update_user(user_id, **changes)

    def admin_operator_assign(self, user_id: str, node_id: str) -> dict[str, Any]:
        return self.assign_user(user_id, node_id)

    def refresh_node_token(self, control_token: str) -> dict[str, Any]:
        old_hash = hash_secret(control_token)
        session = self._active_session(old_hash)
        user = self.store.get_user(session["user_id"])
        if user is None or not user["active"]:
            raise AuthenticationError("control session user is inactive")
        assignment = self.store.get_user_assignment(user["id"])
        if assignment is None:
            raise AuthenticationError("control session user has no assigned node")
        node = self.store.get_node(assignment["node_id"])
        if node is None:
            raise AuthenticationError("assigned execution node does not exist")
        new_control_token = new_opaque_token("cps_")
        control_expires_at = self._future_iso(self.control_session_ttl_seconds)
        self.store.refresh_control_session(
            old_token_hash=old_hash,
            new_token_hash=hash_secret(new_control_token),
            expires_at=control_expires_at,
        )
        node_token, node_expires_at = self.signer.issue_access_token(
            user_id=user["id"],
            node_id=node["id"],
            assignment_revision=int(assignment["revision"]),
            ttl_seconds=self.node_access_ttl_seconds,
        )
        return self._login_response(
            user=user,
            node=node,
            control_token=new_control_token,
            control_expires_at=control_expires_at,
            node_token=node_token,
            node_expires_at=node_expires_at,
            assignment_revision=int(assignment["revision"]),
        )

    def _new_control_session(self, user_id: str) -> tuple[str, str]:
        token = new_opaque_token("cps_")
        expires_at = self._future_iso(self.control_session_ttl_seconds)
        self.store.create_control_session(
            user_id=user_id, token_hash=hash_secret(token), expires_at=expires_at
        )
        return token, expires_at

    def _active_session(self, token_hash: str) -> dict[str, Any]:
        session = self.store.get_control_session(token_hash)
        if session is None or session["revoked_at"] is not None:
            raise AuthenticationError("control session is invalid")
        try:
            expires_at = datetime.fromisoformat(session["expires_at"])
        except (TypeError, ValueError) as exc:
            raise AuthenticationError("control session expiry is invalid") from exc
        if expires_at <= datetime.now(timezone.utc):
            raise AuthenticationError("control session has expired")
        return session

    def _require_node_credential(self, node_id: str, credential: str) -> None:
        if not self.store.authenticate_node_credential(node_id, credential):
            raise AuthenticationError("invalid node credential")

    @staticmethod
    def _node_warnings(node: dict[str, Any] | None) -> list[str]:
        if node is None:
            return ["assigned_node_missing"]
        warnings: list[str] = []
        if node["status"] != "online":
            warnings.append("node_offline")
        if node["maintenance"] or node["status"] == "maintenance":
            warnings.append("node_maintenance")
        return warnings

    @staticmethod
    def _login_response(
        *,
        user: dict[str, Any],
        node: dict[str, Any],
        control_token: str,
        control_expires_at: str,
        node_token: str,
        node_expires_at: int,
        assignment_revision: int,
    ) -> dict[str, Any]:
        return {
            "control_token": control_token,
            "control_token_expires_at": control_expires_at,
            "node": {
                "id": node["id"],
                "url": node["public_url"],
                "status": node["status"],
                "maintenance": bool(node["maintenance"]),
                "assignment_revision": assignment_revision,
            },
            "node_token": node_token,
            "node_token_expires_at": ControlPlaneService._timestamp(node_expires_at),
            "user": user,
            "warnings": ControlPlaneService._node_warnings(node),
        }

    @staticmethod
    def _required(value: str, name: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValidationError(f"{name} is required")
        return cleaned

    @staticmethod
    def _password(value: str) -> str:
        if len(value) < 8:
            raise ValidationError("password must contain at least 8 characters")
        return value

    @staticmethod
    def _url(value: str) -> str:
        cleaned = value.strip().rstrip("/")
        parsed = urlparse(cleaned)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValidationError("public_url must be an absolute HTTP(S) URL")
        return cleaned

    @staticmethod
    def _future_iso(ttl_seconds: int) -> str:
        return iso_utc(datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds))

    @staticmethod
    def _timestamp(value: int) -> str:
        return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="seconds")
