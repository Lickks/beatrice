from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

from sqlalchemy import Engine, delete, func, inspect, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from awb_common.credentials import hash_password, verify_password_hash
from awb_common.db import (
    MysqlConfig,
    ensure_database,
    make_engine,
    make_sessionmaker,
    upsert,
)
from awb_cp import models as m

SCHEMA_VERSION = 5

#: 批量 UPDATE / DELETE 不需要把结果同步回 Session —— 本模块的方法要么直接返回
#: rowcount，要么另开一个 Session 重新读，没有任何在途 ORM 实例需要保持一致。
_NO_SYNC = {"synchronize_session": False}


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


#: 模型来源。gateway / subscription 由探测写入，manual 是管理端手工添加的。
MODEL_ORIGINS = ("gateway", "subscription", "manual")


def _model_row(row: m.Model) -> dict[str, Any]:
    """models 表的一行 → 稳定的 dict。

    efforts 是 JSON 列，读回来已经是 list；这里只保证元素是 str、其余形状一律归成
    None，管理端和节点两侧都不用再判类型。
    """
    raw = row.efforts
    return {
        "id": row.id,
        "display_name": row.display_name,
        "origin": row.origin,
        "first_seen_at": row.first_seen_at,
        "last_seen_at": row.last_seen_at,
        "display_name_override": row.display_name_override,
        "context_window": int(row.context_window) if row.context_window is not None else None,
        "efforts": [str(e) for e in raw] if isinstance(raw, list) else None,
        "default_effort": row.default_effort,
        "is_oneshot": bool(row.is_oneshot),
        "updated_at": row.updated_at,
    }


def _override_entry(row: dict[str, Any]) -> dict[str, Any]:
    """一行模型 → 推给节点的 override 条目；没有任何覆盖时返回空 dict。"""
    entry: dict[str, Any] = {}
    if row.get("display_name_override"):
        entry["display_name"] = str(row["display_name_override"])
    if row.get("context_window"):
        entry["context_window"] = int(row["context_window"])
    if row.get("efforts"):
        entry["efforts"] = list(row["efforts"])
    if row.get("default_effort"):
        entry["default_effort"] = str(row["default_effort"])
    if row.get("is_oneshot"):
        entry["oneshot"] = True
    return entry


