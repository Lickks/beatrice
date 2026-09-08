"""执行节点的元数据库：表模型 + Store。

节点库和控制面库是两套东西——``schema_meta`` / ``platform_settings`` 在两边是名字
相同、结构不同的表，所以节点有自己的 :class:`NodeBase`，不和控制面共用模型类。
"""

from __future__ import annotations

import json
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Iterator
from zoneinfo import ZoneInfo

from sqlalchemy import (
    BigInteger,
    Boolean,
    Double,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    delete,
    distinct,
    func,
    inspect,
    select,
    text,
    update,
)
from sqlalchemy.dialects.mysql import MEDIUMTEXT
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import DeclarativeBase, Mapped, Session as SASession, mapped_column
from sqlalchemy.schema import AddConstraint, CreateIndex, CreateTable

from awb_common.db import MysqlConfig, ensure_database, make_engine, make_sessionmaker, upsert
from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES

# Product timezone for admin/ops display (China).
_TZ = ZoneInfo("Asia/Shanghai")

# Execution Node 表结构版本，写进 schema_meta，供 DBA 判断某个库到第几版。
SCHEMA_VERSION = 4

#: 唯一「算在用户自己账上」的记账来源。用户可见口径——桌面用量页、5 小时额度——
#: 只认它，其余一律当平台内部辅助调用：不显示、不扣额度。
#:
#: 方向是白名单，不是「等于 oneshot 就排除」：以后再加语义索引、记忆审阅这类内部
#: 调用，不用回来改这里就自动落在内部一侧。判定看的是**谁发起的调用**，不是哪个
#: 模型答的，所以辅助模型换成任何一档都不影响口径。
USER_TURN_SOURCE = "cc-mgr"

#: 服务端自己写的辅助调用来源（``model_oneshot``）。客户端不得自称——来源决定要不要
#: 扣额度，rpc.usage_report 因此忽略客户端传的来源。
INTERNAL_ONESHOT_SOURCE = "oneshot"


def usage_note(
    source: str,
    desktop_session_id: str | None = None,
    session_resume: str | None = None,
    engine: str = "claude",
) -> str:
    """``turns.note`` 的正文：来源标签 + 会话标识。不落对话正文。

    这里的格式和 :data:`USER_TURN_NOTE_LIKE` 是同一条不变量的两半，必须一起改。

    会话标识的标签跟引擎走：Claude 那侧是 CLI ``--resume`` 的 uuid，codex 那侧是
    app-server 的 threadId，两者不是一回事，管理端读到 ``claude_session=<threadId>``
    会照着去查一条不存在的 Claude 会话。
    """
    note = f"[usage_report source={source}]"
    if desktop_session_id:
        note += f" desktop_session={desktop_session_id}"
    if session_resume:
        note += f" {'codex' if engine == 'codex' else 'claude'}_session={session_resume}"
    return note


#: 匹配用户对话行的 note。``]`` 收尾，免得来源名以 ``cc-mgr`` 开头的其他来源被误算
#: 进来；MySQL LIKE 只有 ``%`` 和 ``_`` 是通配符，这段模式里都没有。
USER_TURN_NOTE_LIKE = f"%source={USER_TURN_SOURCE}]%"

#: 拼进 :func:`sqlalchemy.text` 的 WHERE 片段（含前导 AND）。模式来自模块常量，
#: 不含外部输入。``%`` 按字面写一遍就好：SQLAlchemy 编译 ``text()`` 时会按方言自己
#: 处理 DBAPI 的百分号转义。
_USER_TURNS_ONLY = " AND note LIKE '" + USER_TURN_NOTE_LIKE + "'"


def _now() -> str:
    """Local wall clock in Asia/Shanghai with explicit offset (+08:00)."""
    return datetime.now(_TZ).isoformat(timespec="seconds")


def _today() -> str:
    return datetime.now(_TZ).date().isoformat()


def _days_ago_iso(days: int) -> str:
    return (datetime.now(_TZ) - timedelta(days=max(0, days))).isoformat(timespec="seconds")


def _as_int(v: Any) -> int:
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0


def _token_total(row: dict[str, Any] | None = None, **fields: Any) -> int:
    """Processed tokens: input + output + cache read + cache write.

    Anthropic buckets are mutually exclusive; summing them is the product
    usage total (not a billing equivalent).
    """
    src = dict(row or {})
    src.update(fields)
    return (
        _as_int(src.get("input_tokens"))
        + _as_int(src.get("output_tokens"))
        + _as_int(src.get("cache_read_tokens"))
        + _as_int(src.get("cache_creation_tokens"))
    )


def new_id(prefix: str = "") -> str:
    body = uuid.uuid4().hex[:16]
    return f"{prefix}{body}" if prefix else body


@dataclass
class Operator:
    id: str
    name: str
    display_name: str
    personal_root: str
    created_at: str
    active: bool = True
    unix_user: str | None = None
    unix_uid: int | None = None
    unix_gid: int | None = None
    home_dir: str | None = None
    credential_mode: str = "inherit"  # inherit | operator_file | operator_env
    lifecycle: str = "active"  # provisioning | active | suspended | isolation_degraded | archived
    created_unix: bool = False
    # 个人工作区配额覆盖（字节）：None=跟随全局, 0=不限, >0=自定义。
    workspace_quota_bytes: int | None = None
    # 每档 5 小时的 token 上限覆盖：None=跟随全局, 0=不限, >0=自定义。
    token_quota_5h: int | None = None
    # 模型分组 id（CP 投影下来）：None=没挂组=目录全放行。
    model_group_id: str | None = None


# 更新操作符：表示「未提供该字段」，区别于显式 None（清空为跟随全局）。
UNCHANGED: Any = object()


@dataclass
class Workspace:
    id: str
    operator_id: str
    name: str
    path: str
    created_at: str


@dataclass
class AuthContext:
    kind: str  # "admin" | "operator"
    operator: Operator | None = None


# --- 表模型 ---

_MYSQL_TABLE_ARGS = {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4"}


class NodeBase(DeclarativeBase):
    """执行节点库的 MetaData。控制面有自己的一份，两边不共用模型类。"""


class SchemaMetaRow(NodeBase):
    __tablename__ = "schema_meta"
    __table_args__ = _MYSQL_TABLE_ARGS

    component: Mapped[str] = mapped_column(String(64), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    updated_at: Mapped[str] = mapped_column(String(32), nullable=False)


class OperatorRow(NodeBase):
    __tablename__ = "operators"
    __table_args__ = (UniqueConstraint("name", name="uq_operators_name"), _MYSQL_TABLE_ARGS)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    display_name: Mapped[str] = mapped_column(String(256), nullable=False)
    personal_root: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    unix_user: Mapped[str | None] = mapped_column(String(128), nullable=True)
    unix_uid: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    unix_gid: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    home_dir: Mapped[str | None] = mapped_column(Text, nullable=True)
    credential_mode: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default="inherit"
    )
    lifecycle: Mapped[str] = mapped_column(String(32), nullable=False, server_default="active")
    created_unix: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    workspace_quota_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    token_quota_5h: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # 建表里有、:class:`Operator` 里没有：只给运维看「这行什么时候被改过」。
    updated_at: Mapped[str | None] = mapped_column(String(32), nullable=True)
    model_group_id: Mapped[str | None] = mapped_column(String(64), nullable=True)


class WorkspaceRow(NodeBase):
    __tablename__ = "workspaces"
    __table_args__ = (
        UniqueConstraint("operator_id", "name", name="uq_ws_op_name"),
        _MYSQL_TABLE_ARGS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    operator_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("operators.id", name="fk_ws_op"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    path: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class SessionRow(NodeBase):
    __tablename__ = "sessions"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    operator_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("operators.id", name="fk_sess_op"), nullable=False
    )
    workspace_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("workspaces.id", name="fk_sess_ws"), nullable=False
    )
    title: Mapped[str] = mapped_column(String(512), nullable=False, server_default="")
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="claude")
    resume_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="idle")
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(32), nullable=False)


class TurnRow(NodeBase):
    __tablename__ = "turns"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    session_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("sessions.id", name="fk_turn_sess"), nullable=False
    )
    operator_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("operators.id", name="fk_turn_op"), nullable=False
    )
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)
    finished_at: Mapped[str | None] = mapped_column(String(32), nullable=True)
    input_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    output_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    cache_read_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    cache_creation_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # DOUBLE 不能写成 Float——MySQL 上 Float 渲染成 FLOAT，单精度存不下分币级的成本。
    total_cost_usd: Mapped[float | None] = mapped_column(Double, nullable=True)
    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    # 一轮里每个模型一行，同轮共用这个值；NULL 的老行按行本身算一轮。
    turn_group: Mapped[str | None] = mapped_column(String(64), nullable=True)
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="claude")


