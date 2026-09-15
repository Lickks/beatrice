from __future__ import annotations

import hashlib
import hmac
import json
import logging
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
from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES
from awb_cp import models as m

log = logging.getLogger("awb.control.store")

SCHEMA_VERSION = 9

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


#: 管理端可覆盖的模型属性列（都在 model_overrides 表上）。
#: 档位不在此列 —— 它不再是人工配置项，真值来自档位探测。
MODEL_ATTRIBUTE_COLUMNS = (
    "display_name_override",
    "context_window",
    "is_oneshot",
    "is_manual",
)


def _normalize_engine(engine: Any) -> str:
    value = str(engine or "").strip().lower()
    return value if value in VALID_ENGINES else DEFAULT_ENGINE


def _group_models_references_models(engine: Engine) -> bool:
    """SQLite：model_group_models 是否还有指向 models 的外键。"""
    try:
        with engine.connect() as conn:
            sql = conn.execute(
                text("SELECT sql FROM sqlite_master WHERE type='table' AND name='model_group_models'")
            ).scalar()
    except Exception:  # noqa: BLE001
        return False
    return bool(sql) and "REFERENCES models" in str(sql)


def _mysql_fk_to_models(engine: Engine) -> str | None:
    """MySQL：model_group_models 上指向 models 的外键约束名，没有则 None。"""
    try:
        with engine.connect() as conn:
            name = conn.execute(
                text(
                    "SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE "
                    "WHERE TABLE_NAME='model_group_models' "
                    "AND REFERENCED_TABLE_NAME='models' AND REFERENCED_COLUMN_NAME='id' "
                    "LIMIT 1"
                )
            ).scalar()
    except Exception:  # noqa: BLE001
        return None
    return str(name) if name else None


def _override_row(row: m.ModelOverride) -> dict[str, Any]:
    """model_overrides 的一行 → 稳定 dict。"""
    return {
        "engine": row.engine,
        "model_id": row.model_id,
        "display_name_override": row.display_name_override,
        "context_window": int(row.context_window) if row.context_window is not None else None,
        "is_oneshot": bool(row.is_oneshot),
        "is_manual": bool(row.is_manual),
        "updated_at": row.updated_at,
    }