class ControlStore:
    """Control Plane fact store（SQLAlchemy ORM），schema 版本见 SCHEMA_VERSION。"""

    def __init__(self, mysql: MysqlConfig | None = None, *, engine: Engine | None = None) -> None:
        """生产传 ``mysql``；测试传一个现成的 ``engine``（SQLite 内存库）。

        两个都给或都不给一律报错——「都不给」会静默连到默认的本机 MySQL，
        「都给」则说不清到底连的是哪一个。
        """
        if (mysql is None) == (engine is None):
            raise ValueError("ControlStore takes exactly one of mysql= or engine=")
        self.mysql = mysql
        if mysql is not None:
            if mysql.create_database:
                self._ensure_database()
            engine = make_engine(mysql)
        assert engine is not None
        self.engine = engine
        self._sessionmaker = make_sessionmaker(engine)
        self._init_schema()

    def _ensure_database(self) -> None:
        ensure_database(self.mysql)

    @contextmanager
    def _session(self) -> Iterator[Session]:
        """每次调用现开一个 Session。

        ControlStore 是进程内单例，而 FastAPI 的同步路由跑在线程池里；Session 一旦
        挂到实例属性上就会被多个线程共用，静默串数据。
        """
        session = self._sessionmaker()
        try:
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    def _init_schema(self) -> None:
        m.ControlBase.metadata.create_all(self.engine)
        needs_override_import = False
        with self._session() as session:
            version = session.scalar(
                select(m.SchemaMeta.version).where(m.SchemaMeta.component == "control-plane")
            )
            if version is not None and version > SCHEMA_VERSION:
                raise ControlStoreError(f"unsupported control schema version: {version}")
            if version is not None and version < 2:
                for statement in (
                    "ALTER TABLE users ADD COLUMN lifecycle VARCHAR(32) NOT NULL DEFAULT 'active' AFTER active",
                    "ALTER TABLE nodes ADD COLUMN desired_config_revision BIGINT NOT NULL DEFAULT 0 AFTER metadata_json",
                    "ALTER TABLE nodes ADD COLUMN applied_config_revision BIGINT NOT NULL DEFAULT 0 AFTER desired_config_revision",
                    "ALTER TABLE nodes ADD COLUMN config_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending' AFTER applied_config_revision",
                    "ALTER TABLE nodes ADD COLUMN config_sync_error TEXT NULL AFTER config_sync_status",
                    "ALTER TABLE nodes ADD COLUMN config_applied_at VARCHAR(40) NULL AFTER config_sync_error",
                ):
                    session.execute(text(statement))
            if version is not None and version < 3:
                # nodes.maintenance 从来没有写入方，读出来第一件事就是丢掉。
                session.execute(text("ALTER TABLE nodes DROP COLUMN maintenance"))
            if version is not None and version < 4:
                # 模型分组：users 加一列指向分组。三张新表由 create_all 建好，
                # 只有已存在的 users 需要补列和外键。
                have = {col["name"] for col in inspect(self.engine).get_columns("users")}
                if "model_group_id" not in have:
                    for statement in (
                        "ALTER TABLE users ADD COLUMN model_group_id VARCHAR(64) NULL AFTER lifecycle",
                        "ALTER TABLE users ADD KEY idx_control_users_model_group (model_group_id)",
                        "ALTER TABLE users ADD CONSTRAINT fk_control_users_model_group "
                        "FOREIGN KEY (model_group_id) REFERENCES model_groups(id) ON DELETE SET NULL",
                    ):
                        session.execute(text(statement))
            if version is not None and version < 5:
                # 模型属性从 runtime.config 的 JSON 搬进 models 表。
                have = {col["name"] for col in inspect(self.engine).get_columns("models")}
                for name, decl in (
                    ("display_name_override", "VARCHAR(128) NULL"),
                    ("context_window", "INT NULL"),
                    ("efforts", "JSON NULL"),
                    ("default_effort", "VARCHAR(16) NULL"),
                    ("is_oneshot", "TINYINT(1) NOT NULL DEFAULT 0"),
                ):
                    if name not in have:
                        session.execute(text(f"ALTER TABLE models ADD COLUMN {name} {decl}"))
                needs_override_import = True
            upsert(
                session,
                m.SchemaMeta,
                [{"component": "control-plane", "version": SCHEMA_VERSION, "updated_at": iso_utc()}],
                ("version", "updated_at"),
            )
        if needs_override_import:
            self._import_legacy_model_overrides()

    def ping(self) -> bool:
        with self._session() as session:
            return bool(session.scalar(text("SELECT 1")))

    @staticmethod
    def _public_user(row: m.User, **extra: Any) -> dict[str, Any]:
        return {
            "id": row.id,
            "username": row.username,
            "display_name": row.display_name,
            "active": bool(row.active),
            "lifecycle": str(row.lifecycle or "active"),
            "model_group_id": row.model_group_id,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            **extra,
        }

    @staticmethod
    def _public_node(row: m.Node) -> dict[str, Any]:
        return {
            "id": row.id,
            "name": row.name,
            "public_url": row.public_url,
            "status": row.status,
            "server_version": row.server_version,
            "last_heartbeat_at": row.last_heartbeat_at,
            "desired_config_revision": int(row.desired_config_revision),
            "applied_config_revision": int(row.applied_config_revision),
            "config_sync_status": row.config_sync_status,
            "config_sync_error": row.config_sync_error,
            "config_applied_at": row.config_applied_at,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            "metadata": row.metadata_json or {},
        }

    def create_node(self, *, name: str, public_url: str, credential: str | None = None, node_id: str | None = None) -> tuple[dict[str, Any], str]:
        now = iso_utc()
        node_id = node_id or new_id("node_")
        credential = credential or new_opaque_token("ncred_")
        try:
            with self._session() as session:
                session.add(
                    m.Node(
                        id=node_id, name=name, public_url=public_url, status="offline",
                        created_at=now, updated_at=now,
                    )
                )
                session.flush()
                session.add(
                    m.NodeCredential(
                        id=new_id("ncred_"), node_id=node_id,
                        credential_hash=hash_secret(credential), created_at=now,
                    )
                )
        except IntegrityError as exc:
            raise ConflictError(f"node id or name already exists: {node_id}/{name}") from exc
        node = self.get_node(node_id)
        assert node is not None
        return node, credential

    def list_nodes(self) -> list[dict[str, Any]]:
        with self._session() as session:
            rows = session.scalars(select(m.Node).order_by(m.Node.created_at, m.Node.id))
            return [self._public_node(row) for row in rows]

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.Node, node_id)
            return self._public_node(row) if row else None

    def update_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        allowed = {
            "name", "public_url", "status", "desired_config_revision",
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
        try:
            with self._session() as session:
                result = session.execute(
                    update(m.Node).where(m.Node.id == node_id).values(**values),
                    execution_options=_NO_SYNC,
                )
                # 更新成同一份值时 rowcount 也可能是 0，所以再查一次才敢说不存在。
                if result.rowcount == 0 and session.get(m.Node, node_id) is None:
                    raise NotFoundError(f"node not found: {node_id}")
        except IntegrityError as exc:
            raise ConflictError("node name already exists") from exc
        node = self.get_node(node_id)
        assert node is not None
        return node

    def rotate_node_credential(self, node_id: str) -> str:
        credential = new_opaque_token("ncred_")
        now = iso_utc()
        with self._session() as session:
            found = session.scalar(
                select(m.Node.id).where(m.Node.id == node_id).with_for_update()
            )
            if not found:
                raise NotFoundError(f"node not found: {node_id}")
            session.execute(
                update(m.NodeCredential)
                .where(m.NodeCredential.node_id == node_id, m.NodeCredential.revoked_at.is_(None))
                .values(revoked_at=now),
                execution_options=_NO_SYNC,
            )
            session.add(
                m.NodeCredential(
                    id=new_id("ncred_"), node_id=node_id,
                    credential_hash=hash_secret(credential), created_at=now,
                )
            )
        return credential

    def authenticate_node_credential(self, node_id: str, credential: str) -> bool:
        digest = hash_secret(credential)
        with self._session() as session:
            row = session.scalars(
                select(m.NodeCredential).where(
                    m.NodeCredential.node_id == node_id,
                    m.NodeCredential.credential_hash == digest,
                    m.NodeCredential.revoked_at.is_(None),
                )
            ).first()
            valid = bool(row and hmac.compare_digest(row.credential_hash, digest))
            if valid and row is not None:
                row.last_used_at = iso_utc()
            return valid

    def _node_runtime_update(self, node_id: str, *, heartbeat: bool, **changes: Any) -> dict[str, Any]:
        allowed = {
            "public_url", "server_version", "metadata", "desired_config_revision",
            "applied_config_revision", "config_sync_status", "config_sync_error",
            "config_applied_at",
        }
        values = {key: value for key, value in changes.items() if key in allowed}
        if "metadata" in values:
            values["metadata_json"] = values.pop("metadata")
        now = iso_utc()
        values.update(status="online", updated_at=now)
        if heartbeat:
            values["last_heartbeat_at"] = now
        with self._session() as session:
            result = session.execute(
                update(m.Node).where(m.Node.id == node_id).values(**values),
                execution_options=_NO_SYNC,
            )
            if result.rowcount == 0 and session.get(m.Node, node_id) is None:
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
            with self._session() as session:
                session.add(
                    m.User(
                        id=user_id, username=username, display_name=display_name or username,
                        password_hash=hash_password(password), active=bool(active),
                        lifecycle="active" if active else "suspended",
                        created_at=now, updated_at=now,
                    )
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
            values["active"] = bool(values["active"])
            if "lifecycle" not in values:
                values["lifecycle"] = "active" if values["active"] else "suspended"
        if "lifecycle" in values:
            lifecycle = str(values["lifecycle"])
            if lifecycle not in {"active", "suspended", "archived"}:
                raise ValueError(f"invalid lifecycle: {lifecycle}")
            values["active"] = lifecycle == "active"
        values["updated_at"] = iso_utc()
        try:
            with self._session() as session:
                result = session.execute(
                    update(m.User).where(m.User.id == user_id).values(**values),
                    execution_options=_NO_SYNC,
                )
                if result.rowcount == 0:
                    raise NotFoundError(f"user not found: {user_id}")
        except IntegrityError as exc:
            raise ConflictError("username already exists") from exc
        user = self.get_user(user_id)
        assert user is not None
        return user

    def get_user(self, user_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.User, user_id)
            return self._public_user(row) if row else None

    def get_user_by_username(self, username: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(select(m.User).where(m.User.username == username)).first()
            return self._public_user(row) if row else None

    def list_users(self) -> list[dict[str, Any]]:
        with self._session() as session:
            rows = session.execute(
                select(m.User, m.UserNodeAssignment.node_id, m.UserNodeAssignment.revision)
                .outerjoin(m.UserNodeAssignment, m.UserNodeAssignment.user_id == m.User.id)
                .order_by(m.User.username)
            ).all()
            return [
                self._public_user(user, home_node_id=node_id, assignment_revision=revision)
                for user, node_id, revision in rows
            ]

    def user_session_summary(self, user_id: str) -> dict[str, Any]:
        with self._session() as session:
            active_count, last_session_at = session.execute(
                select(
                    func.count(),
                    func.max(
                        func.coalesce(m.ControlSession.refreshed_at, m.ControlSession.created_at)
                    ),
                ).where(
                    m.ControlSession.user_id == user_id,
                    m.ControlSession.revoked_at.is_(None),
                    m.ControlSession.expires_at > iso_utc(),
                )
            ).one()
        return {
            "control_session_count": int(active_count or 0),
            "last_login_at": last_session_at,
            "last_control_session_at": last_session_at,
        }

    def list_user_projections(self, node_id: str) -> list[dict[str, Any]]:
        return [
            {
                "user_id": user["id"],
                "username": user["username"],
                "display_name": user["display_name"],
                "active": bool(user["active"]),
                "lifecycle": str(user.get("lifecycle") or "active"),
                "model_group_id": user.get("model_group_id") or None,
                "assignment_revision": int(user["assignment_revision"]),
            }
            for user in self.list_users()
            if user.get("home_node_id") == node_id
        ]

    def delete_user(self, user_id: str) -> bool:
        with self._session() as session:
            session.execute(
                delete(m.ControlSession).where(m.ControlSession.user_id == user_id),
                execution_options=_NO_SYNC,
            )
            session.execute(
                delete(m.UserNodeAssignment).where(m.UserNodeAssignment.user_id == user_id),
                execution_options=_NO_SYNC,
            )
            result = session.execute(
                delete(m.User).where(m.User.id == user_id), execution_options=_NO_SYNC
            )
            return result.rowcount > 0

    def authenticate_user(self, username: str, password: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(select(m.User).where(m.User.username == username)).first()
            if not row or not bool(row.active) or not verify_password_hash(row.password_hash, password):
                return None
            return self._public_user(row)

    def assign_user(self, user_id: str, node_id: str) -> dict[str, Any]:
        now = iso_utc()
        try:
            with self._session() as session:
                current = session.scalars(
                    select(m.UserNodeAssignment)
                    .where(m.UserNodeAssignment.user_id == user_id)
                    .with_for_update()
                ).first()
                if current is None:
                    session.add(
                        m.UserNodeAssignment(
                            user_id=user_id, node_id=node_id, revision=1,
                            assigned_at=now, updated_at=now,
                        )
                    )
                elif current.node_id != node_id:
                    current.node_id = node_id
                    current.revision += 1
                    current.updated_at = now
        except IntegrityError as exc:
            raise NotFoundError("user or node not found") from exc
        assignment = self.get_user_assignment(user_id)
        assert assignment is not None
        return assignment

    def get_user_assignment(self, user_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.UserNodeAssignment, user_id)
            if row is None:
                return None
            return {
                "user_id": row.user_id,
                "node_id": row.node_id,
                "revision": int(row.revision),
                "assigned_at": row.assigned_at,
                "updated_at": row.updated_at,
            }

    @staticmethod
    def _session_row(row: m.ControlSession) -> dict[str, Any]:
        return {
            "id": row.id,
            "user_id": row.user_id,
            "token_hash": row.token_hash,
            "expires_at": row.expires_at,
            "created_at": row.created_at,
            "refreshed_at": row.refreshed_at,
            "revoked_at": row.revoked_at,
        }

    def create_control_session(self, *, user_id: str, token_hash: str, expires_at: str) -> dict[str, Any]:
        row = {
            "id": new_id("csess_"), "user_id": user_id, "token_hash": token_hash,
            "expires_at": expires_at, "created_at": iso_utc(), "refreshed_at": None, "revoked_at": None,
        }
        with self._session() as session:
            session.add(
                m.ControlSession(
                    id=row["id"], user_id=user_id, token_hash=token_hash,
                    expires_at=expires_at, created_at=row["created_at"],
                )
            )
        return row

    def get_control_session(self, token_hash: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(
                select(m.ControlSession).where(m.ControlSession.token_hash == token_hash)
            ).first()
            return self._session_row(row) if row else None

    def refresh_control_session(self, *, old_token_hash: str, new_token_hash: str, expires_at: str) -> dict[str, Any]:
        now = iso_utc()
        with self._session() as session:
            row = session.scalars(
                select(m.ControlSession)
                .where(m.ControlSession.token_hash == old_token_hash)
                .with_for_update()
            ).first()
            if not row:
                raise AuthenticationError("control session is invalid")
            row.token_hash = new_token_hash
            row.expires_at = expires_at
            row.refreshed_at = now
            return self._session_row(row)

    def revoke_control_session(self, token_hash: str) -> bool:
        with self._session() as session:
            result = session.execute(
                update(m.ControlSession)
                .where(m.ControlSession.token_hash == token_hash, m.ControlSession.revoked_at.is_(None))
                .values(revoked_at=iso_utc()),
                execution_options=_NO_SYNC,
            )
            return result.rowcount > 0

    def revoke_user_control_sessions(self, user_id: str) -> int:
        with self._session() as session:
            result = session.execute(
                update(m.ControlSession)
                .where(m.ControlSession.user_id == user_id, m.ControlSession.revoked_at.is_(None))
                .values(revoked_at=iso_utc()),
                execution_options=_NO_SYNC,
            )
            return int(result.rowcount)

    def get_platform_setting(self, key: str) -> Any | None:
        with self._session() as session:
            raw = session.scalar(
                select(m.PlatformSetting.value_json).where(m.PlatformSetting.setting_key == key)
            )
        return json.loads(raw) if raw is not None else None

    def set_platform_setting(
        self,
        key: str,
        value: Any,
        *,
        updated_by: str | None = None,
    ) -> None:
        payload = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        with self._session() as session:
            upsert(
                session,
                m.PlatformSetting,
                [{
                    "setting_key": key, "value_json": payload,
                    "updated_at": iso_utc(), "updated_by": updated_by,
                }],
                ("value_json", "updated_at", "updated_by"),
            )

    # --- 模型登记表与分组 ---

    def sync_models(self, entries: list[dict[str, Any]], *, origin: str) -> int:
        """把一次探测的结果并进模型登记表。

        只 upsert，**从不删除**：网关抖一下就把模型行删掉，会连带 CASCADE 掉分组
        绑定，管理员配了一半的分组会凭空少几个模型。探不到的行留着，靠
        last_seen_at 表达「最近没见到」。
        """
        if origin not in MODEL_ORIGINS:
            raise ValueError(f"invalid model origin: {origin}")
        rows = []
        now = iso_utc()
        for entry in entries:
            mid = str((entry or {}).get("id") or "").strip()
            if not mid or len(mid) > 190:
                continue
            display = entry.get("display_name") or entry.get("name")
            rows.append({
                "id": mid,
                "display_name": str(display)[:256] if display else None,
                "origin": origin,
                "first_seen_at": now,
                "last_seen_at": now,
                "updated_at": now,
            })
        if not rows:
            return 0
        with self._session() as session:
            upsert(session, m.Model, rows, ("display_name", "last_seen_at", "updated_at"))
        return len(rows)

    def list_model_registry(self) -> list[dict[str, Any]]:
        with self._session() as session:
            return [
                _model_row(row) for row in session.scalars(select(m.Model).order_by(m.Model.id))
            ]

    #: 管理端可覆盖的模型属性列。display_name_override 与探测上报的 display_name
    #: 分开存：前者是管理员写的，后者是上游说的，清掉覆盖要能回到上游值。
    MODEL_ATTRIBUTE_COLUMNS = (
        "display_name_override",
        "context_window",
        "efforts",
        "default_effort",
        "is_oneshot",
    )

    def set_model_attributes(self, model_id: str, **fields: Any) -> dict[str, Any]:
        """写模型属性；行不存在就按手工添加的模型建一行。

        只写传进来的字段，没传的不动 —— 「设为辅助模型」这种单字段调用不该顺手把
        显示名和窗口覆盖清掉。显式传 None 仍然是「清掉这一项」。
        """
        mid = str(model_id or "").strip()
        if not mid or len(mid) > 190:
            raise ValueError("model_id is required")
        unknown = set(fields) - set(self.MODEL_ATTRIBUTE_COLUMNS)
        if unknown:
            raise ValueError("unsupported model attributes: " + ", ".join(sorted(unknown)))
        now = iso_utc()
        values = dict(fields)
        if "efforts" in values and values["efforts"] is not None:
            values["efforts"] = list(values["efforts"])
        if "is_oneshot" in values:
            values["is_oneshot"] = bool(values["is_oneshot"])
        with self._session() as session:
            upsert(
                session,
                m.Model,
                [{
                    "id": mid, "origin": "manual", "first_seen_at": now,
                    "last_seen_at": None, "updated_at": now,
                }],
                ("updated_at",),
            )
            if values:
                session.execute(
                    update(m.Model).where(m.Model.id == mid).values(**values, updated_at=now),
                    execution_options=_NO_SYNC,
                )
            if values.get("is_oneshot"):
                # 辅助模型同一时刻只有一个：标别的就把旧的摘掉。
                session.execute(
                    update(m.Model)
                    .where(m.Model.id != mid, m.Model.is_oneshot == True)  # noqa: E712
                    .values(is_oneshot=False, updated_at=now),
                    execution_options=_NO_SYNC,
                )
        return self.get_model(mid) or {}

    def get_model(self, model_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.Model, model_id)
            return _model_row(row) if row else None

    def clear_model_attributes(self, model_id: str) -> bool:
        """清掉管理端覆盖，回到探测上报的值。

        手工添加、且从来没被探测到过的模型直接删行 —— 它本来就只因为这份覆盖才
        存在，留一行空壳只会在分组勾选框里碍事。绑定它的分组行跟着 CASCADE 掉。
        """
        with self._session() as session:
            row = session.get(m.Model, model_id)
            if row is None:
                return False
            if str(row.origin) == "manual" and not row.last_seen_at:
                session.delete(row)
                return True
            for column in self.MODEL_ATTRIBUTE_COLUMNS:
                setattr(row, column, False if column == "is_oneshot" else None)
            row.updated_at = iso_utc()
            return True

    def model_override_map(self) -> dict[str, dict[str, Any]]:
        """推给节点的 model_overrides 线格式 —— 从表里算出来，表才是事实。"""
        out: dict[str, dict[str, Any]] = {}
        for row in self.list_model_registry():
            entry = _override_entry(row)
            if entry:
                out[str(row["id"])] = entry
        return out

    def _import_legacy_model_overrides(self) -> None:
        """v4→v5：把 runtime.config 里的 model_overrides 一次性搬进 models 表。

        只补空缺，不覆盖已有值，所以重复执行是安全的。
        """
        saved = self.get_platform_setting("runtime.config")
        settings = saved.get("settings") if isinstance(saved, dict) else None
        overrides = settings.get("model_overrides") if isinstance(settings, dict) else None
        if not isinstance(overrides, dict) or not overrides:
            return
        existing = {str(row["id"]): row for row in self.list_model_registry()}
        for mid, entry in overrides.items():
            mid = str(mid or "").strip()
            if not mid or len(mid) > 190 or not isinstance(entry, dict):
                continue
            if _override_entry(existing.get(mid) or {}):
                continue  # 已经搬过了
            fields: dict[str, Any] = {}
            if entry.get("display_name"):
                fields["display_name_override"] = str(entry["display_name"])[:128]
            if entry.get("context_window"):
                try:
                    fields["context_window"] = int(entry["context_window"])
                except (TypeError, ValueError):
                    pass
            if isinstance(entry.get("efforts"), list):
                fields["efforts"] = [str(e) for e in entry["efforts"]]
            if entry.get("default_effort"):
                fields["default_effort"] = str(entry["default_effort"])[:16]
            if entry.get("oneshot"):
                fields["is_oneshot"] = True
            if fields:
                self.set_model_attributes(mid, **fields)

    @staticmethod
    def _group_row(row: m.ModelGroup) -> dict[str, Any]:
        return {
            "id": row.id,
            "name": row.name,
            "description": row.description,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
        }

    @staticmethod
    def _group_model_ids(session: Session, group_id: str) -> list[str]:
        return [
            str(mid)
            for mid in session.scalars(
                select(m.ModelGroupModel.model_id)
                .where(m.ModelGroupModel.group_id == group_id)
                .order_by(m.ModelGroupModel.model_id)
            )
        ]

    def list_model_groups(self) -> list[dict[str, Any]]:
        with self._session() as session:
            groups = [
                self._group_row(row)
                for row in session.scalars(select(m.ModelGroup).order_by(m.ModelGroup.name))
            ]
            bound: dict[str, list[str]] = {}
            for group_id, model_id in session.execute(
                select(m.ModelGroupModel.group_id, m.ModelGroupModel.model_id)
                .order_by(m.ModelGroupModel.group_id, m.ModelGroupModel.model_id)
            ):
                bound.setdefault(str(group_id), []).append(str(model_id))
            counts = {
                str(group_id): int(n)
                for group_id, n in session.execute(
                    select(m.User.model_group_id, func.count())
                    .where(m.User.model_group_id.is_not(None))
                    .group_by(m.User.model_group_id)
                )
            }
        for group in groups:
            group["model_ids"] = bound.get(group["id"], [])
            group["user_count"] = counts.get(group["id"], 0)
        return groups

    def get_model_group(self, group_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.ModelGroup, group_id)
            if not row:
                return None
            group = self._group_row(row)
            group["model_ids"] = self._group_model_ids(session, group_id)
            return group

    def create_model_group(self, *, name: str, description: str | None = None) -> dict[str, Any]:
        group_id = new_id("mgrp_")
        now = iso_utc()
        try:
            with self._session() as session:
                session.add(
                    m.ModelGroup(
                        id=group_id, name=name, description=description,
                        created_at=now, updated_at=now,
                    )
                )
        except IntegrityError as exc:
            raise ConflictError(f"model group name already exists: {name}") from exc
        group = self.get_model_group(group_id)
        assert group is not None
        return group

    def update_model_group(self, group_id: str, **changes: Any) -> dict[str, Any]:
        values = {key: changes[key] for key in ("name", "description") if key in changes}
        if not values:
            group = self.get_model_group(group_id)
            if group is None:
                raise NotFoundError(f"model group not found: {group_id}")
            return group
        values["updated_at"] = iso_utc()
        try:
            with self._session() as session:
                result = session.execute(
                    update(m.ModelGroup).where(m.ModelGroup.id == group_id).values(**values),
                    execution_options=_NO_SYNC,
                )
                if result.rowcount == 0 and session.get(m.ModelGroup, group_id) is None:
                    raise NotFoundError(f"model group not found: {group_id}")
        except IntegrityError as exc:
            raise ConflictError("model group name already exists") from exc
        group = self.get_model_group(group_id)
        assert group is not None
        return group

    def delete_model_group(self, group_id: str) -> bool:
        with self._session() as session:
            # 绑定行靠 CASCADE 清掉；users.model_group_id 靠 SET NULL 落回全放行。
            result = session.execute(
                delete(m.ModelGroup).where(m.ModelGroup.id == group_id),
                execution_options=_NO_SYNC,
            )
            return result.rowcount > 0

    def set_model_group_models(self, group_id: str, model_ids: list[str]) -> dict[str, Any]:
        wanted = [mid for mid in dict.fromkeys(str(m_id).strip() for m_id in model_ids) if mid]
        now = iso_utc()
        with self._session() as session:
            if session.get(m.ModelGroup, group_id) is None:
                raise NotFoundError(f"model group not found: {group_id}")
            if wanted:
                known = set(session.scalars(select(m.Model.id).where(m.Model.id.in_(wanted))))
                missing = [mid for mid in wanted if mid not in known]
                if missing:
                    raise NotFoundError("unknown model ids: " + ", ".join(sorted(missing)))
            session.execute(
                delete(m.ModelGroupModel).where(m.ModelGroupModel.group_id == group_id),
                execution_options=_NO_SYNC,
            )
            for mid in wanted:
                session.add(m.ModelGroupModel(group_id=group_id, model_id=mid, created_at=now))
            session.execute(
                update(m.ModelGroup).where(m.ModelGroup.id == group_id).values(updated_at=now),
                execution_options=_NO_SYNC,
            )
        group = self.get_model_group(group_id)
        assert group is not None
        return group

    def set_user_model_group(self, user_id: str, group_id: str | None) -> dict[str, Any]:
        with self._session() as session:
            if group_id and session.get(m.ModelGroup, group_id) is None:
                raise NotFoundError(f"model group not found: {group_id}")
            result = session.execute(
                update(m.User)
                .where(m.User.id == user_id)
                .values(model_group_id=group_id or None, updated_at=iso_utc()),
                execution_options=_NO_SYNC,
            )
            if result.rowcount == 0 and session.get(m.User, user_id) is None:
                raise NotFoundError(f"user not found: {user_id}")
        user = self.get_user(user_id)
        assert user is not None
        return user