class ComplianceHitRow(NodeBase):
    __tablename__ = "compliance_hits"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    operator_id: Mapped[str] = mapped_column(String(64), nullable=False)
    session_id: Mapped[str] = mapped_column(String(64), nullable=False)
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="")
    category: Mapped[str] = mapped_column(String(64), nullable=False)
    explanation: Mapped[str | None] = mapped_column(Text, nullable=True)
    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class PlatformSettingRow(NodeBase):
    __tablename__ = "platform_settings"
    __table_args__ = _MYSQL_TABLE_ARGS

    setting_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value_json: Mapped[str] = mapped_column(
        Text().with_variant(MEDIUMTEXT, "mysql"), nullable=False
    )
    updated_at: Mapped[str] = mapped_column(String(32), nullable=False)
    updated_by: Mapped[str | None] = mapped_column(String(128), nullable=True)


#: 索引按这个顺序建，别改顺序。MySQL 把索引顺序写进表定义，DDL 比对逐字节；而
#: ``create_all`` 迭代的 ``Table.indexes`` 是 set，同一份模型两次运行给出的
#: ``CREATE INDEX`` 顺序都可能不一样。
NODE_INDEXES = (
    Index("idx_ws_op", WorkspaceRow.operator_id),
    Index("idx_sess_op", SessionRow.operator_id),
    Index("idx_sess_ws", SessionRow.workspace_id),
    Index("idx_turn_sess", TurnRow.session_id),
    Index("idx_turn_op", TurnRow.operator_id),
    Index("idx_turn_op_created", TurnRow.operator_id, TurnRow.created_at),
    Index("idx_ch_op_created", ComplianceHitRow.operator_id, ComplianceHitRow.created_at),
)

# 建表不走 create_all，所以漏进这个元组的索引根本不会被建出来，而且不会报错——
# 只会在某天有人抱怨查询变慢时才被发现。开进程时就当场炸掉。
assert {i.name for t in NodeBase.metadata.tables.values() for i in t.indexes} == {
    i.name for i in NODE_INDEXES
}, "NODE_INDEXES 和模型上声明的索引对不上"


def _row_dict(row: Any) -> dict[str, Any]:
    """ORM 行 → 普通 dict。模型实例不出方法边界，返回值一律是 dict/dataclass。"""
    return {c.name: getattr(row, c.name) for c in row.__table__.columns}


