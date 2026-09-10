"""控制面 10 张表的 declarative 模型。

控制面自带一份 :class:`ControlBase` / ``MetaData``：``schema_meta`` 和
``platform_settings`` 在执行节点库里是**另外两张表**，共用模型类会让两边的建表和
查询互相串味。这里**不得** import ``awb_common.store`` 或 ``awb_node.*``。

列类型一律用通用类型，测试才能在 SQLite 内存库上把同一套表建出来。唯一的例外是
``platform_settings.value_json``：运行时配置整份 JSON 塞在这一列里，MySQL 上必须是
MEDIUMTEXT。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.mysql import MEDIUMTEXT
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class ControlBase(DeclarativeBase):
    pass


#: 每张表都要带上，否则 MySQL 会按服务端默认建成别的引擎/字符集。
_TABLE_ARGS = {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4"}


class SchemaMeta(ControlBase):
    __tablename__ = "schema_meta"
    __table_args__ = {**_TABLE_ARGS}

    component: Mapped[str] = mapped_column(String(64), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class Node(ControlBase):
    __tablename__ = "nodes"
    __table_args__ = (
        UniqueConstraint("name", name="uq_control_nodes_name"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    public_url: Mapped[str] = mapped_column(String(2048), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="offline")
    server_version: Mapped[str | None] = mapped_column(String(128), nullable=True)
    last_heartbeat_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    # 属性名不能叫 metadata —— declarative 用这个名字挂 MetaData。
    metadata_json: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    desired_config_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, server_default=text("0")
    )
    applied_config_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, server_default=text("0")
    )
    config_sync_status: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default="pending"
    )
    config_sync_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    config_applied_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class Model(ControlBase):
    """模型登记表：只记「哪个 id 被探测到过」，与引擎无关。

    引擎维度的属性覆盖在 :class:`ModelOverride` 里。两张表不合并：网关模式下两个
    引擎探到的是同一份 id 清单，合表就只能给一个 id 存一份覆盖，「给 Claude 改上
    下文窗口会连带改掉 Codex」就是这么来的。
    """

    __tablename__ = "models"
    __table_args__ = {**_TABLE_ARGS}

    id: Mapped[str] = mapped_column(String(190), primary_key=True)
    display_name: Mapped[str | None] = mapped_column(String(256), nullable=True)
    origin: Mapped[str] = mapped_column(String(32), nullable=False, server_default="gateway")
    first_seen_at: Mapped[str] = mapped_column(String(40), nullable=False)
    last_seen_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class ModelOverride(ControlBase):
    """管理端对一个模型属性的覆盖，按 ``(engine, model_id)`` 一行。

    engine 是第二层主键：同一个 model id 在两个引擎下各存一份，互不覆盖。
    """

    __tablename__ = "model_overrides"
    __table_args__ = (
        Index("idx_control_model_overrides_oneshot", "engine", "is_oneshot"),
        {**_TABLE_ARGS},
    )

    engine: Mapped[str] = mapped_column(String(16), primary_key=True)
    model_id: Mapped[str] = mapped_column(String(190), primary_key=True)
    display_name_override: Mapped[str | None] = mapped_column(String(128), nullable=True)
    context_window: Mapped[int | None] = mapped_column(Integer, nullable=True)
    efforts: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    default_effort: Mapped[str | None] = mapped_column(String(16), nullable=True)
    is_oneshot: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class ModelGroup(ControlBase):
    __tablename__ = "model_groups"
    __table_args__ = (
        UniqueConstraint("name", name="uq_control_model_groups_name"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str | None] = mapped_column(String(512), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class ModelGroupModel(ControlBase):
    """分组 ↔ 模型的绑定，按 ``(group_id, engine, model_id)``。

    绑定时必须带上 engine：网关模式下两个引擎共享同一份 model id 清单，只绑裸 id
    等于「勾一个模型就对两个引擎同时放行」，管理员想只给一边根本做不到。
    """

    __tablename__ = "model_group_models"
    __table_args__ = (
        Index("idx_control_model_group_models_model", "model_id"),
        {**_TABLE_ARGS},
    )

    group_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey(
            "model_groups.id", name="fk_control_group_models_group", ondelete="CASCADE"
        ),
        primary_key=True,
    )
    engine: Mapped[str] = mapped_column(String(16), primary_key=True)
    model_id: Mapped[str] = mapped_column(
        String(190),
        ForeignKey("models.id", name="fk_control_group_models_model", ondelete="CASCADE"),
        primary_key=True,
    )
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)


class User(ControlBase):
    __tablename__ = "users"
    __table_args__ = (
        UniqueConstraint("username", name="uq_control_users_username"),
        Index("idx_control_users_model_group", "model_group_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    username: Mapped[str] = mapped_column(String(128), nullable=False)
    display_name: Mapped[str] = mapped_column(String(256), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(256), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    lifecycle: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default="active"
    )
    model_group_id: Mapped[str | None] = mapped_column(
        String(64),
        ForeignKey(
            "model_groups.id", name="fk_control_users_model_group", ondelete="SET NULL"
        ),
        nullable=True,
    )
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class UserNodeAssignment(ControlBase):
    __tablename__ = "user_node_assignments"
    __table_args__ = (
        Index("idx_control_assignments_node", "node_id"),
        {**_TABLE_ARGS},
    )

    user_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("users.id", name="fk_control_assignment_user"),
        primary_key=True,
    )
    node_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("nodes.id", name="fk_control_assignment_node"),
        nullable=False,
    )
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    assigned_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class NodeCredential(ControlBase):
    __tablename__ = "node_credentials"
    __table_args__ = (
        UniqueConstraint("credential_hash", name="uq_control_node_credential_hash"),
        Index("idx_control_node_credentials_node", "node_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    node_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("nodes.id", name="fk_control_credential_node"),
        nullable=False,
    )
    credential_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    last_used_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    revoked_at: Mapped[str | None] = mapped_column(String(40), nullable=True)


class ControlSession(ControlBase):
    __tablename__ = "control_sessions"
    __table_args__ = (
        UniqueConstraint("token_hash", name="uq_control_session_hash"),
        Index("idx_control_sessions_user", "user_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("users.id", name="fk_control_session_user"),
        nullable=False,
    )
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    expires_at: Mapped[str] = mapped_column(String(40), nullable=False)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    refreshed_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    revoked_at: Mapped[str | None] = mapped_column(String(40), nullable=True)


class PlatformSetting(ControlBase):
    __tablename__ = "platform_settings"
    __table_args__ = {**_TABLE_ARGS}

    setting_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value_json: Mapped[str] = mapped_column(
        Text().with_variant(MEDIUMTEXT(), "mysql"), nullable=False
    )
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_by: Mapped[str | None] = mapped_column(String(128), nullable=True)