def _override_entry(row: dict[str, Any]) -> dict[str, Any]:
    """一行覆盖 → 推给节点的 override 条目；没有任何覆盖时返回空 dict。"""
    entry: dict[str, Any] = {}
    if row.get("display_name_override"):
        entry["display_name"] = str(row["display_name_override"])
    if row.get("context_window"):
        entry["context_window"] = int(row["context_window"])
    if row.get("is_oneshot"):
        entry["oneshot"] = True
    if row.get("is_manual"):
        entry["manual"] = True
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
        needs_engine_upgrade = False
        needs_drop_effort_columns = False
        needs_drop_model_registry = False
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
                # v4 的模型属性只存在 runtime.config 的 JSON 里。v5 之后属性行落到
                # model_overrides（见下面的 v6），所以这里只标记「要从 JSON 补一次」，
                # 不再往 models 表加早已废弃的列。
                needs_override_import = True
            if version is not None and version < 6:
                # 属性覆盖从 models 拆到 model_overrides（主键带 engine），分组绑定
                # 也补 engine 列。两件事都必须按旧数据回填，否则升级后管理端会看到
                # 「覆盖全没了」。
                needs_engine_upgrade = True
            if version is not None and version < 7:
                # 档位不再是人工覆盖项（真值来自档位探测 models.effort_probes 与
                # 各引擎目录上报）：把 model_overrides 上的 efforts / default_effort
                # 两列删掉。存量里那些人工值是错的（本次改动正是因为它们是编的），
                # 不迁移，直接丢弃；`create_all` 建的新库本来就没有这两列。
                needs_drop_effort_columns = True
            if version is not None and version < 8:
                # 目录不再有登记表：模型「存不存在」由当期上游目录回答，不再物化成
                # 一张只增不删的 models 表。分组绑定随之去掉指向 models 的外键，
                # 让「刷新后自动剪掉下架模型」可以安全执行。model_overrides 加
                # is_manual 列，保留「管理员手工添加」这个显式行为。
                needs_drop_model_registry = True
            upsert(
                session,
                m.SchemaMeta,
                [{"component": "control-plane", "version": SCHEMA_VERSION, "updated_at": iso_utc()}],
                ("version", "updated_at"),
            )
        if needs_override_import:
            self._import_legacy_model_overrides()
        if needs_engine_upgrade:
            self._upgrade_model_overrides_to_engine()
            self._upgrade_group_models_to_engine()
        if needs_drop_effort_columns:
            self._drop_override_effort_columns()
        if needs_drop_model_registry:
            self._drop_model_registry()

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

    # --- 分组与模型覆盖 ---

    #: 管理端可覆盖的模型属性列（都在 model_overrides 上）。display_name_override
    #: 与探测上报的 display_name 分开存：前者是管理员写的，后者是上游说的。
    MODEL_ATTRIBUTE_COLUMNS = MODEL_ATTRIBUTE_COLUMNS

    def list_model_overrides(self, *, engine: str = DEFAULT_ENGINE) -> list[dict[str, Any]]:
        """一个引擎下的全部覆盖行，按 model_id 排序。"""
        eng = _normalize_engine(engine)
        with self._session() as session:
            return [
                _override_row(row)
                for row in session.scalars(
                    select(m.ModelOverride)
                    .where(m.ModelOverride.engine == eng)
                    .order_by(m.ModelOverride.model_id)
                )
            ]

    def set_model_attributes(
        self, model_id: str, *, engine: str = DEFAULT_ENGINE, **fields: Any
    ) -> dict[str, Any]:
        """写模型属性；覆盖行不存在就建一行。

        只写传进来的字段，没传的不动 —— 「设为辅助模型」这种单字段调用不该顺手把
        显示名和窗口覆盖清掉。显式传 None 仍然是「清掉这一项」。

        ``engine`` 是覆盖的第二层主键：同一个 model id 在两个引擎下各存一份。目录
        没有登记表了，所以「手工添加模型」直接由 ``is_manual=True`` 表达 —— 它让该
        条目计入目录，管理端据此把它标成手工项、并列进分组勾选候选。
        """
        mid = str(model_id or "").strip()
        if not mid or len(mid) > 190:
            raise ValueError("model_id is required")
        eng = _normalize_engine(engine)
        unknown = set(fields) - set(self.MODEL_ATTRIBUTE_COLUMNS)
        if unknown:
            raise ValueError("unsupported model attributes: " + ", ".join(sorted(unknown)))
        now = iso_utc()
        values = dict(fields)
        if "is_oneshot" in values:
            values["is_oneshot"] = bool(values["is_oneshot"])
        if "is_manual" in values:
            values["is_manual"] = bool(values["is_manual"])
        with self._session() as session:
            upsert(
                session,
                m.ModelOverride,
                [{
                    "engine": eng, "model_id": mid, "updated_at": now,
                }],
                ("updated_at",),
            )
            if values:
                session.execute(
                    update(m.ModelOverride)
                    .where(m.ModelOverride.engine == eng, m.ModelOverride.model_id == mid)
                    .values(**values, updated_at=now),
                    execution_options=_NO_SYNC,
                )
            if values.get("is_oneshot"):
                # 辅助模型同一时刻只有一个：标别的就把同引擎下旧的摘掉。两个引擎
                # 各自一个，Claude 换辅助模型不该把 Codex 的顶掉。
                session.execute(
                    update(m.ModelOverride)
                    .where(
                        m.ModelOverride.engine == eng,
                        m.ModelOverride.model_id != mid,
                        m.ModelOverride.is_oneshot == True,  # noqa: E712
                    )
                    .values(is_oneshot=False, updated_at=now),
                    execution_options=_NO_SYNC,
                )
        return self.get_model_override(mid, engine=eng) or {}

    def get_model_override(
        self, model_id: str, *, engine: str = DEFAULT_ENGINE
    ) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.ModelOverride, (_normalize_engine(engine), str(model_id or "").strip()))
            return _override_row(row) if row else None

    def clear_model_attributes(self, model_id: str, *, engine: str = DEFAULT_ENGINE) -> bool:
        """清掉一个引擎下这份覆盖。

        没有登记表了，所以删掉这行就是删掉这个模型在该引擎下的全部管理配置
        （显示名 / 窗口 / 辅助模型 / 手工标记）。
        """
        mid = str(model_id or "").strip()
        eng = _normalize_engine(engine)
        with self._session() as session:
            row = session.get(m.ModelOverride, (eng, mid))
            if row is not None:
                session.delete(row)
            return row is not None

    def model_override_map(self, *, engine: str = DEFAULT_ENGINE) -> dict[str, dict[str, Any]]:
        """推给节点的 model_overrides 线格式 —— 只含这一个引擎的覆盖。

        表是事实，配置里那份只是副本。
        """
        eng = _normalize_engine(engine)
        with self._session() as session:
            rows = [
                _override_row(row)
                for row in session.scalars(
                    select(m.ModelOverride)
                    .where(m.ModelOverride.engine == eng)
                    .order_by(m.ModelOverride.model_id)
                )
            ]
        out: dict[str, dict[str, Any]] = {}
        for row in rows:
            entry = _override_entry(row)
            if entry:
                out[str(row["model_id"])] = entry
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
        for mid, entry in overrides.items():
            mid = str(mid or "").strip()
            if not mid or len(mid) > 190 or not isinstance(entry, dict):
                continue
            if _override_entry(self.get_model_override(mid) or {}):
                continue  # 已经搬过了
            fields: dict[str, Any] = {}
            if entry.get("display_name"):
                fields["display_name_override"] = str(entry["display_name"])[:128]
            if entry.get("context_window"):
                try:
                    fields["context_window"] = int(entry["context_window"])
                except (TypeError, ValueError):
                    pass
            if entry.get("oneshot"):
                fields["is_oneshot"] = True
            if fields:
                self.set_model_attributes(mid, **fields)

    def _upgrade_model_overrides_to_engine(self) -> None:
        """v5→v6：把旧的 models 表属性列搬进 model_overrides（engine=claude）。

        v8 之后 models 表已不存在，本方法只在 version < 6 的库上运行（那时列还在）。
        旧表只有一个全局字典，无从知道每行属于哪个引擎；历史数据全是 Claude 侧
        管理员手工加的，一律先归 claude，Codex 那边由管理员再配。只补空缺，重复
        执行安全。
        """
        try:
            columns = {col["name"] for col in inspect(self.engine).get_columns("models")}
        except Exception as exc:  # noqa: BLE001
            log.warning("inspect models for v6 upgrade failed: %s", exc)
            return
        legacy = [c for c in MODEL_ATTRIBUTE_COLUMNS if c in columns]
        if not legacy:
            return
        select_cols = ", ".join(f"`{c}`" for c in legacy)
        with self._session() as session:
            rows = list(session.execute(text(f"SELECT id, {select_cols} FROM models")))
        for row in rows:
            mid = str(row[0] or "").strip()
            if not mid:
                continue
            fields: dict[str, Any] = {}
            values = dict(zip(legacy, row[1:]))
            if values.get("display_name_override"):
                fields["display_name_override"] = str(values["display_name_override"])[:128]
            if values.get("context_window"):
                try:
                    fields["context_window"] = int(values["context_window"])
                except (TypeError, ValueError):
                    pass
            if values.get("is_oneshot"):
                fields["is_oneshot"] = True
            if fields and not _override_entry(self.get_model_override(mid) or {}):
                self.set_model_attributes(mid, **fields)
        # 搬完就把旧列删掉：留着会有第二个事实源，将来谁读错一次就是静默的覆盖丢失。
        with self._session() as session:
            for name in legacy:
                session.execute(text(f"ALTER TABLE models DROP COLUMN {name}"))

    def _upgrade_group_models_to_engine(self) -> None:
        """v5→v6：给已有的分组绑定补 engine=claude。

        旧绑定是裸 model id，同样无从判断引擎；历史分组是给 Claude 配的，归 claude。
        复合主键要加一列，SQLite 只支持重建表，所以这里按方言分派。
        """
        try:
            columns = {col["name"] for col in inspect(self.engine).get_columns("model_group_models")}
        except Exception as exc:  # noqa: BLE001
            log.warning("inspect model_group_models for v6 upgrade failed: %s", exc)
            return
        if "engine" in columns:
            return
        dialect = self.engine.dialect.name
        if dialect == "sqlite":
            # 源表还没有 engine 列 → 补字面量 claude。
            self._rebuild_group_models_sqlite(include_model_fk=True, source_has_engine=False)
            return
        if dialect != "mysql":
            raise ControlStoreError(f"v6 upgrade not implemented for dialect {dialect!r}")
        with self._session() as session:
            session.execute(
                text(
                    "ALTER TABLE model_group_models "
                    "ADD COLUMN engine VARCHAR(16) NOT NULL DEFAULT 'claude' AFTER group_id"
                )
            )
            session.execute(
                text(
                    "ALTER TABLE model_group_models DROP PRIMARY KEY, "
                    "ADD PRIMARY KEY (group_id, engine, model_id)"
                )
            )

    def _drop_override_effort_columns(self) -> None:
        """v6→v7：从 model_overrides 删掉人工档位列 efforts / default_effort。

        档位不再由管理员手填（真值来自档位探测 / 目录上报），这两列的存在本身就是
        本次要消除的「编造档位」。列里那些值是错的，直接丢弃，不做数据迁移。
        SQLite / MySQL 都支持 DROP COLUMN（SQLite ≥ 3.35）。
        """
        try:
            columns = {col["name"] for col in inspect(self.engine).get_columns("model_overrides")}
        except Exception as exc:  # noqa: BLE001
            log.warning("inspect model_overrides for v7 upgrade failed: %s", exc)
            return
        with self._session() as session:
            for name in ("efforts", "default_effort"):
                if name in columns:
                    session.execute(text(f"ALTER TABLE model_overrides DROP COLUMN {name}"))

    def _drop_model_registry(self) -> None:
        """v7→v8：删掉 models 登记表，分组绑定去掉指向它的外键，加 is_manual 列。

        目录不再是「我们维护的一张表」：模型在不在，由当期上游目录回答。绑定退化成
        一份纯选择，因此刷新时按模式剪掉下架模型是安全的（不再级联损毁分组）。

        三件事都要按方言分派：
        - ``model_overrides`` 补 ``is_manual`` 列（老库没有，``create_all`` 不会加列）；
        - ``model_group_models`` 去掉指向 ``models`` 的外键（SQLite 只能重建表）；
        - ``DROP TABLE models``。

        「手工添加」的模型不在这里补数据：旧 ``origin='manual'`` 行本身没有管理配置，
        不迁移（管理员重新添加即可）；语义由 ``is_manual`` 表达。
        """
        dialect = self.engine.dialect.name
        # 1) model_overrides.is_manual
        cols = {col["name"] for col in inspect(self.engine).get_columns("model_overrides")}
        if "is_manual" not in cols:
            with self._session() as session:
                session.execute(
                    text(
                        "ALTER TABLE model_overrides "
                        "ADD COLUMN is_manual BOOLEAN NOT NULL DEFAULT 0"
                    )
                )
        # 2) 去掉绑定表到 models 的外键
        if dialect == "sqlite":
            within = _group_models_references_models(self.engine)
            if within:
                self._rebuild_group_models_sqlite(include_model_fk=False)
        elif dialect == "mysql":
            fk = _mysql_fk_to_models(self.engine)
            if fk:
                with self._session() as session:
                    session.execute(
                        text(f"ALTER TABLE model_group_models DROP FOREIGN KEY `{fk}`")
                    )
        # 3) 删登记表（要放在去外键之后，否则 MySQL 会因被引用而拒绝）
        with self._session() as session:
            session.execute(text("DROP TABLE IF EXISTS models"))

    def _rebuild_group_models_sqlite(
        self, *, include_model_fk: bool = True, source_has_engine: bool = True
    ) -> None:
        """SQLite：重建 model_group_models。

        - v6 升级用它把 engine 加进主键（源表**没有** engine 列 → ``source_has_engine=
          False``，补字面量 ``claude``；``include_model_fk=True``，保持当时仍存在的
          models 外键）；
        - v8 升级用它去掉 models 外键（源表已有 engine → 原样搬；``include_model_fk=
          False``）。

        外键在 SQLite 上要临时关掉，否则重建期间删旧表会因引用而失败。数据原样保留。
        """
        model_fk = (
            ", FOREIGN KEY (model_id) REFERENCES models(id) ON DELETE CASCADE"
            if include_model_fk
            else ""
        )
        engine_expr = "engine" if source_has_engine else f"'{DEFAULT_ENGINE}'"
        with self._session() as session:
            session.execute(text("PRAGMA foreign_keys=OFF"))
            session.execute(
                text(
                    "CREATE TABLE model_group_models_new ("
                    "group_id VARCHAR(64) NOT NULL, "
                    "engine VARCHAR(16) NOT NULL DEFAULT 'claude', "
                    "model_id VARCHAR(190) NOT NULL, "
                    "created_at VARCHAR(40) NOT NULL, "
                    "PRIMARY KEY (group_id, engine, model_id), "
                    "FOREIGN KEY (group_id) REFERENCES model_groups(id) ON DELETE CASCADE"
                    + model_fk
                    + ")"
                )
            )
            session.execute(
                text(
                    "INSERT INTO model_group_models_new (group_id, engine, model_id, created_at) "
                    f"SELECT group_id, {engine_expr}, model_id, created_at FROM model_group_models"
                )
            )
            session.execute(text("DROP TABLE model_group_models"))
            session.execute(text("ALTER TABLE model_group_models_new RENAME TO model_group_models"))
            session.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS idx_control_model_group_models_model "
                    "ON model_group_models (model_id)"
                )
            )
            session.execute(text("PRAGMA foreign_keys=ON"))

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
    def _group_model_ids(session: Session, group_id: str) -> dict[str, list[str]]:
        """分组的绑定，按引擎分：``{engine: [model_id]}``。"""
        out: dict[str, list[str]] = {}
        for engine, model_id in session.execute(
            select(m.ModelGroupModel.engine, m.ModelGroupModel.model_id)
            .where(m.ModelGroupModel.group_id == group_id)
            .order_by(m.ModelGroupModel.engine, m.ModelGroupModel.model_id)
        ):
            out.setdefault(_normalize_engine(engine), []).append(str(model_id))
        return out

    def list_model_groups(self) -> list[dict[str, Any]]:
        with self._session() as session:
            groups = [
                self._group_row(row)
                for row in session.scalars(select(m.ModelGroup).order_by(m.ModelGroup.name))
            ]
            bound: dict[str, dict[str, list[str]]] = {}
            for group_id, engine, model_id in session.execute(
                select(
                    m.ModelGroupModel.group_id,
                    m.ModelGroupModel.engine,
                    m.ModelGroupModel.model_id,
                ).order_by(
                    m.ModelGroupModel.group_id,
                    m.ModelGroupModel.engine,
                    m.ModelGroupModel.model_id,
                )
            ):
                bound.setdefault(str(group_id), {}).setdefault(
                    _normalize_engine(engine), []
                ).append(str(model_id))
            counts = {
                str(group_id): int(n)
                for group_id, n in session.execute(
                    select(m.User.model_group_id, func.count())
                    .where(m.User.model_group_id.is_not(None))
                    .group_by(m.User.model_group_id)
                )
            }
        for group in groups:
            group["model_ids"] = bound.get(group["id"], {})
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

    def set_model_group_models(
        self, group_id: str, models: dict[str, list[str]]
    ) -> dict[str, Any]:
        """整体替换一个分组的绑定。

        ``models`` 按引擎分：``{engine: [model_id]}``。传进来的引擎键必须是合法
        引擎，未知键直接报错而不是静默丢掉——否则管理端拼错一个引擎名，看到的是
        「保存成功但分组是空的」。

        ``model_id`` 不再要求「已登记」：绑定是一份纯选择，模型此刻在不在由当期
        上游目录决定。管理端只从当期目录里勾选，所以正常路径下勾不到不存在的 id；
        这里不校验存在性，是为了让「模型临时下架期间保留的旧选择」也能原样存回。
        """
        if not isinstance(models, dict):
            raise ValueError("models must be an object of {engine: [model_id]}")
        normalized: dict[str, list[str]] = {}
        for engine, model_ids in models.items():
            eng = _normalize_engine(engine)
            if eng != str(engine or "").strip().lower():
                raise ValueError(f"unknown engine: {engine}")
            ids = [mid for mid in dict.fromkeys(str(x).strip() for x in (model_ids or [])) if mid]
            if ids:
                normalized[eng] = ids
        now = iso_utc()
        with self._session() as session:
            if session.get(m.ModelGroup, group_id) is None:
                raise NotFoundError(f"model group not found: {group_id}")
            session.execute(
                delete(m.ModelGroupModel).where(m.ModelGroupModel.group_id == group_id),
                execution_options=_NO_SYNC,
            )
            for eng, ids in normalized.items():
                for mid in ids:
                    session.add(
                        m.ModelGroupModel(
                            group_id=group_id, engine=eng, model_id=mid, created_at=now
                        )
                    )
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

    # ---- operator migrations -------------------------------------------

    @staticmethod
    def _public_migration(row: m.OperatorMigration) -> dict[str, Any]:
        return {
            "id": row.id,
            "user_id": row.user_id,
            "source_node_id": row.source_node_id,
            "target_node_id": row.target_node_id,
            "state": str(row.state or "running"),
            "phase": str(row.phase or "preflight"),
            "flipped": bool(row.flipped),
            "error": row.error_text,
            "payload_bytes": int(row.payload_bytes) if row.payload_bytes is not None else None,
            "sha256": row.sha256,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            "finished_at": row.finished_at,
        }

    def create_migration(
        self, user_id: str, source_node_id: str, target_node_id: str
    ) -> dict[str, Any]:
        migration_id = new_id("mig_")
        now = iso_utc()
        with self._session() as session:
            session.add(
                m.OperatorMigration(
                    id=migration_id,
                    user_id=user_id,
                    source_node_id=source_node_id,
                    target_node_id=target_node_id,
                    state="running",
                    phase="preflight",
                    flipped=False,
                    created_at=now,
                    updated_at=now,
                )
            )
        migration = self.get_migration(migration_id)
        assert migration is not None
        return migration

    def get_migration(self, migration_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.OperatorMigration, migration_id)
            return self._public_migration(row) if row else None

    def update_migration(self, migration_id: str, **changes: Any) -> dict[str, Any] | None:
        allowed = {"state", "phase", "flipped", "error_text", "payload_bytes", "sha256", "finished_at"}
        values = {key: value for key, value in changes.items() if key in allowed}
        values["updated_at"] = iso_utc()
        with self._session() as session:
            result = session.execute(
                update(m.OperatorMigration)
                .where(m.OperatorMigration.id == migration_id)
                .values(**values),
                execution_options=_NO_SYNC,
            )
            if result.rowcount == 0 and session.get(m.OperatorMigration, migration_id) is None:
                return None
        return self.get_migration(migration_id)

    def active_migration_for_user(self, user_id: str) -> dict[str, Any] | None:
        """该用户是否还有一个跑着的迁移（挡重复提交）。"""
        with self._session() as session:
            row = session.scalars(
                select(m.OperatorMigration)
                .where(
                    m.OperatorMigration.user_id == user_id,
                    m.OperatorMigration.state == "running",
                )
                .order_by(m.OperatorMigration.created_at.desc())
            ).first()
            return self._public_migration(row) if row else None

    def latest_migration_for_user(self, user_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(
                select(m.OperatorMigration)
                .where(m.OperatorMigration.user_id == user_id)
                .order_by(m.OperatorMigration.created_at.desc())
            ).first()
            return self._public_migration(row) if row else None