class Store:
    """MySQL-backed metadata store. File trees live under operators_root."""

    def __init__(self, mysql: MysqlConfig, operators_root: Path) -> None:
        self.mysql = mysql
        self.operators_root = Path(operators_root)
        self.operators_root.mkdir(parents=True, exist_ok=True)
        if self.mysql.create_database:
            self._ensure_database()
        self.engine = make_engine(self.mysql)
        self._sessionmaker = make_sessionmaker(self.engine)
        self._init_schema()

    def _ensure_database(self) -> None:
        """Create database if missing (connect without default schema)."""
        ensure_database(self.mysql, retries=30)

    @contextmanager
    def _session(self) -> Iterator[SASession]:
        """每次调用现建一个 Session，绝不挂到实例上。

        Store 是进程内单例，同步路由跑在线程池里，一个 Session 被多个线程共用会
        静默串数据。
        """
        with self._sessionmaker() as s:
            try:
                yield s
                s.commit()
            except Exception:
                s.rollback()
                raise

    def _columns(self, table: str) -> set[str]:
        return {c["name"] for c in inspect(self.engine).get_columns(table)}

    def _indexes(self, table: str) -> set[str]:
        return {str(i.get("name") or "") for i in inspect(self.engine).get_indexes(table)}

    def _init_schema(self) -> None:
        self._drop_legacy_auth_tables()
        self._create_tables()
        self._drop_approvals_table()
        self._migrate_turns_usage_columns()
        self._migrate_turns_text_columns()
        self._migrate_operator_isolation_columns()
        self._migrate_workspace_quota_column()
        self._migrate_compliance_engine_column()
        self._drop_operator_control_plane_columns()
        self._stamp_schema_version()

    def _create_tables(self) -> None:
        """建表。索引在建表之后、外键之前发，顺序按 :data:`NODE_INDEXES`。

        外键必须挂在索引之后：InnoDB 在 ADD CONSTRAINT 时找不到可用索引，会自己补一个
        以约束名命名的冗余索引，表定义就和现有库对不上了。
        """
        existing = set(inspect(self.engine).get_table_names())
        with self.engine.begin() as conn:
            for table in NodeBase.metadata.sorted_tables:
                if table.name in existing:
                    continue
                conn.execute(CreateTable(table, include_foreign_key_constraints=[]))
                for index in NODE_INDEXES:
                    if index.table is table:
                        conn.execute(CreateIndex(index))
                for fkc in sorted(table.foreign_key_constraints, key=lambda c: c.name or ""):
                    conn.execute(AddConstraint(fkc))

    def _stamp_schema_version(self) -> None:
        with self._session() as s:
            upsert(
                s,
                SchemaMetaRow,
                [
                    {
                        "component": "execution-node",
                        "version": SCHEMA_VERSION,
                        "updated_at": _now(),
                    }
                ],
                ("version", "updated_at"),
            )

    def ping(self) -> bool:
        with self._session() as s:
            row = s.execute(text("SELECT 1")).scalar()
        return bool(row)

    def _drop_approvals_table(self) -> None:
        with self._session() as s:
            s.execute(text("DROP TABLE IF EXISTS approvals"))

    def _migrate_turns_text_columns(self) -> None:
        """turns 只记用量，不落对话正文。

        老库里 input_text 存的是 `[usage_report source=…]` 备注、output_text 恒为
        空串、error 恒 NULL，改名并删掉后两列。
        """
        existing = self._columns("turns")
        with self._session() as s:
            if "input_text" in existing and "note" not in existing:
                s.execute(text("ALTER TABLE turns CHANGE COLUMN input_text note TEXT NULL"))
            elif "input_text" in existing:
                s.execute(text("ALTER TABLE turns DROP COLUMN input_text"))
            for column in ("output_text", "error"):
                if column in existing:
                    s.execute(text(f"ALTER TABLE turns DROP COLUMN {column}"))

    def _migrate_workspace_quota_column(self) -> None:
        """Add per-operator quota override columns on DBs created before quotas."""
        existing = self._columns("operators")
        with self._session() as s:
            for column in ("workspace_quota_bytes", "token_quota_5h"):
                if column not in existing:
                    s.execute(text(f"ALTER TABLE operators ADD COLUMN {column} BIGINT NULL"))

    def _migrate_compliance_engine_column(self) -> None:
        """给 compliance_hits 补 engine 列。

        两个引擎的拒答语义完全不同：Claude 那侧 ``category`` 是 Anthropic 官方
        安全分类器的原始值（cyber / bio / …），codex 那侧是 app-server 回的
        结构化错误标识，而且协议里根本不带模型名。混在一张表里而不标引擎的话，
        管理端既解释不了空白的模型列，也说不清一条命中该按谁的口径追。

        老行没有引擎信息，留空串（不是 ``claude``）——1.1.0 起这张表就同时收
        两种来源，把历史行一律记成 claude 是编数据。
        """
        if "engine" in self._columns("compliance_hits"):
            return
        with self._session() as s:
            s.execute(
                text(
                    "ALTER TABLE compliance_hits "
                    "ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT '' AFTER session_id"
                )
            )

    def _drop_operator_control_plane_columns(self) -> None:
        """Remove account and mode fields that belong to the Control Plane."""
        existing = self._columns("operators")
        with self._session() as s:
            for column in ("password_hash", "isolation_mode"):
                if column in existing:
                    s.execute(text(f"ALTER TABLE operators DROP COLUMN {column}"))

    def _drop_legacy_auth_tables(self) -> None:
        """Physically remove legacy connection-pack secrets before schema migration."""
        with self._session() as s:
            s.execute(text("SET FOREIGN_KEY_CHECKS=0"))
            try:
                s.execute(text("DROP TABLE IF EXISTS claims"))
                s.execute(text("DROP TABLE IF EXISTS tokens"))
            finally:
                s.execute(text("SET FOREIGN_KEY_CHECKS=1"))

    def _migrate_turns_usage_columns(self) -> None:
        """Add usage columns on existing DBs created before usage tracking."""
        cols = {
            "input_tokens": "BIGINT NULL",
            "output_tokens": "BIGINT NULL",
            "cache_read_tokens": "BIGINT NULL",
            "cache_creation_tokens": "BIGINT NULL",
            "total_cost_usd": "DOUBLE NULL",
            "model": "VARCHAR(128) NULL",
            # 一轮里每个模型一行，同轮共用这个值；NULL 的老行按行本身算一轮。
            "turn_group": "VARCHAR(64) NULL",
            # 这一轮烧在哪个引擎上。没有这列的话管理端拆不出 token 归属，只能 join
            # sessions 或去解析 note 文本。老行没有引擎信息，按 claude 记。
            "engine": "VARCHAR(64) NOT NULL DEFAULT 'claude'",
        }
        existing = self._columns("turns")
        with self._session() as s:
            for name, decl in cols.items():
                if name not in existing:
                    s.execute(text(f"ALTER TABLE turns ADD COLUMN {name} {decl}"))
        # index for per-operator day aggregates (ignore if exists)
        if "idx_turn_op_created" not in self._indexes("turns"):
            try:
                with self._session() as s:
                    s.execute(
                        text("CREATE INDEX idx_turn_op_created ON turns (operator_id, created_at)")
                    )
            except Exception:
                pass

    def _migrate_operator_isolation_columns(self) -> None:
        """Add isolation/lifecycle columns on DBs created before OS isolation."""
        cols = {
            "unix_user": "VARCHAR(128) NULL",
            "unix_uid": "BIGINT NULL",
            "unix_gid": "BIGINT NULL",
            "home_dir": "TEXT NULL",
            "credential_mode": "VARCHAR(32) NOT NULL DEFAULT 'inherit'",
            "lifecycle": "VARCHAR(32) NOT NULL DEFAULT 'active'",
            "created_unix": "TINYINT(1) NOT NULL DEFAULT 0",
            "updated_at": "VARCHAR(32) NULL",
            "model_group_id": "VARCHAR(64) NULL",
        }
        existing = self._columns("operators")
        with self._session() as s:
            for name, decl in cols.items():
                if name not in existing:
                    s.execute(text(f"ALTER TABLE operators ADD COLUMN {name} {decl}"))
        self._migrate_operator_unix_uid_unique()

    def _migrate_operator_unix_uid_unique(self) -> None:
        """Unique unix_uid among rows that still have a binding.

        MySQL unique indexes allow multiple NULLs, so isolation-off / archived
        rows that cleared the binding do not collide. Duplicate non-NULL values
        (legacy collisions) skip the index until repaired.
        """
        if "uq_operators_unix_uid" in self._indexes("operators"):
            return
        with self._session() as s:
            dupes = s.execute(
                select(OperatorRow.unix_uid)
                .where(OperatorRow.unix_uid.is_not(None))
                .group_by(OperatorRow.unix_uid)
                .having(func.count() > 1)
            ).first()
        if dupes:
            return
        try:
            with self._session() as s:
                s.execute(
                    text("CREATE UNIQUE INDEX uq_operators_unix_uid ON operators (unix_uid)")
                )
        except Exception:
            pass

    def ensure_unix_uid_unique_index(self) -> None:
        """Retry unique-index creation after collisions have been repaired."""
        self._migrate_operator_unix_uid_unique()

    def drop_unix_uid_unique_index(self) -> None:
        """Test helper: allow inserting a legacy colliding unix_uid."""
        try:
            with self._session() as s:
                s.execute(text("DROP INDEX uq_operators_unix_uid ON operators"))
        except Exception:
            pass

    def used_unix_uids(self, *, exclude_operator_id: str | None = None) -> set[int]:
        """UIDs already bound in the operators table (any lifecycle, non-NULL)."""
        stmt = select(OperatorRow.unix_uid).where(OperatorRow.unix_uid.is_not(None))
        if exclude_operator_id:
            stmt = stmt.where(OperatorRow.id != exclude_operator_id)
        with self._session() as s:
            uids = s.scalars(stmt).all()
        return {int(uid) for uid in uids if uid is not None}

    def find_operators_by_unix_uid(self, uid: int) -> list[Operator]:
        with self._session() as s:
            rows = s.scalars(
                select(OperatorRow)
                .where(OperatorRow.unix_uid == int(uid))
                .order_by(OperatorRow.created_at, OperatorRow.name)
            ).all()
            return [self._row_operator(row) for row in rows]

    # --- operators ---

    def create_operator(
        self,
        name: str,
        display_name: str | None = None,
        *,
        personal_root: str | Path | None = None,
        unix_user: str | None = None,
        unix_uid: int | None = None,
        unix_gid: int | None = None,
        home_dir: str | None = None,
        credential_mode: str = "inherit",
        lifecycle: str = "active",
        created_unix: bool = False,
        workspace_quota_bytes: int | None = None,
    ) -> Operator:
        name = name.strip()
        if not name or "/" in name or "\\" in name or ".." in name:
            raise ValueError("invalid operator name")
        if credential_mode not in ("inherit", "operator_file", "operator_env"):
            raise ValueError("invalid credential_mode")
        op_id = new_id("op_")
        operators_root = self.operators_root.resolve()
        root = Path(personal_root).resolve() if personal_root is not None else (operators_root / name).resolve()
        if root.parent != operators_root:
            raise ValueError("personal_root must be a direct child of operators_root")
        root.mkdir(parents=True, exist_ok=True)
        (root / "workspaces").mkdir(exist_ok=True)
        dn = name
        created = _now()
        with self._session() as s:
            s.add(
                OperatorRow(
                    id=op_id,
                    name=name,
                    display_name=dn,
                    personal_root=str(root),
                    created_at=created,
                    active=True,
                    unix_user=unix_user,
                    unix_uid=unix_uid,
                    unix_gid=unix_gid,
                    home_dir=home_dir,
                    credential_mode=credential_mode,
                    lifecycle=lifecycle,
                    created_unix=bool(created_unix),
                    workspace_quota_bytes=workspace_quota_bytes,
                )
            )
            try:
                s.flush()
            except IntegrityError as e:
                raise ValueError(f"operator already exists: {name}") from e
        return Operator(
            op_id,
            name,
            dn,
            str(root),
            created,
            True,
            unix_user,
            unix_uid,
            unix_gid,
            home_dir,
            credential_mode,
            lifecycle,
            created_unix,
            workspace_quota_bytes,
        )

    def get_operator_by_name(self, name: str) -> Operator | None:
        with self._session() as s:
            row = s.scalars(select(OperatorRow).where(OperatorRow.name == name)).first()
            return self._row_operator(row) if row else None

    def get_operator(self, op_id: str) -> Operator | None:
        with self._session() as s:
            row = s.get(OperatorRow, op_id)
            return self._row_operator(row) if row else None

    def list_operators(self) -> list[Operator]:
        with self._session() as s:
            rows = s.scalars(select(OperatorRow).order_by(OperatorRow.name)).all()
            return [self._row_operator(r) for r in rows]

    def update_operator(
        self,
        name_or_id: str,
        *,
        display_name: str | None = None,
        workspace_quota_bytes: int | None | object = UNCHANGED,
        token_quota_5h: int | None | object = UNCHANGED,
    ) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        fields: dict[str, Any] = {}
        if display_name is not None:
            fields["display_name"] = display_name
        if workspace_quota_bytes is not UNCHANGED:
            fields["workspace_quota_bytes"] = (
                None if workspace_quota_bytes is None else int(workspace_quota_bytes)
            )
        if token_quota_5h is not UNCHANGED:
            fields["token_quota_5h"] = None if token_quota_5h is None else int(token_quota_5h)
        if not fields:
            return op
        fields["updated_at"] = _now()
        with self._session() as s:
            s.execute(update(OperatorRow).where(OperatorRow.id == op.id).values(**fields))
        return self.get_operator(op.id)

    def set_operator_model_group(self, name_or_id: str, group_id: str | None) -> Operator | None:
        """记下 CP 投影下来的模型分组。分组定义本身在运行时配置里，这里只存归属。"""
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(model_group_id=group_id or None, updated_at=_now())
            )
        return self.get_operator(op.id)

    def set_operator_active(self, name_or_id: str, active: bool) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(
                update(OperatorRow).where(OperatorRow.id == op.id).values(active=bool(active))
            )
        return self.get_operator(op.id)

    def set_operator_lifecycle(self, name_or_id: str, lifecycle: str) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        lifecycle = lifecycle.strip().lower()
        allowed = {
            "provisioning",
            "active",
            "suspended",
            "isolation_degraded",
            "archived",
        }
        if lifecycle not in allowed:
            raise ValueError(f"invalid lifecycle: {lifecycle}")
        with self._session() as s:
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(lifecycle=lifecycle, updated_at=_now())
            )
            # suspended/archived operators cannot authenticate
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(active=lifecycle == "active")
            )
        return self.get_operator(op.id)

    def delete_operator(self, name_or_id: str) -> Operator | None:
        """物理删除一个 operator 的业务数据行。

        调用方负责先停 runtime、再删 Linux 用户与 personal_root 目录。
        返回删除前的 Operator 行；不存在返回 None。
        """
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(delete(TurnRow).where(TurnRow.operator_id == op.id))
            s.execute(delete(SessionRow).where(SessionRow.operator_id == op.id))
            s.execute(delete(WorkspaceRow).where(WorkspaceRow.operator_id == op.id))
            s.execute(delete(OperatorRow).where(OperatorRow.id == op.id))
        return op

    def set_operator_os_binding(
        self,
        name_or_id: str,
        *,
        unix_user: str | None,
        unix_uid: int | None,
        unix_gid: int | None,
        home_dir: str | None,
        created_unix: bool,
    ) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(
                    unix_user=unix_user,
                    unix_uid=unix_uid,
                    unix_gid=unix_gid,
                    home_dir=home_dir,
                    created_unix=bool(created_unix),
                    updated_at=_now(),
                )
            )
        return self.get_operator(op.id)

    @staticmethod
    def _row_operator(row: OperatorRow) -> Operator:
        try:
            quota = (
                int(row.workspace_quota_bytes) if row.workspace_quota_bytes is not None else None
            )
        except (TypeError, ValueError):
            quota = None
        try:
            token_quota = int(row.token_quota_5h) if row.token_quota_5h is not None else None
        except (TypeError, ValueError):
            token_quota = None
        return Operator(
            id=row.id,
            name=row.name,
            display_name=row.display_name,
            personal_root=row.personal_root,
            created_at=row.created_at,
            active=bool(row.active),
            unix_user=row.unix_user,
            unix_uid=row.unix_uid,
            unix_gid=row.unix_gid,
            home_dir=row.home_dir,
            credential_mode=str(row.credential_mode or "inherit"),
            lifecycle=str(row.lifecycle or "active"),
            created_unix=bool(row.created_unix),
            workspace_quota_bytes=quota,
            token_quota_5h=token_quota,
            model_group_id=row.model_group_id or None,
        )

    def ensure_personal_root(self, op: Operator) -> Path:
        root = Path(op.personal_root)
        root.mkdir(parents=True, exist_ok=True)
        (root / "workspaces").mkdir(exist_ok=True)
        return root

    # --- workspaces ---

    def create_workspace(self, operator: Operator, name: str) -> Workspace:
        name = name.strip()
        if not name or "/" in name or "\\" in name or ".." in name or name in (".",):
            raise ValueError("invalid workspace name")
        root = self.ensure_personal_root(operator)
        ws_path = (root / "workspaces" / name).resolve()
        try:
            ws_path.relative_to(root)
        except ValueError as e:
            raise ValueError("workspace path escapes personal root") from e
        ws_path.mkdir(parents=True, exist_ok=True)
        # Isolation: Claude runs as operator uid. Workspace created by root server
        # must be chowned so the agent can write README etc. under cwd (not $HOME/docs).
        try:
            from awb_common.ownership import chown_path_to_operator

            chown_path_to_operator(
                ws_path,
                uid=operator.unix_uid,
                gid=operator.unix_gid,
                mode=0o755,
            )
            chown_path_to_operator(
                root / "workspaces",
                uid=operator.unix_uid,
                gid=operator.unix_gid,
                mode=0o700,
            )
        except Exception:
            pass
        ws_id = new_id("ws_")
        created = _now()
        with self._session() as s:
            s.add(
                WorkspaceRow(
                    id=ws_id,
                    operator_id=operator.id,
                    name=name,
                    path=str(ws_path),
                    created_at=created,
                )
            )
            try:
                s.flush()
            except IntegrityError as e:
                raise ValueError(f"workspace already exists: {name}") from e
        return Workspace(ws_id, operator.id, name, str(ws_path), created)

    @staticmethod
    def _row_workspace(row: WorkspaceRow) -> Workspace:
        return Workspace(row.id, row.operator_id, row.name, row.path, row.created_at)

    def list_workspaces(self, operator: Operator) -> list[Workspace]:
        with self._session() as s:
            rows = s.scalars(
                select(WorkspaceRow)
                .where(WorkspaceRow.operator_id == operator.id)
                .order_by(WorkspaceRow.name)
            ).all()
            return [self._row_workspace(r) for r in rows]

    def list_workspaces_all(self, operator_name: str | None = None) -> list[dict[str, Any]]:
        stmt = (
            select(WorkspaceRow, OperatorRow.name.label("operator"))
            .join(OperatorRow, OperatorRow.id == WorkspaceRow.operator_id)
            .order_by(OperatorRow.name, WorkspaceRow.name)
        )
        if operator_name:
            stmt = stmt.where(OperatorRow.name == operator_name)
        with self._session() as s:
            return [
                {**_row_dict(ws), "operator": operator}
                for ws, operator in s.execute(stmt).all()
            ]

    def get_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        with self._session() as s:
            row = s.scalars(
                select(WorkspaceRow).where(
                    WorkspaceRow.operator_id == operator.id,
                    (WorkspaceRow.name == name_or_id) | (WorkspaceRow.id == name_or_id),
                )
            ).first()
            return self._row_workspace(row) if row else None

    def delete_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        """删除一个工作区：先清挂在上面的 session，再删账本行和磁盘目录。

        仅给蒸馏临时工作区这类可丢弃目录用。调用方负责限制可删范围。
        """
        w = self.get_workspace(operator, name_or_id)
        if not w:
            return None
        if w.operator_id != operator.id:
            raise ValueError("workspace not owned by operator")
        with self._session() as s:
            sess_ids = s.scalars(
                select(SessionRow.id).where(SessionRow.workspace_id == w.id)
            ).all()
            if sess_ids:
                s.execute(delete(TurnRow).where(TurnRow.session_id.in_(sess_ids)))
                s.execute(delete(SessionRow).where(SessionRow.id.in_(sess_ids)))
            s.execute(
                delete(WorkspaceRow).where(
                    WorkspaceRow.id == w.id, WorkspaceRow.operator_id == operator.id
                )
            )
        ws_path = Path(w.path)
        personal = Path(operator.personal_root).resolve()
        try:
            resolved = ws_path.resolve()
            resolved.relative_to(personal)
            if resolved.is_dir() and resolved.name == w.name:
                import shutil

                shutil.rmtree(resolved, ignore_errors=True)
        except (OSError, ValueError):
            pass
        return w

    def clear_operator_sessions(self, operator: Operator) -> dict[str, int]:
        """Delete one operator's turns and sessions, preserving workspaces."""
        with self._session() as s:
            session_ids = s.scalars(
                select(SessionRow.id).where(SessionRow.operator_id == operator.id)
            ).all()
            if not session_ids:
                return {"turns": 0, "sessions": 0}
            turns = s.execute(delete(TurnRow).where(TurnRow.session_id.in_(session_ids))).rowcount
            sessions = s.execute(
                delete(SessionRow).where(SessionRow.id.in_(session_ids))
            ).rowcount
        return {"turns": turns, "sessions": sessions}

    def clear_operator_workspaces(self, operator: Operator) -> dict[str, int]:
        """Delete one operator's sessions and workspace records/directories."""
        session_counts = self.clear_operator_sessions(operator)
        workspaces = self.list_workspaces(operator)
        removed = 0
        for workspace in workspaces:
            if self.delete_workspace(operator, workspace.id):
                removed += 1
        return {**session_counts, "workspaces": removed}

    def get_workspace_by_id(self, workspace_id: str) -> Workspace | None:
        with self._session() as s:
            row = s.get(WorkspaceRow, workspace_id)
            return self._row_workspace(row) if row else None

    # --- sessions / turns ---

    def find_session_by_desktop_id(
        self, operator: Operator, desktop_session_id: str
    ) -> dict[str, Any] | None:
        """桌面会话 id → 它绑定的会话行。

        桌面侧 attach 时把自己的 session id 写进 `title`（建行时截到 48 字符），
        这是两边唯一的关联键。记账挑桶和引擎派生都要认同一条行，所以解析只留这
        一份实现。
        """
        wanted = desktop_session_id[:48]
        for s in self.list_sessions(operator):
            title = str(s.get("title") or "")
            if title == wanted or title == desktop_session_id:
                return s
        return None

    def create_session(
        self,
        operator: Operator,
        workspace: Workspace,
        title: str = "",
        engine: str = DEFAULT_ENGINE,
    ) -> dict[str, Any]:
        if workspace.operator_id != operator.id:
            raise ValueError("workspace not owned by operator")
        # engine 不做枚举校验的话，"cODEX" 这种写法会原样落库，之后每一处按
        # `engine == "codex"` 分流的判断都静默走进 claude 分支——不报错，只是全程
        # 用错引擎。取值来自客户端，必须在写库前挡住。
        if engine not in VALID_ENGINES:
            raise ValueError(f"unknown engine: {engine!r}; expected one of {VALID_ENGINES}")
        sid = new_id("sess_")
        now = _now()
        with self._session() as s:
            s.add(
                SessionRow(
                    id=sid,
                    operator_id=operator.id,
                    workspace_id=workspace.id,
                    title=title or "",
                    engine=engine,
                    resume_id=None,
                    status="idle",
                    created_at=now,
                    updated_at=now,
                )
            )
        return self.get_session(operator, sid)  # type: ignore[return-value]

    #: ``s.*`` 之外补的两列，管理端和桌面都直接读这两个键名。
    _SESSION_WS_COLS = (
        WorkspaceRow.name.label("workspace_name"),
        WorkspaceRow.path.label("workspace_path"),
    )

    def list_sessions(self, operator: Operator) -> list[dict[str, Any]]:
        stmt = (
            select(SessionRow, *self._SESSION_WS_COLS)
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .where(SessionRow.operator_id == operator.id)
            .order_by(SessionRow.updated_at.desc())
        )
        with self._session() as s:
            return [
                {**_row_dict(sess), "workspace_name": ws_name, "workspace_path": ws_path}
                for sess, ws_name, ws_path in s.execute(stmt).all()
            ]

    def list_sessions_all(
        self,
        operator_name: str | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        stmt = (
            select(SessionRow, *self._SESSION_WS_COLS, OperatorRow.name.label("operator"))
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .join(OperatorRow, OperatorRow.id == SessionRow.operator_id)
            .order_by(SessionRow.updated_at.desc())
        )
        if operator_name:
            stmt = stmt.where(OperatorRow.name == operator_name)
        if limit is not None:
            stmt = stmt.limit(limit).offset(offset)
        with self._session() as s:
            return [
                {
                    **_row_dict(sess),
                    "workspace_name": ws_name,
                    "workspace_path": ws_path,
                    "operator": op_name,
                }
                for sess, ws_name, ws_path, op_name in s.execute(stmt).all()
            ]

    def count_sessions_all(self, operator_name: str | None = None) -> int:
        stmt = (
            select(func.count())
            .select_from(SessionRow)
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .join(OperatorRow, OperatorRow.id == SessionRow.operator_id)
        )
        if operator_name:
            stmt = stmt.where(OperatorRow.name == operator_name)
        with self._session() as s:
            return int(s.scalar(stmt) or 0)

    def get_session(self, operator: Operator, session_id: str) -> dict[str, Any] | None:
        stmt = (
            select(SessionRow, *self._SESSION_WS_COLS)
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .where(SessionRow.operator_id == operator.id, SessionRow.id == session_id)
        )
        with self._session() as s:
            row = s.execute(stmt).first()
            if not row:
                return None
            sess, ws_name, ws_path = row
            return {**_row_dict(sess), "workspace_name": ws_name, "workspace_path": ws_path}

    def update_session(
        self,
        session_id: str,
        *,
        resume_id: str | None = None,
        clear_resume_id: bool = False,
        status: str | None = None,
        title: str | None = None,
        operator_id: str | None = None,
    ) -> None:
        """Update a session row. Pass ``operator_id`` to scope the update to one
        operator (defense-in-depth: a bare session_id must never mutate another
        tenant's session even if a caller forgets an ownership check).

        ``resume_id`` sets the column (only when not None); ``clear_resume_id``
        explicitly sets it to NULL — used by desktop ``/clear`` so the next
        message starts a fresh Claude session instead of resuming a stale uuid."""
        fields: dict[str, Any] = {"updated_at": _now()}
        if clear_resume_id:
            fields["resume_id"] = None
        elif resume_id is not None:
            fields["resume_id"] = resume_id
        if status is not None:
            fields["status"] = status
        if title is not None:
            fields["title"] = title
        stmt = update(SessionRow).where(SessionRow.id == session_id).values(**fields)
        if operator_id is not None:
            stmt = stmt.where(SessionRow.operator_id == operator_id)
        with self._session() as s:
            s.execute(stmt)

    def record_usage(
        self,
        operator: Operator,
        *,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_creation_tokens: int = 0,
        total_cost_usd: float | None = None,
        model: str | None = None,
        session_id: str | None = None,
        source: str = USER_TURN_SOURCE,
        desktop_session_id: str | None = None,
        resume_id: str | None = None,
        turn_group: str | None = None,
        engine: str = DEFAULT_ENGINE,
    ) -> dict[str, Any]:
        """Record one product turn's model usage for an operator (cc-mgr path).

        Creates a lightweight turns row so admin aggregation keeps working without
        coupling product chat to RPC turn execution.

        When a real Claude ``resume_id`` (SDK session uuid) is provided, persist it on
        the bound AWB session so admin can show the true Claude session.
        """
        from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id

        normalize_resume = (
            normalize_codex_resume_id if engine == "codex" else normalize_claude_resume_id
        )

        # Prefer binding to an existing AWB session when provided; else create a
        # synthetic workspace/session bucket for usage-only accounting.
        ws_list = self.list_workspaces(operator)
        if not ws_list:
            ws = self.create_workspace(operator, "default")
        else:
            ws = ws_list[0]

        sess_id = (session_id or "").strip() or None
        if sess_id:
            sess = self.get_session(operator, sess_id)
            if not sess:
                sess_id = None

        # Prefer the durable desktop→AWB session (title = desktop id) over the
        # synthetic usage: bucket when desktop_session_id is known.
        if not sess_id and desktop_session_id:
            bound = self.find_session_by_desktop_id(operator, desktop_session_id)
            if bound:
                sess_id = bound["id"]

        if not sess_id:
            title = f"usage:{desktop_session_id[:48]}" if desktop_session_id else "usage"
            # 按标题复用记账会话。辅助调用不带会话号，不复用就每次上报新建一条空会话，
            # 把 sessions 表和管理端会话列表撑满。
            for s in self.list_sessions(operator):
                if str(s.get("title") or "") == title:
                    sess_id = s["id"]
                    break
            if not sess_id:
                sess = self.create_session(operator, ws, title=title, engine=engine)
                sess_id = sess["id"]

        session_resume = normalize_resume(resume_id)
        if session_resume and sess_id:
            # 让 admin / compact 与该会话真实的 transcript 对齐。
            prev = None
            bound = self.get_session(operator, sess_id)
            if bound:
                prev = normalize_resume(bound.get("resume_id"))
            if prev != session_resume:
                self.update_session(sess_id, resume_id=session_resume)

        tid = new_id("turn_")
        now = _now()
        note = usage_note(source, desktop_session_id, session_resume, engine)
        with self._session() as s:
            s.add(
                TurnRow(
                    id=tid,
                    session_id=sess_id,
                    operator_id=operator.id,
                    status="done",
                    note=note,
                    created_at=now,
                    finished_at=now,
                    input_tokens=int(input_tokens or 0),
                    output_tokens=int(output_tokens or 0),
                    cache_read_tokens=int(cache_read_tokens or 0),
                    cache_creation_tokens=int(cache_creation_tokens or 0),
                    total_cost_usd=float(total_cost_usd) if total_cost_usd is not None else None,
                    model=(model or None),
                    turn_group=(turn_group or None),
                    engine=engine,
                )
            )
        return {
            "turn_id": tid,
            "session_id": sess_id,
            "operator": operator.name,
            "input_tokens": int(input_tokens or 0),
            "output_tokens": int(output_tokens or 0),
            "total_cost_usd": float(total_cost_usd) if total_cost_usd is not None else None,
            "model": model,
            "resume_id": session_resume,
            "engine": engine,
            "created_at": now,
        }

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        """某账号从 ``since_iso`` 起处理的 token 总数（输入+输出+缓存读+缓存写）。

        额度判定走这条：走 (operator_id, created_at) 索引，一次聚合。只算用户自己的
        对话——平台内部的辅助调用（起标题、任务摘要之类）不该啃用户额度。
        """
        with self._session() as s:
            total = s.execute(
                text(
                    "SELECT "
                    "COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + "
                    "COALESCE(cache_read_tokens,0) + COALESCE(cache_creation_tokens,0)),0) "
                    "AS total FROM turns WHERE operator_id = :operator_id "
                    "AND created_at >= :since" + _USER_TURNS_ONLY
                ),
                {"operator_id": operator_id, "since": since_iso},
            ).scalar()
        return _as_int(total)

    def token_usage_since_all(self, since_iso: str) -> dict[str, int]:
        """全账号从 ``since_iso`` 起的 token 总数，口径同 ``token_usage_since``。

        管理端额度总表用：一次 GROUP BY 顶掉逐账号查询。没有用量的账号不在返回里。
        """
        with self._session() as s:
            rows = (
                s.execute(
                    text(
                        "SELECT operator_id, "
                        "COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + "
                        "COALESCE(cache_read_tokens,0) + COALESCE(cache_creation_tokens,0)),0) "
                        "AS total FROM turns WHERE created_at >= :since"
                        + _USER_TURNS_ONLY
                        + " GROUP BY operator_id"
                    ),
                    {"since": since_iso},
                )
                .mappings()
                .all()
            )
        return {str(row["operator_id"]): _as_int(row["total"]) for row in rows}

    def operator_usage(
        self,
        operator_name: str,
        *,
        days: int = 30,
        recent_limit: int = 20,
        slim: bool = False,
    ) -> dict[str, Any] | None:
        """Per-operator model token usage: totals + daily series + recent turns.

        ``slim`` 是桌面用量页的口径：它只渲染日/小时两组序列，totals、models、
        recent_turns 一个都不读，按天×模型也只看最近 30 天。带上它就跳过那三条
        扫满 ``days`` 的聚合，按天×模型也收窄——管理端仍走默认的全量口径。

        ``slim`` 同时把平台内部的辅助调用整个排除：用户在用量页只该看见自己的对话，
        不该在饼图里撞见一个自己从没选过的辅助模型。管理端的全量口径照旧带上它们，
        排查成本要靠那份数。
        """
        op = self.get_operator_by_name(operator_name)
        if not op:
            return None
        days = max(1, min(int(days), 280))
        recent_limit = max(1, min(int(recent_limit), 100))
        since = _days_ago_iso(days)
        by_model_since = _days_ago_iso(min(days, 30)) if slim else since
        user_only = _USER_TURNS_ONLY if slim else ""
        # 「当天」档要 24 根小时柱：created_at 是 ISO 串，把 T 归一成空格好和零填充对齐
        today_iso = datetime.now(_TZ).date().isoformat()
        tomorrow_iso = (datetime.now(_TZ).date() + timedelta(days=1)).isoformat()
        hour_bucket = "REPLACE(LEFT(created_at, 13), 'T', ' ')"
        with self._session() as s:
            totals: dict[str, Any] = {}
            if not slim:
                row = (
                    s.execute(
                        text(
                            "SELECT "
                            "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                            "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                            "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                            "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                            "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                            "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                            "COUNT(DISTINCT session_id) AS sessions, "
                            "COUNT(DISTINCT CASE WHEN input_tokens IS NOT NULL "
                            "OR output_tokens IS NOT NULL "
                            "OR total_cost_usd IS NOT NULL THEN COALESCE(turn_group, id) END) "
                            "AS turns_with_usage "
                            "FROM turns WHERE operator_id = :op AND created_at >= :since"
                        ),
                        {"op": op.id, "since": since},
                    )
                    .mappings()
                    .first()
                )
                totals = dict(row or {})
            daily_rows = [
                dict(r)
                for r in s.execute(
                    text(
                        "SELECT LEFT(created_at, 10) AS day, "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                        "COUNT(DISTINCT session_id) AS sessions "
                        "FROM turns WHERE operator_id = :op AND created_at >= :since"
                        + user_only
                        + " GROUP BY LEFT(created_at, 10) ORDER BY day"
                    ),
                    {"op": op.id, "since": since},
                )
                .mappings()
                .all()
            ]
            daily_model_rows = [
                dict(r)
                for r in s.execute(
                    text(
                        "SELECT LEFT(created_at, 10) AS day, "
                        "COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                        "FROM turns WHERE operator_id = :op AND created_at >= :since"
                        + user_only
                        + " GROUP BY LEFT(created_at, 10), COALESCE(NULLIF(model, ''), 'unknown') "
                        "ORDER BY day, model"
                    ),
                    {"op": op.id, "since": by_model_since},
                )
                .mappings()
                .all()
            ]
            hourly_rows = [
                dict(r)
                for r in s.execute(
                    text(
                        f"SELECT {hour_bucket} AS day, "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                        "COUNT(DISTINCT session_id) AS sessions "
                        "FROM turns WHERE operator_id = :op "
                        "AND created_at >= :since AND created_at < :until"
                        + user_only
                        + f" GROUP BY {hour_bucket} ORDER BY day"
                    ),
                    {"op": op.id, "since": today_iso, "until": tomorrow_iso},
                )
                .mappings()
                .all()
            ]
            hourly_model_rows = [
                dict(r)
                for r in s.execute(
                    text(
                        f"SELECT {hour_bucket} AS day, "
                        "COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                        "FROM turns WHERE operator_id = :op "
                        "AND created_at >= :since AND created_at < :until"
                        + user_only
                        + f" GROUP BY {hour_bucket}, COALESCE(NULLIF(model, ''), 'unknown') "
                        "ORDER BY day, model"
                    ),
                    {"op": op.id, "since": today_iso, "until": tomorrow_iso},
                )
                .mappings()
                .all()
            ]
            model_rows: list[dict[str, Any]] = []
            recent: list[dict[str, Any]] = []
            if not slim:
                model_rows = [
                    dict(r)
                    for r in s.execute(
                        text(
                            "SELECT engine, COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                            "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                            "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                            "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                            "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                            "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                            "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                            "FROM turns WHERE operator_id = :op AND created_at >= :since "
                            "GROUP BY engine, COALESCE(NULLIF(model, ''), 'unknown') "
                            "ORDER BY (COALESCE(SUM(input_tokens),0) "
                            "+ COALESCE(SUM(output_tokens),0) "
                            "+ COALESCE(SUM(cache_read_tokens),0) "
                            "+ COALESCE(SUM(cache_creation_tokens),0)) DESC"
                        ),
                        {"op": op.id, "since": since},
                    )
                    .mappings()
                    .all()
                ]
                recent = [
                    dict(r)
                    for r in s.execute(
                        text(
                            "SELECT id, session_id, status, created_at, finished_at, "
                            "input_tokens, output_tokens, cache_read_tokens, "
                            "cache_creation_tokens, total_cost_usd, model "
                            "FROM turns WHERE operator_id = :op "
                            "ORDER BY created_at DESC LIMIT :limit"
                        ),
                        {"op": op.id, "limit": recent_limit},
                    )
                    .mappings()
                    .all()
                ]

        # fill missing days with zeros for stable charts (Asia/Shanghai calendar days)
        day_map = {r["day"]: r for r in daily_rows if r.get("day")}
        series: list[dict[str, Any]] = []
        today = datetime.now(_TZ).date()
        for i in range(days - 1, -1, -1):
            d = (today - timedelta(days=i)).isoformat()
            row = day_map.get(d) or {}
            series.append(
                {
                    "day": d,
                    "input_tokens": _as_int(row.get("input_tokens")),
                    "output_tokens": _as_int(row.get("output_tokens")),
                    "cache_read_tokens": _as_int(row.get("cache_read_tokens")),
                    "cache_creation_tokens": _as_int(row.get("cache_creation_tokens")),
                    "total_tokens": _token_total(row),
                    "total_cost_usd": float(row.get("total_cost_usd") or 0),
                    "turns": _as_int(row.get("turns")),
                    "sessions": _as_int(row.get("sessions")),
                }
            )

        hour_map = {r["day"]: r for r in hourly_rows if r.get("day")}
        hourly: list[dict[str, Any]] = []
        for h in range(24):
            key = f"{today_iso} {h:02d}"
            row = hour_map.get(key) or {}
            hourly.append(
                {
                    "day": key,
                    "input_tokens": _as_int(row.get("input_tokens")),
                    "output_tokens": _as_int(row.get("output_tokens")),
                    "cache_read_tokens": _as_int(row.get("cache_read_tokens")),
                    "cache_creation_tokens": _as_int(row.get("cache_creation_tokens")),
                    "total_tokens": _token_total(row),
                    "total_cost_usd": float(row.get("total_cost_usd") or 0),
                    "turns": _as_int(row.get("turns")),
                    "sessions": _as_int(row.get("sessions")),
                }
            )

        tin = _as_int(totals.get("input_tokens"))
        tout = _as_int(totals.get("output_tokens"))
        tread = _as_int(totals.get("cache_read_tokens"))
        tcreate = _as_int(totals.get("cache_creation_tokens"))
        models = [
            {
                "engine": str(r["engine"]),
                "model": str(r.get("model") or "unknown"),
                "input_tokens": _as_int(r.get("input_tokens")),
                "output_tokens": _as_int(r.get("output_tokens")),
                "cache_read_tokens": _as_int(r.get("cache_read_tokens")),
                "cache_creation_tokens": _as_int(r.get("cache_creation_tokens")),
                "total_tokens": _token_total(r),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": _as_int(r.get("turns")),
            }
            for r in model_rows
        ]
        daily_by_model = [
            {
                "day": str(r.get("day") or ""),
                "model": str(r.get("model") or "unknown"),
                "input_tokens": _as_int(r.get("input_tokens")),
                "output_tokens": _as_int(r.get("output_tokens")),
                "cache_read_tokens": _as_int(r.get("cache_read_tokens")),
                "cache_creation_tokens": _as_int(r.get("cache_creation_tokens")),
                "total_tokens": _token_total(r),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": _as_int(r.get("turns")),
            }
            for r in daily_model_rows
            if r.get("day")
        ]
        hourly_by_model = [
            {
                "day": str(r.get("day") or ""),
                "model": str(r.get("model") or "unknown"),
                "input_tokens": _as_int(r.get("input_tokens")),
                "output_tokens": _as_int(r.get("output_tokens")),
                "cache_read_tokens": _as_int(r.get("cache_read_tokens")),
                "cache_creation_tokens": _as_int(r.get("cache_creation_tokens")),
                "total_tokens": _token_total(r),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": _as_int(r.get("turns")),
            }
            for r in hourly_model_rows
            if r.get("day")
        ]
        payload: dict[str, Any] = {
            "operator": op.name,
            "days": days,
            "since": since,
            "daily": series,
            "daily_by_model": daily_by_model,
            "hourly": hourly,
            "hourly_by_model": hourly_by_model,
        }
        if slim:
            return payload
        payload.update(
            {
                "totals": {
                    "input_tokens": tin,
                    "output_tokens": tout,
                    "total_tokens": _token_total(
                        input_tokens=tin,
                        output_tokens=tout,
                        cache_read_tokens=tread,
                        cache_creation_tokens=tcreate,
                    ),
                    "cache_read_tokens": tread,
                    "cache_creation_tokens": tcreate,
                    "total_cost_usd": float(totals.get("total_cost_usd") or 0),
                    "turns": _as_int(totals.get("turns")),
                    "turns_with_usage": _as_int(totals.get("turns_with_usage")),
                    "sessions": _as_int(totals.get("sessions")),
                },
                "models": models,
                "recent_turns": recent,
            }
        )
        return payload

    def usage_overview(
        self,
        *,
        days: int = 30,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Global token usage across all operators: totals + daily + models + per-operator.

        Filter by calendar-day window. Pass ``start_date``/``end_date`` as
        ``YYYY-MM-DD`` (both inclusive); without them, fall back to the last
        ``days`` days. Daily series is zero-filled for the whole window.
        """
        today = datetime.now(_TZ).date()

        def _parse_day(v: str | None, *, default: date) -> date:
            if v:
                try:
                    return date.fromisoformat(str(v).strip())
                except ValueError:
                    raise ValueError(f"invalid date {v!r}, expected YYYY-MM-DD")
            return default

        start: date
        end: date
        if start_date or end_date:
            start = _parse_day(start_date, default=date(2020, 1, 1))
            end = _parse_day(end_date, default=today)
            if start > end:
                raise ValueError("start_date must not be after end_date")
            days = max(1, (end - start).days + 1)
        else:
            days = max(1, min(int(days), 280))
            end = today
            start = end - timedelta(days=days - 1)

        since = start.isoformat()
        until = (end + timedelta(days=1)).isoformat()
        # 单日区间按小时聚合（24 根柱），多日区间按天聚合
        hourly = start == end
        # created_at 存的是 ISO 串（"2026-08-28T10:23:45"），小时桶要把 T 归一成空格，
        # 否则和下面零填充的 "YYYY-MM-DD HH" 对不上，单日趋势会整排是 0。
        bucket = (
            "REPLACE(LEFT(t.created_at, 13), 'T', ' ')" if hourly else "LEFT(t.created_at, 10)"
        )
        window = {"since": since, "until": until}
        with self._session() as s:
            totals = dict(
                s.execute(
                    text(
                        "SELECT "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                        "COUNT(DISTINCT session_id) AS sessions, "
                        "COUNT(DISTINCT operator_id) AS operators, "
                        "COUNT(DISTINCT CASE WHEN input_tokens IS NOT NULL "
                        "OR output_tokens IS NOT NULL "
                        "OR total_cost_usd IS NOT NULL THEN COALESCE(turn_group, id) END) "
                        "AS turns_with_usage "
                        "FROM turns WHERE created_at >= :since AND created_at < :until"
                    ),
                    window,
                )
                .mappings()
                .first()
                or {}
            )
            daily_rows = [
                dict(r)
                for r in s.execute(
                    text(
                        f"SELECT {bucket} AS day, "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                        "COUNT(DISTINCT session_id) AS sessions "
                        "FROM turns t WHERE t.created_at >= :since AND t.created_at < :until "
                        f"GROUP BY {bucket} ORDER BY day"
                    ),
                    window,
                )
                .mappings()
                .all()
            ]
            model_rows = [
                dict(r)
                for r in s.execute(
                    text(
                        "SELECT t.engine AS engine, "
                        "COALESCE(NULLIF(t.model, ''), 'unknown') AS model, "
                        "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                        "FROM turns t WHERE t.created_at >= :since AND t.created_at < :until "
                        "GROUP BY t.engine, COALESCE(NULLIF(t.model, ''), 'unknown') "
                        "ORDER BY (COALESCE(SUM(t.input_tokens),0) "
                        "+ COALESCE(SUM(t.output_tokens),0) "
                        "+ COALESCE(SUM(t.cache_read_tokens),0) "
                        "+ COALESCE(SUM(t.cache_creation_tokens),0)) DESC"
                    ),
                    window,
                )
                .mappings()
                .all()
            ]
            op_day_rows = [
                dict(r)
                for r in s.execute(
                    text(
                        "SELECT COALESCE(o.name, CONCAT('op#', t.operator_id)) AS operator, "
                        "t.operator_id, "
                        f"{bucket} AS day, "
                        "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(t.turn_group, t.id)) AS turns "
                        "FROM turns t LEFT JOIN operators o ON o.id = t.operator_id "
                        "WHERE t.created_at >= :since AND t.created_at < :until "
                        f"GROUP BY t.operator_id, {bucket} "
                        "ORDER BY operator, day"
                    ),
                    window,
                )
                .mappings()
                .all()
            ]

        def _bucket_tokens(row: dict[str, Any] | None = None) -> dict[str, int]:
            src = row or {}
            return {
                "input_tokens": _as_int(src.get("input_tokens")),
                "output_tokens": _as_int(src.get("output_tokens")),
                "cache_read_tokens": _as_int(src.get("cache_read_tokens")),
                "cache_creation_tokens": _as_int(src.get("cache_creation_tokens")),
                "total_tokens": _token_total(src),
            }

        # global daily series with zero-filled buckets (hours for single-day range)
        day_map = {r["day"]: r for r in daily_rows if r.get("day")}
        daily: list[dict[str, Any]] = []
        if hourly:
            for h in range(24):
                d = f"{end.isoformat()} {h:02d}"
                row = day_map.get(d) or {}
                daily.append(
                    {
                        "day": d,
                        **_bucket_tokens(row),
                        "total_cost_usd": float(row.get("total_cost_usd") or 0),
                        "turns": _as_int(row.get("turns")),
                        "sessions": _as_int(row.get("sessions")),
                    }
                )
        else:
            for i in range(days - 1, -1, -1):
                d = (end - timedelta(days=i)).isoformat()
                row = day_map.get(d) or {}
                daily.append(
                    {
                        "day": d,
                        **_bucket_tokens(row),
                        "total_cost_usd": float(row.get("total_cost_usd") or 0),
                        "turns": _as_int(row.get("turns")),
                        "sessions": _as_int(row.get("sessions")),
                    }
                )

        # per-operator: aggregate over days + per-day series for mini trends
        op_map: dict[str, dict[str, Any]] = {}
        for r in op_day_rows:
            name = str(r.get("operator") or "unknown")
            if name not in op_map:
                op_map[name] = {
                    "operator": name,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_tokens": 0,
                    "cache_creation_tokens": 0,
                    "total_tokens": 0,
                    "total_cost_usd": 0.0,
                    "turns": 0,
                    "daily": [],
                }
            entry = op_map[name]
            buckets = _bucket_tokens(r)
            entry["input_tokens"] += buckets["input_tokens"]
            entry["output_tokens"] += buckets["output_tokens"]
            entry["cache_read_tokens"] += buckets["cache_read_tokens"]
            entry["cache_creation_tokens"] += buckets["cache_creation_tokens"]
            entry["total_tokens"] += buckets["total_tokens"]
            entry["total_cost_usd"] += float(r.get("total_cost_usd") or 0)
            entry["turns"] += _as_int(r.get("turns"))
            entry["daily"].append(
                {
                    "day": str(r.get("day") or ""),
                    "total_tokens": buckets["total_tokens"],
                    "total_cost_usd": float(r.get("total_cost_usd") or 0),
                }
            )
        per_operator = sorted(
            op_map.values(), key=lambda e: e["total_tokens"], reverse=True
        )

        # 按 (engine, model) 出：管理端要能说清「这笔钱烧在哪个引擎上」。模型 id
        # 不跨引擎，所以多这一维不会把同一个模型拆成两条。
        models = [
            {
                "engine": str(r["engine"]),
                "model": str(r.get("model") or "unknown"),
                **_bucket_tokens(r),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": _as_int(r.get("turns")),
            }
            for r in model_rows
        ]

        tin = _as_int(totals.get("input_tokens"))
        tout = _as_int(totals.get("output_tokens"))
        tread = _as_int(totals.get("cache_read_tokens"))
        tcreate = _as_int(totals.get("cache_creation_tokens"))
        return {
            "days": days,
            "since": since,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "granularity": "hour" if hourly else "day",
            "totals": {
                "input_tokens": tin,
                "output_tokens": tout,
                "total_tokens": _token_total(
                    input_tokens=tin,
                    output_tokens=tout,
                    cache_read_tokens=tread,
                    cache_creation_tokens=tcreate,
                ),
                "cache_read_tokens": tread,
                "cache_creation_tokens": tcreate,
                "total_cost_usd": float(totals.get("total_cost_usd") or 0),
                "turns": _as_int(totals.get("turns")),
                "turns_with_usage": _as_int(totals.get("turns_with_usage")),
                "sessions": _as_int(totals.get("sessions")),
                "operators": _as_int(totals.get("operators")),
            },
            "daily": daily,
            "models": models,
            "per_operator": per_operator,
        }

    # --- 合规命中（引擎侧安全策略拒答）---

    def record_compliance_hit(
        self,
        *,
        operator_id: str,
        session_id: str,
        engine: str,
        category: str,
        explanation: str | None = None,
        model: str | None = None,
    ) -> str:
        """记一条拒答。``engine`` 必填且必须是已知引擎。

        ``category`` 的取值空间跟引擎走，两边不通用，所以没有引擎就读不懂这一行。
        codex 那侧协议不带模型名，``model`` 会是空 —— 那是协议事实，不是漏采。
        """
        if engine not in VALID_ENGINES:
            raise ValueError(f"unknown engine: {engine!r}; expected one of {VALID_ENGINES}")
        hit_id = uuid.uuid4().hex
        with self._session() as s:
            s.add(
                ComplianceHitRow(
                    id=hit_id,
                    operator_id=operator_id,
                    session_id=session_id[:64],
                    engine=engine,
                    category=category[:64],
                    explanation=(explanation or "")[:2000] or None,
                    model=(model or "")[:128] or None,
                    created_at=_now(),
                )
            )
        return hit_id

    def compliance_overview(self, *, days: int = 7, limit: int = 200) -> dict[str, Any]:
        """按人聚合的命中概览 + 每人最近若干条明细。

        ``days<=0`` 表示不限时间窗（页面上的「全部」）。窗口只影响
        ``recent_hits`` 这一列，``total_hits`` 始终是累计值。
        """
        days = max(0, min(int(days), 3650))
        limit = max(1, min(int(limit), 1000))
        since = _days_ago_iso(days) if days else "0000"
        with self._session() as s:
            per_operator = [
                {
                    "operator_id": str(r["operator_id"] or ""),
                    "operator": str(r["operator"] or "unknown"),
                    "total_hits": _as_int(r["total_hits"]),
                    "recent_hits": _as_int(r["recent_hits"]),
                    "last_hit_at": str(r["last_hit_at"] or ""),
                }
                for r in s.execute(
                    text(
                        "SELECT c.operator_id, "
                        "COALESCE(o.name, CONCAT('op#', c.operator_id)) AS operator, "
                        "COUNT(*) AS total_hits, "
                        "SUM(CASE WHEN c.created_at >= :since THEN 1 ELSE 0 END) AS recent_hits, "
                        "MAX(c.created_at) AS last_hit_at "
                        "FROM compliance_hits c LEFT JOIN operators o ON o.id = c.operator_id "
                        "GROUP BY c.operator_id, operator "
                        "HAVING recent_hits > 0 "
                        "ORDER BY recent_hits DESC, last_hit_at DESC"
                    ),
                    {"since": since},
                )
                .mappings()
                .all()
            ]
            hits = [
                {
                    "id": str(r["id"] or ""),
                    "operator_id": str(r["operator_id"] or ""),
                    "operator": str(r["operator"] or "unknown"),
                    "session_id": str(r["session_id"] or ""),
                    # 补列之前写进来的老行是空串：那时没记引擎，不是 claude。
                    "engine": str(r["engine"] or ""),
                    "category": str(r["category"] or ""),
                    "explanation": str(r["explanation"] or ""),
                    "model": str(r["model"] or ""),
                    "created_at": str(r["created_at"] or ""),
                }
                for r in s.execute(
                    text(
                        "SELECT c.id, c.operator_id, "
                        "COALESCE(o.name, CONCAT('op#', c.operator_id)) AS operator, "
                        "c.session_id, c.engine, c.category, c.explanation, c.model, "
                        "c.created_at "
                        "FROM compliance_hits c LEFT JOIN operators o ON o.id = c.operator_id "
                        "WHERE c.created_at >= :since ORDER BY c.created_at DESC LIMIT :limit"
                    ),
                    {"since": since, "limit": limit},
                )
                .mappings()
                .all()
            ]
        return {"days": days, "per_operator": per_operator, "hits": hits}

    # --- stats ---

    def admin_stats(self) -> dict[str, Any]:
        def count(stmt: Any) -> int:
            return int(s.scalar(stmt) or 0)

        with self._session() as s:
            op_total = count(select(func.count()).select_from(OperatorRow))
            op_active = count(
                select(func.count()).select_from(OperatorRow).where(OperatorRow.active.is_(True))
            )
            ws_total = count(select(func.count()).select_from(WorkspaceRow))
            sess_total = count(select(func.count()).select_from(SessionRow))
            sess_running = count(
                select(func.count()).select_from(SessionRow).where(SessionRow.status == "running")
            )
            # last 24h turns by string compare on ISO local timestamps
            since = _days_ago_iso(1)
            turns_24h = count(
                select(func.count(distinct(func.coalesce(TurnRow.turn_group, TurnRow.id)))).where(
                    TurnRow.created_at >= since
                )
            )
        return {
            "operators_total": op_total,
            "operators_active": op_active,
            "workspaces_total": ws_total,
            "sessions_total": sess_total,
            "sessions_running": sess_running,
            "turns_24h": turns_24h,
        }

    def operator_counts(self) -> list[dict[str, Any]]:
        with self._session() as s:
            rows = (
                s.execute(
                    text(
                        """
                    SELECT o.id, o.name, o.display_name, o.personal_root, o.created_at, o.active,
                      o.unix_user, o.unix_uid, o.unix_gid, o.home_dir,
                      o.lifecycle, o.credential_mode, o.created_unix,
                      (SELECT COUNT(*) FROM workspaces w WHERE w.operator_id = o.id) AS workspaces,
                      (SELECT COUNT(*) FROM sessions s WHERE s.operator_id = o.id) AS sessions
                    FROM operators o
                    ORDER BY o.name
                    """
                    )
                )
                .mappings()
                .all()
            )
        out = []
        for r in rows:
            d = dict(r)
            d["active"] = bool(d["active"])
            d["created_unix"] = bool(d.get("created_unix"))
            d["lifecycle"] = d.get("lifecycle") or "active"
            out.append(d)
        return out

    def get_platform_setting(self, key: str) -> Any | None:
        """Return parsed JSON value for a platform setting, or None if missing."""
        key = str(key or "").strip()
        if not key:
            return None
        with self._session() as s:
            row = s.get(PlatformSettingRow, key)
            raw = row.value_json if row else None
        if raw is None:
            return None
        if isinstance(raw, (dict, list)):
            return raw
        try:
            return json.loads(raw)
        except (TypeError, json.JSONDecodeError):
            return raw

    def set_platform_setting(
        self,
        key: str,
        value: Any,
        *,
        updated_by: str | None = None,
    ) -> None:
        key = str(key or "").strip()
        if not key:
            raise ValueError("setting key required")
        payload = json.dumps(value, ensure_ascii=False)
        with self._session() as s:
            upsert(
                s,
                PlatformSettingRow,
                [
                    {
                        "setting_key": key,
                        "value_json": payload,
                        "updated_at": _now(),
                        "updated_by": updated_by,
                    }
                ],
                ("value_json", "updated_at", "updated_by"),
            )

    def delete_platform_setting(self, key: str) -> bool:
        key = str(key or "").strip()
        if not key:
            return False
        with self._session() as s:
            result = s.execute(
                delete(PlatformSettingRow).where(PlatformSettingRow.setting_key == key)
            )
            return result.rowcount > 0

    def wipe_all_tables(self) -> None:
        """Test helper: truncate all app tables."""
        tables = [
            "turns",
            "sessions",
            "workspaces",
            "operators",
            "platform_settings",
        ]
        with self._session() as s:
            s.execute(text("SET FOREIGN_KEY_CHECKS=0"))
            for t in tables:
                s.execute(text(f"TRUNCATE TABLE `{t}`"))
            s.execute(text("SET FOREIGN_KEY_CHECKS=1"))
