from __future__ import annotations

import copy
import hashlib
import hmac
import secrets
import threading
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterator, Protocol

import pymysql
from pymysql.err import IntegrityError

from .store import MysqlConfig, hash_password, verify_password_hash

SCHEMA_VERSION = 2


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(value: datetime | None = None) -> str:
    return (value or utc_now()).astimezone(timezone.utc).isoformat(timespec="seconds")


def new_id(prefix: str) -> str:
    return prefix + uuid.uuid4().hex


def new_opaque_token(prefix: str) -> str:
    return prefix + secrets.token_urlsafe(32)


def hash_secret(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class ControlStoreError(RuntimeError):
    code = "control_store_error"


class ConflictError(ControlStoreError):
    code = "conflict"


class NotFoundError(ControlStoreError):
    code = "not_found"


class AuthenticationError(ControlStoreError):
    code = "authentication_failed"


class ControlStoreProtocol(Protocol):
    def ping(self) -> bool: ...
    def create_node(self, *, name: str, public_url: str, maintenance: bool = False, credential: str | None = None, node_id: str | None = None) -> tuple[dict[str, Any], str]: ...
    def list_nodes(self) -> list[dict[str, Any]]: ...
    def get_node(self, node_id: str) -> dict[str, Any] | None: ...
    def update_node(self, node_id: str, **changes: Any) -> dict[str, Any]: ...
    def rotate_node_credential(self, node_id: str) -> str: ...
    def authenticate_node_credential(self, node_id: str, credential: str) -> bool: ...
    def register_node(self, node_id: str, **changes: Any) -> dict[str, Any]: ...
    def heartbeat_node(self, node_id: str, **changes: Any) -> dict[str, Any]: ...
    def create_user(self, *, username: str, password: str, display_name: str | None = None, active: bool = True) -> dict[str, Any]: ...
    def update_user(self, user_id: str, **changes: Any) -> dict[str, Any]: ...
    def get_user(self, user_id: str) -> dict[str, Any] | None: ...
    def get_user_by_username(self, username: str) -> dict[str, Any] | None: ...
    def list_users(self) -> list[dict[str, Any]]: ...
    def user_session_summary(self, user_id: str) -> dict[str, Any]: ...
    def list_user_projections(self, node_id: str) -> list[dict[str, Any]]: ...
    def delete_user(self, user_id: str) -> bool: ...
    def authenticate_user(self, username: str, password: str) -> dict[str, Any] | None: ...
    def assign_user(self, user_id: str, node_id: str) -> dict[str, Any]: ...
    def get_user_assignment(self, user_id: str) -> dict[str, Any] | None: ...
    def create_control_session(self, *, user_id: str, token_hash: str, expires_at: str) -> dict[str, Any]: ...
    def get_control_session(self, token_hash: str) -> dict[str, Any] | None: ...
    def refresh_control_session(self, *, old_token_hash: str, new_token_hash: str, expires_at: str) -> dict[str, Any]: ...
    def revoke_control_session(self, token_hash: str) -> bool: ...
    def revoke_user_control_sessions(self, user_id: str) -> int: ...
    def get_platform_setting(self, key: str) -> Any | None: ...
    def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None: ...


_SCHEMA_DDL = (
    """
    CREATE TABLE IF NOT EXISTS schema_meta (
        component VARCHAR(64) PRIMARY KEY,
        version INT NOT NULL,
        updated_at VARCHAR(40) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
    """
    CREATE TABLE IF NOT EXISTS nodes (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        public_url VARCHAR(2048) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'offline',
        maintenance TINYINT(1) NOT NULL DEFAULT 0,
        server_version VARCHAR(128) NULL,
        last_heartbeat_at VARCHAR(40) NULL,
        metadata_json JSON NULL,
        desired_config_revision BIGINT NOT NULL DEFAULT 0,
        applied_config_revision BIGINT NOT NULL DEFAULT 0,
        config_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending',
        config_sync_error TEXT NULL,
        config_applied_at VARCHAR(40) NULL,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_control_nodes_name (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
    """
    CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        username VARCHAR(128) NOT NULL,
        display_name VARCHAR(256) NOT NULL,
        password_hash VARCHAR(256) NOT NULL,
        active TINYINT(1) NOT NULL DEFAULT 1,
        lifecycle VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_control_users_username (username)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
    """
    CREATE TABLE IF NOT EXISTS user_node_assignments (
        user_id VARCHAR(64) PRIMARY KEY,
        node_id VARCHAR(64) NOT NULL,
        revision BIGINT NOT NULL DEFAULT 1,
        assigned_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        KEY idx_control_assignments_node (node_id),
        CONSTRAINT fk_control_assignment_user FOREIGN KEY (user_id) REFERENCES users(id),
        CONSTRAINT fk_control_assignment_node FOREIGN KEY (node_id) REFERENCES nodes(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
    """
    CREATE TABLE IF NOT EXISTS node_credentials (
        id VARCHAR(64) PRIMARY KEY,
        node_id VARCHAR(64) NOT NULL,
        credential_hash VARCHAR(64) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        last_used_at VARCHAR(40) NULL,
        revoked_at VARCHAR(40) NULL,
        UNIQUE KEY uq_control_node_credential_hash (credential_hash),
        KEY idx_control_node_credentials_node (node_id),
        CONSTRAINT fk_control_credential_node FOREIGN KEY (node_id) REFERENCES nodes(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
    """
    CREATE TABLE IF NOT EXISTS control_sessions (
        id VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(64) NOT NULL,
        token_hash VARCHAR(64) NOT NULL,
        expires_at VARCHAR(40) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        refreshed_at VARCHAR(40) NULL,
        revoked_at VARCHAR(40) NULL,
        UNIQUE KEY uq_control_session_hash (token_hash),
        KEY idx_control_sessions_user (user_id),
        CONSTRAINT fk_control_session_user FOREIGN KEY (user_id) REFERENCES users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
    """
    CREATE TABLE IF NOT EXISTS platform_settings (
        setting_key VARCHAR(128) PRIMARY KEY,
        value_json MEDIUMTEXT NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        updated_by VARCHAR(128) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
)


class ControlStore:
    """MySQL-backed Control Plane fact store with schema version v1."""

    def __init__(self, mysql: MysqlConfig) -> None:
        self.mysql = mysql
        if self.mysql.create_database:
            self._ensure_database()
        self._init_schema()

    def _ensure_database(self) -> None:
        kwargs = self.mysql.connect_kwargs(database="")
        kwargs.pop("database", None)
        conn = pymysql.connect(**kwargs)
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"CREATE DATABASE IF NOT EXISTS `{self.mysql.database}` "
                    "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
                )
            conn.commit()
        finally:
            conn.close()

    @contextmanager
    def _conn(self) -> Iterator[pymysql.Connection]:
        conn = pymysql.connect(**self.mysql.connect_kwargs())
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                for statement in _SCHEMA_DDL:
                    cur.execute(statement)
                cur.execute("SELECT version FROM schema_meta WHERE component = 'control-plane'")
                row = cur.fetchone()
                if row and int(row["version"]) > SCHEMA_VERSION:
                    raise ControlStoreError(
                        f"unsupported control schema version: {row['version']}"
                    )
                if row and int(row["version"]) < 2:
                    for statement in (
                        "ALTER TABLE users ADD COLUMN lifecycle VARCHAR(32) NOT NULL DEFAULT 'active' AFTER active",
                        "ALTER TABLE nodes ADD COLUMN desired_config_revision BIGINT NOT NULL DEFAULT 0 AFTER metadata_json",
                        "ALTER TABLE nodes ADD COLUMN applied_config_revision BIGINT NOT NULL DEFAULT 0 AFTER desired_config_revision",
                        "ALTER TABLE nodes ADD COLUMN config_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending' AFTER applied_config_revision",
                        "ALTER TABLE nodes ADD COLUMN config_sync_error TEXT NULL AFTER config_sync_status",
                        "ALTER TABLE nodes ADD COLUMN config_applied_at VARCHAR(40) NULL AFTER config_sync_error",
                    ):
                        cur.execute(statement)
                cur.execute(
                    "INSERT INTO schema_meta(component, version, updated_at) VALUES (%s, %s, %s) "
                    "ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at)",
                    ("control-plane", SCHEMA_VERSION, iso_utc()),
                )

    def ping(self) -> bool:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
                row = cur.fetchone()
        return bool(row)

    @staticmethod
    def _public_user(row: dict[str, Any]) -> dict[str, Any]:
        result = dict(row)
        result.pop("password_hash", None)
        result["active"] = bool(result["active"])
        result["lifecycle"] = str(result.get("lifecycle") or "active")
        return result

    @staticmethod
    def _public_node(row: dict[str, Any]) -> dict[str, Any]:
        result = dict(row)
        result["maintenance"] = bool(result["maintenance"])
        metadata = result.pop("metadata_json", None)
        if isinstance(metadata, str):
            import json
            metadata = json.loads(metadata)
        result["metadata"] = metadata or {}
        return result

    def create_node(self, *, name: str, public_url: str, maintenance: bool = False, credential: str | None = None, node_id: str | None = None) -> tuple[dict[str, Any], str]:
        now = iso_utc()
        node_id = node_id or new_id("node_")
        credential = credential or new_opaque_token("ncred_")
        try:
            with self._conn() as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        "INSERT INTO nodes(id,name,public_url,status,maintenance,created_at,updated_at) "
                        "VALUES (%s,%s,%s,'offline',%s,%s,%s)",
                        (node_id, name, public_url, int(maintenance), now, now),
                    )
                    cur.execute(
                        "INSERT INTO node_credentials(id,node_id,credential_hash,created_at) VALUES (%s,%s,%s,%s)",
                        (new_id("ncred_"), node_id, hash_secret(credential), now),
                    )
        except IntegrityError as exc:
            raise ConflictError(f"node id or name already exists: {node_id}/{name}") from exc
        node = self.get_node(node_id)
        assert node is not None
        return node, credential

    def list_nodes(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM nodes ORDER BY created_at, id")
                return [self._public_node(row) for row in cur.fetchall()]

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM nodes WHERE id=%s", (node_id,))
                row = cur.fetchone()
                return self._public_node(row) if row else None

    def update_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        allowed = {
            "name", "public_url", "status", "maintenance", "desired_config_revision",
            "applied_config_revision", "config_sync_status", "config_sync_error",
            "config_applied_at",
        }
        values = {key: value for key, value in changes.items() if key in allowed}
        if not values:
            node = self.get_node(node_id)
            if node is None:
                raise NotFoundError(f"node not found: {node_id}")
            return node
        values["updated_at"] = iso_utc()
        if "maintenance" in values:
            values["maintenance"] = int(bool(values["maintenance"]))
        sql = "UPDATE nodes SET " + ",".join(f"{key}=%s" for key in values) + " WHERE id=%s"
        try:
            with self._conn() as conn:
                with conn.cursor() as cur:
                    cur.execute(sql, (*values.values(), node_id))
                    if cur.rowcount == 0 and self.get_node(node_id) is None:
                        raise NotFoundError(f"node not found: {node_id}")
        except IntegrityError as exc:
            raise ConflictError("node name already exists") from exc
        node = self.get_node(node_id)
        assert node is not None
        return node

    def rotate_node_credential(self, node_id: str) -> str:
        credential = new_opaque_token("ncred_")
        now = iso_utc()
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT id FROM nodes WHERE id=%s FOR UPDATE", (node_id,))
                if not cur.fetchone():
                    raise NotFoundError(f"node not found: {node_id}")
                cur.execute(
                    "UPDATE node_credentials SET revoked_at=%s WHERE node_id=%s AND revoked_at IS NULL",
                    (now, node_id),
                )
                cur.execute(
                    "INSERT INTO node_credentials(id,node_id,credential_hash,created_at) VALUES (%s,%s,%s,%s)",
                    (new_id("ncred_"), node_id, hash_secret(credential), now),
                )
        return credential

    def authenticate_node_credential(self, node_id: str, credential: str) -> bool:
        digest = hash_secret(credential)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT id,credential_hash FROM node_credentials "
                    "WHERE node_id=%s AND credential_hash=%s AND revoked_at IS NULL",
                    (node_id, digest),
                )
                row = cur.fetchone()
                valid = bool(row and hmac.compare_digest(row["credential_hash"], digest))
                if valid:
                    cur.execute(
                        "UPDATE node_credentials SET last_used_at=%s WHERE id=%s",
                        (iso_utc(), row["id"]),
                    )
                return valid

    def _node_runtime_update(self, node_id: str, *, heartbeat: bool, **changes: Any) -> dict[str, Any]:
        import json
        allowed = {
            "public_url", "server_version", "metadata", "desired_config_revision",
            "applied_config_revision", "config_sync_status", "config_sync_error",
            "config_applied_at",
        }
        values = {key: value for key, value in changes.items() if key in allowed}
        if "metadata" in values:
            values["metadata_json"] = json.dumps(values.pop("metadata"), separators=(",", ":"))
        now = iso_utc()
        values.update(status="online", updated_at=now)
        if heartbeat:
            values["last_heartbeat_at"] = now
        sql = "UPDATE nodes SET " + ",".join(f"{key}=%s" for key in values) + " WHERE id=%s"
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, (*values.values(), node_id))
                if cur.rowcount == 0 and self.get_node(node_id) is None:
                    raise NotFoundError(f"node not found: {node_id}")
        node = self.get_node(node_id)
        assert node is not None
        return node

    def register_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self._node_runtime_update(node_id, heartbeat=True, **changes)

    def heartbeat_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self._node_runtime_update(node_id, heartbeat=True, **changes)

    def create_user(self, *, username: str, password: str, display_name: str | None = None, active: bool = True) -> dict[str, Any]:
        now = iso_utc()
        user_id = new_id("user_")
        try:
            with self._conn() as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        "INSERT INTO users(id,username,display_name,password_hash,active,lifecycle,created_at,updated_at) "
                        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s)",
                        (user_id, username, display_name or username, hash_password(password), int(active), "active" if active else "suspended", now, now),
                    )
        except IntegrityError as exc:
            raise ConflictError(f"username already exists: {username}") from exc
        user = self.get_user(user_id)
        assert user is not None
        return user

    def update_user(self, user_id: str, **changes: Any) -> dict[str, Any]:
        if "username" in changes:
            current = self.get_user(user_id)
            if current is None:
                raise NotFoundError(f"user not found: {user_id}")
            if str(changes["username"]) != current["username"]:
                raise ValueError("username cannot be changed")
            changes.pop("username")
        allowed = {"username", "display_name", "active", "lifecycle"}
        values = {key: value for key, value in changes.items() if key in allowed}
        if "password" in changes:
            values["password_hash"] = hash_password(str(changes["password"]))
        if not values:
            user = self.get_user(user_id)
            if user is None:
                raise NotFoundError(f"user not found: {user_id}")
            return user
        if "active" in values:
            values["active"] = int(bool(values["active"]))
            if "lifecycle" not in values:
                values["lifecycle"] = "active" if values["active"] else "suspended"
        if "lifecycle" in values:
            lifecycle = str(values["lifecycle"])
            if lifecycle not in {"active", "suspended", "archived"}:
                raise ValueError(f"invalid lifecycle: {lifecycle}")
            values["active"] = int(lifecycle == "active")
        values["updated_at"] = iso_utc()
        sql = "UPDATE users SET " + ",".join(f"{key}=%s" for key in values) + " WHERE id=%s"
        try:
            with self._conn() as conn:
                with conn.cursor() as cur:
                    cur.execute(sql, (*values.values(), user_id))
                    if cur.rowcount == 0:
                        raise NotFoundError(f"user not found: {user_id}")
        except IntegrityError as exc:
            raise ConflictError("username already exists") from exc
        user = self.get_user(user_id)
        assert user is not None
        return user

    def get_user(self, user_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM users WHERE id=%s", (user_id,))
                row = cur.fetchone()
                return self._public_user(row) if row else None

    def get_user_by_username(self, username: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM users WHERE username=%s", (username,))
                row = cur.fetchone()
                return self._public_user(row) if row else None

    def list_users(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT u.*, a.node_id AS home_node_id, a.revision AS assignment_revision "
                    "FROM users u LEFT JOIN user_node_assignments a ON a.user_id=u.id "
                    "ORDER BY u.username"
                )
                return [self._public_user(row) for row in cur.fetchall()]

    def user_session_summary(self, user_id: str) -> dict[str, Any]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COUNT(*) AS active_count, MAX(COALESCE(refreshed_at,created_at)) AS last_session_at "
                    "FROM control_sessions WHERE user_id=%s AND revoked_at IS NULL AND expires_at>%s",
                    (user_id, iso_utc()),
                )
                row = cur.fetchone() or {}
        return {
            "control_session_count": int(row.get("active_count") or 0),
            "last_login_at": row.get("last_session_at"),
            "last_control_session_at": row.get("last_session_at"),
        }

    def list_user_projections(self, node_id: str) -> list[dict[str, Any]]:
        return [
            {
                "user_id": user["id"],
                "username": user["username"],
                "display_name": user["display_name"],
                "active": bool(user["active"]),
                "lifecycle": str(user.get("lifecycle") or "active"),
                "assignment_revision": int(user["assignment_revision"]),
            }
            for user in self.list_users()
            if user.get("home_node_id") == node_id
        ]

    def delete_user(self, user_id: str) -> bool:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM control_sessions WHERE user_id=%s", (user_id,))
                cur.execute("DELETE FROM user_node_assignments WHERE user_id=%s", (user_id,))
                cur.execute("DELETE FROM users WHERE id=%s", (user_id,))
                return cur.rowcount > 0

    def authenticate_user(self, username: str, password: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM users WHERE username=%s", (username,))
                row = cur.fetchone()
        if not row or not bool(row["active"]) or not verify_password_hash(row["password_hash"], password):
            return None
        return self._public_user(row)

    def assign_user(self, user_id: str, node_id: str) -> dict[str, Any]:
        now = iso_utc()
        try:
            with self._conn() as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT node_id,revision FROM user_node_assignments WHERE user_id=%s FOR UPDATE",
                        (user_id,),
                    )
                    current = cur.fetchone()
                    if current is None:
                        cur.execute(
                            "INSERT INTO user_node_assignments(user_id,node_id,revision,assigned_at,updated_at) "
                            "VALUES (%s,%s,1,%s,%s)",
                            (user_id, node_id, now, now),
                        )
                    elif current["node_id"] != node_id:
                        cur.execute(
                            "UPDATE user_node_assignments SET node_id=%s,revision=revision+1,updated_at=%s "
                            "WHERE user_id=%s",
                            (node_id, now, user_id),
                        )
        except IntegrityError as exc:
            raise NotFoundError("user or node not found") from exc
        assignment = self.get_user_assignment(user_id)
        assert assignment is not None
        return assignment

    def get_user_assignment(self, user_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM user_node_assignments WHERE user_id=%s", (user_id,))
                return cur.fetchone()

    def create_control_session(self, *, user_id: str, token_hash: str, expires_at: str) -> dict[str, Any]:
        row = {
            "id": new_id("csess_"), "user_id": user_id, "token_hash": token_hash,
            "expires_at": expires_at, "created_at": iso_utc(), "refreshed_at": None, "revoked_at": None,
        }
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO control_sessions(id,user_id,token_hash,expires_at,created_at) VALUES (%s,%s,%s,%s,%s)",
                    (row["id"], user_id, token_hash, expires_at, row["created_at"]),
                )
        return row

    def get_control_session(self, token_hash: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM control_sessions WHERE token_hash=%s", (token_hash,))
                return cur.fetchone()

    def refresh_control_session(self, *, old_token_hash: str, new_token_hash: str, expires_at: str) -> dict[str, Any]:
        now = iso_utc()
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM control_sessions WHERE token_hash=%s FOR UPDATE", (old_token_hash,))
                row = cur.fetchone()
                if not row:
                    raise AuthenticationError("control session is invalid")
                cur.execute(
                    "UPDATE control_sessions SET token_hash=%s,expires_at=%s,refreshed_at=%s WHERE id=%s",
                    (new_token_hash, expires_at, now, row["id"]),
                )
        row.update(token_hash=new_token_hash, expires_at=expires_at, refreshed_at=now)
        return row

    def revoke_control_session(self, token_hash: str) -> bool:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE control_sessions SET revoked_at=%s WHERE token_hash=%s AND revoked_at IS NULL",
                    (iso_utc(), token_hash),
                )
                return cur.rowcount > 0

    def revoke_user_control_sessions(self, user_id: str) -> int:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE control_sessions SET revoked_at=%s WHERE user_id=%s AND revoked_at IS NULL",
                    (iso_utc(), user_id),
                )
                return int(cur.rowcount)

    def get_platform_setting(self, key: str) -> Any | None:
        import json

        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT value_json FROM platform_settings WHERE setting_key=%s", (key,))
                row = cur.fetchone()
        return json.loads(row["value_json"]) if row else None

    def set_platform_setting(
        self,
        key: str,
        value: Any,
        *,
        updated_by: str | None = None,
    ) -> None:
        import json

        payload = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO platform_settings(setting_key,value_json,updated_at,updated_by) "
                    "VALUES(%s,%s,%s,%s) ON DUPLICATE KEY UPDATE "
                    "value_json=VALUES(value_json),updated_at=VALUES(updated_at),updated_by=VALUES(updated_by)",
                    (key, payload, iso_utc(), updated_by),
                )


class InMemoryControlStore:
    """Behavioral test double for ControlStore; never persists plaintext secrets."""

    schema_version = SCHEMA_VERSION

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.nodes: dict[str, dict[str, Any]] = {}
        self.users: dict[str, dict[str, Any]] = {}
        self.assignments: dict[str, dict[str, Any]] = {}
        self.node_credentials: dict[str, dict[str, Any]] = {}
        self.control_sessions: dict[str, dict[str, Any]] = {}
        self.platform_settings: dict[str, Any] = {}

    def ping(self) -> bool:
        return True

    @staticmethod
    def _copy(row: dict[str, Any] | None) -> dict[str, Any] | None:
        return copy.deepcopy(row) if row else None

    @staticmethod
    def _public_user(row: dict[str, Any]) -> dict[str, Any]:
        result = copy.deepcopy(row)
        result.pop("password_hash", None)
        return result

    def create_node(self, *, name: str, public_url: str, maintenance: bool = False, credential: str | None = None, node_id: str | None = None) -> tuple[dict[str, Any], str]:
        with self._lock:
            if node_id is not None and node_id in self.nodes:
                raise ConflictError(f"node id already exists: {node_id}")
            if any(row["name"] == name for row in self.nodes.values()):
                raise ConflictError(f"node name already exists: {name}")
            now = iso_utc()
            node = {
                "id": node_id or new_id("node_"), "name": name, "public_url": public_url,
                "status": "offline", "maintenance": bool(maintenance), "server_version": None,
                "last_heartbeat_at": None, "metadata": {}, "created_at": now, "updated_at": now,
                "desired_config_revision": 0, "applied_config_revision": 0,
                "config_sync_status": "pending", "config_sync_error": None,
                "config_applied_at": None,
            }
            credential = credential or new_opaque_token("ncred_")
            self.nodes[node["id"]] = node
            self.node_credentials[new_id("ncred_")] = {
                "node_id": node["id"], "credential_hash": hash_secret(credential),
                "created_at": now, "last_used_at": None, "revoked_at": None,
            }
            return copy.deepcopy(node), credential

    def list_nodes(self) -> list[dict[str, Any]]:
        return copy.deepcopy(sorted(self.nodes.values(), key=lambda row: (row["created_at"], row["id"])))

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        return self._copy(self.nodes.get(node_id))

    def update_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        with self._lock:
            node = self.nodes.get(node_id)
            if not node:
                raise NotFoundError(f"node not found: {node_id}")
            if "name" in changes and any(row["name"] == changes["name"] and row["id"] != node_id for row in self.nodes.values()):
                raise ConflictError("node name already exists")
            for key in (
                "name", "public_url", "status", "maintenance", "desired_config_revision",
                "applied_config_revision", "config_sync_status", "config_sync_error",
                "config_applied_at",
            ):
                if key in changes:
                    node[key] = bool(changes[key]) if key == "maintenance" else changes[key]
            node["updated_at"] = iso_utc()
            return copy.deepcopy(node)

    def rotate_node_credential(self, node_id: str) -> str:
        with self._lock:
            if node_id not in self.nodes:
                raise NotFoundError(f"node not found: {node_id}")
            now = iso_utc()
            for row in self.node_credentials.values():
                if row["node_id"] == node_id and row["revoked_at"] is None:
                    row["revoked_at"] = now
            credential = new_opaque_token("ncred_")
            self.node_credentials[new_id("ncred_")] = {
                "node_id": node_id, "credential_hash": hash_secret(credential),
                "created_at": now, "last_used_at": None, "revoked_at": None,
            }
            return credential

    def authenticate_node_credential(self, node_id: str, credential: str) -> bool:
        digest = hash_secret(credential)
        with self._lock:
            for row in self.node_credentials.values():
                if row["node_id"] == node_id and row["revoked_at"] is None and hmac.compare_digest(row["credential_hash"], digest):
                    row["last_used_at"] = iso_utc()
                    return True
        return False

    def _runtime_update(self, node_id: str, **changes: Any) -> dict[str, Any]:
        with self._lock:
            node = self.nodes.get(node_id)
            if not node:
                raise NotFoundError(f"node not found: {node_id}")
            for key in (
                "public_url", "server_version", "metadata", "desired_config_revision",
                "applied_config_revision", "config_sync_status", "config_sync_error",
                "config_applied_at",
            ):
                if key in changes:
                    node[key] = copy.deepcopy(changes[key])
            now = iso_utc()
            node.update(status="online", last_heartbeat_at=now, updated_at=now)
            return copy.deepcopy(node)

    def register_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self._runtime_update(node_id, **changes)

    def heartbeat_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self._runtime_update(node_id, **changes)

    def create_user(self, *, username: str, password: str, display_name: str | None = None, active: bool = True) -> dict[str, Any]:
        with self._lock:
            if any(row["username"] == username for row in self.users.values()):
                raise ConflictError(f"username already exists: {username}")
            now = iso_utc()
            row = {
                "id": new_id("user_"), "username": username, "display_name": display_name or username,
                "password_hash": hash_password(password), "active": bool(active),
                "lifecycle": "active" if active else "suspended", "created_at": now, "updated_at": now,
            }
            self.users[row["id"]] = row
            return self._public_user(row)

    def update_user(self, user_id: str, **changes: Any) -> dict[str, Any]:
        with self._lock:
            row = self.users.get(user_id)
            if not row:
                raise NotFoundError(f"user not found: {user_id}")
            if "username" in changes:
                if str(changes["username"]) != row["username"]:
                    raise ValueError("username cannot be changed")
                changes.pop("username")
            for key in ("username", "display_name", "active", "lifecycle"):
                if key in changes:
                    row[key] = bool(changes[key]) if key == "active" else changes[key]
            if "active" in changes and "lifecycle" not in changes:
                row["lifecycle"] = "active" if row["active"] else "suspended"
            if "lifecycle" in changes:
                lifecycle = str(changes["lifecycle"])
                if lifecycle not in {"active", "suspended", "archived"}:
                    raise ValueError(f"invalid lifecycle: {lifecycle}")
                row["active"] = lifecycle == "active"
            if "password" in changes:
                row["password_hash"] = hash_password(str(changes["password"]))
            row["updated_at"] = iso_utc()
            return self._public_user(row)

    def get_user(self, user_id: str) -> dict[str, Any] | None:
        row = self.users.get(user_id)
        return self._public_user(row) if row else None

    def get_user_by_username(self, username: str) -> dict[str, Any] | None:
        row = next((user for user in self.users.values() if user["username"] == username), None)
        return self._public_user(row) if row else None

    def list_users(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for row in sorted(self.users.values(), key=lambda user: user["username"]):
            user = self._public_user(row)
            assignment = self.assignments.get(row["id"])
            user["home_node_id"] = assignment["node_id"] if assignment else None
            user["assignment_revision"] = assignment["revision"] if assignment else None
            result.append(user)
        return result

    def user_session_summary(self, user_id: str) -> dict[str, Any]:
        active = [
            row for row in self.control_sessions.values()
            if row["user_id"] == user_id and row.get("revoked_at") is None and row["expires_at"] > iso_utc()
        ]
        last = max(
            (str(row.get("refreshed_at") or row.get("created_at") or "") for row in active),
            default=None,
        )
        return {
            "control_session_count": len(active),
            "last_login_at": last,
            "last_control_session_at": last,
        }

    def list_user_projections(self, node_id: str) -> list[dict[str, Any]]:
        return [
            {
                "user_id": user["id"],
                "username": user["username"],
                "display_name": user["display_name"],
                "active": bool(user["active"]),
                "lifecycle": str(user.get("lifecycle") or "active"),
                "assignment_revision": int(user["assignment_revision"]),
            }
            for user in self.list_users()
            if user.get("home_node_id") == node_id
        ]

    def delete_user(self, user_id: str) -> bool:
        with self._lock:
            if user_id not in self.users:
                return False
            self.users.pop(user_id)
            self.assignments.pop(user_id, None)
            self.control_sessions = {
                token: session
                for token, session in self.control_sessions.items()
                if session["user_id"] != user_id
            }
            return True

    def authenticate_user(self, username: str, password: str) -> dict[str, Any] | None:
        row = next((user for user in self.users.values() if user["username"] == username), None)
        if not row or not row["active"] or not verify_password_hash(row["password_hash"], password):
            return None
        return self._public_user(row)

    def assign_user(self, user_id: str, node_id: str) -> dict[str, Any]:
        with self._lock:
            if user_id not in self.users or node_id not in self.nodes:
                raise NotFoundError("user or node not found")
            now = iso_utc()
            old = self.assignments.get(user_id)
            changed = old is None or old["node_id"] != node_id
            row = {
                "user_id": user_id,
                "node_id": node_id,
                "revision": 1 if old is None else old["revision"] + int(changed),
                "assigned_at": old["assigned_at"] if old else now,
                "updated_at": now if changed else old["updated_at"],
            }
            self.assignments[user_id] = row
            return copy.deepcopy(row)

    def get_user_assignment(self, user_id: str) -> dict[str, Any] | None:
        return self._copy(self.assignments.get(user_id))

    def create_control_session(self, *, user_id: str, token_hash: str, expires_at: str) -> dict[str, Any]:
        if user_id not in self.users:
            raise NotFoundError(f"user not found: {user_id}")
        row = {
            "id": new_id("csess_"), "user_id": user_id, "token_hash": token_hash,
            "expires_at": expires_at, "created_at": iso_utc(), "refreshed_at": None, "revoked_at": None,
        }
        self.control_sessions[token_hash] = row
        return copy.deepcopy(row)

    def get_control_session(self, token_hash: str) -> dict[str, Any] | None:
        return self._copy(self.control_sessions.get(token_hash))

    def refresh_control_session(self, *, old_token_hash: str, new_token_hash: str, expires_at: str) -> dict[str, Any]:
        with self._lock:
            row = self.control_sessions.pop(old_token_hash, None)
            if not row:
                raise AuthenticationError("control session is invalid")
            row.update(token_hash=new_token_hash, expires_at=expires_at, refreshed_at=iso_utc())
            self.control_sessions[new_token_hash] = row
            return copy.deepcopy(row)

    def revoke_control_session(self, token_hash: str) -> bool:
        with self._lock:
            row = self.control_sessions.get(token_hash)
            if not row or row["revoked_at"] is not None:
                return False
            row["revoked_at"] = iso_utc()
            return True

    def revoke_user_control_sessions(self, user_id: str) -> int:
        revoked = 0
        with self._lock:
            for row in self.control_sessions.values():
                if row["user_id"] == user_id and row["revoked_at"] is None:
                    row["revoked_at"] = iso_utc()
                    revoked += 1
        return revoked

    def get_platform_setting(self, key: str) -> Any | None:
        return copy.deepcopy(self.platform_settings.get(key))

    def set_platform_setting(
        self,
        key: str,
        value: Any,
        *,
        updated_by: str | None = None,
    ) -> None:
        del updated_by
        self.platform_settings[key] = copy.deepcopy(value)
