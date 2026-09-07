from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

import pymysql
from pymysql.cursors import DictCursor
from pymysql.err import IntegrityError, OperationalError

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

#: 拼进 WHERE 的片段（含前导 AND）。模式来自模块常量，不含外部输入。
#:
#: ``%`` 必须写成 ``%%``：pymysql 带参数执行时先做一次 Python ``%`` 格式化，裸 ``%s``
#: 会被当成占位符吃掉一个参数。**只能拼进带参数的查询**，无参数查询里 ``%%`` 不会被
#: 还原。
_USER_TURNS_ONLY = " AND note LIKE '" + USER_TURN_NOTE_LIKE.replace("%", "%%") + "'"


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


# ── 账号密码（scrypt 哈希，绝不落明文） ─────────────────────────────────────

_SCRYPT_N = 2 ** 14
_SCRYPT_R = 8
_SCRYPT_P = 1


def hash_password(plaintext: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(
        plaintext.encode("utf-8"), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${salt.hex()}${dk.hex()}"


def verify_password_hash(stored: str, plaintext: str) -> bool:
    try:
        scheme, n_s, r_s, p_s, salt_hex, hash_hex = stored.split("$", 5)
    except ValueError:
        return False
    if scheme != "scrypt":
        return False
    try:
        n, r, p = int(n_s), int(r_s), int(p_s)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
    except ValueError:
        return False
    try:
        dk = hashlib.scrypt(
            plaintext.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=len(expected)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(dk, expected)


def new_initial_password() -> str:
    """建号/重置时系统生成的一次性初始密码（~16 字符，只展示一次）。"""
    return secrets.token_urlsafe(12)


@dataclass
class MysqlConfig:
    host: str = "127.0.0.1"
    port: int = 3306
    user: str = "awb"
    password: str = "awbpass"
    database: str = "awb"
    charset: str = "utf8mb4"
    create_database: bool = False
    ssl_ca: str | None = None
    ssl_cert: str | None = None
    ssl_key: str | None = None
    ssl_verify_identity: bool = False

    @classmethod
    def from_parts(
        cls,
        *,
        host: str | None = None,
        port: int | None = None,
        user: str | None = None,
        password: str | None = None,
        database: str | None = None,
        dsn: str | None = None,
        create_database: bool = False,
        ssl_ca: str | None = None,
        ssl_cert: str | None = None,
        ssl_key: str | None = None,
        ssl_verify_identity: bool = False,
    ) -> "MysqlConfig":
        cfg = cls()
        if dsn:
            # mysql://user:pass@host:port/db  or mysql+pymysql://...
            raw = dsn
            if raw.startswith("mysql+pymysql://"):
                raw = "mysql://" + raw[len("mysql+pymysql://") :]
            elif raw.startswith("mysql://"):
                pass
            else:
                raw = "mysql://" + raw
            u = urlparse(raw)
            if u.hostname:
                cfg.host = u.hostname
            if u.port:
                cfg.port = int(u.port)
            if u.username:
                cfg.user = u.username
            if u.password is not None:
                cfg.password = u.password
            if u.path and u.path.strip("/"):
                cfg.database = u.path.strip("/").split("/")[0]
        if host:
            cfg.host = host
        if port is not None:
            cfg.port = int(port)
        if user:
            cfg.user = user
        if password is not None:
            cfg.password = password
        if database:
            cfg.database = database
        cfg.create_database = create_database
        cfg.ssl_ca = ssl_ca
        cfg.ssl_cert = ssl_cert
        cfg.ssl_key = ssl_key
        cfg.ssl_verify_identity = ssl_verify_identity
        cfg._validate_ssl()
        return cfg

    def _validate_ssl(self) -> None:
        if bool(self.ssl_cert) != bool(self.ssl_key):
            raise ValueError("AWB_MYSQL_SSL_CERT and AWB_MYSQL_SSL_KEY must be set together")
        if self.ssl_verify_identity and not self.ssl_ca:
            raise ValueError("AWB_MYSQL_SSL_VERIFY_IDENTITY requires AWB_MYSQL_SSL_CA")
        for name, value in (
            ("AWB_MYSQL_SSL_CA", self.ssl_ca),
            ("AWB_MYSQL_SSL_CERT", self.ssl_cert),
            ("AWB_MYSQL_SSL_KEY", self.ssl_key),
        ):
            if value and not Path(value).is_file():
                raise ValueError(f"{name} file does not exist: {value}")

    def connect_kwargs(self, *, database: str | None = None) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "host": self.host,
            "port": self.port,
            "user": self.user,
            "password": self.password,
            "database": self.database if database is None else database,
            "charset": self.charset,
            "cursorclass": DictCursor,
            "autocommit": False,
        }
        if self.ssl_ca:
            kwargs["ssl_ca"] = self.ssl_ca
        if self.ssl_cert:
            kwargs["ssl_cert"] = self.ssl_cert
            kwargs["ssl_key"] = self.ssl_key
        if self.ssl_verify_identity:
            kwargs["ssl_verify_identity"] = True
        return kwargs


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


class Store:
    """MySQL-backed metadata store. File trees live under operators_root."""

    def __init__(self, mysql: MysqlConfig, operators_root: Path) -> None:
        self.mysql = mysql
        self.operators_root = Path(operators_root)
        self.operators_root.mkdir(parents=True, exist_ok=True)
        if self.mysql.create_database:
            self._ensure_database()
        self._init_schema()

    def _ensure_database(self) -> None:
        """Create database if missing (connect without default schema)."""
        kwargs = self.mysql.connect_kwargs(database="")
        # empty database name: connect to server only
        kwargs.pop("database", None)
        for attempt in range(30):
            try:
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
                return
            except OperationalError:
                if attempt >= 29:
                    raise
                time.sleep(1.0)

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
        self._drop_legacy_auth_tables()
        ddl = [
            """
            CREATE TABLE IF NOT EXISTS schema_meta (
                component VARCHAR(64) PRIMARY KEY,
                version INT NOT NULL,
                updated_at VARCHAR(32) NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS operators (
                id VARCHAR(64) PRIMARY KEY,
                name VARCHAR(128) NOT NULL,
                display_name VARCHAR(256) NOT NULL,
                personal_root TEXT NOT NULL,
                created_at VARCHAR(32) NOT NULL,
                active TINYINT(1) NOT NULL DEFAULT 1,
                unix_user VARCHAR(128) NULL,
                unix_uid BIGINT NULL,
                unix_gid BIGINT NULL,
                home_dir TEXT NULL,
                credential_mode VARCHAR(32) NOT NULL DEFAULT 'inherit',
                lifecycle VARCHAR(32) NOT NULL DEFAULT 'active',
                created_unix TINYINT(1) NOT NULL DEFAULT 0,
                workspace_quota_bytes BIGINT NULL,
                token_quota_5h BIGINT NULL,
                updated_at VARCHAR(32) NULL,
                model_group_id VARCHAR(64) NULL,
                UNIQUE KEY uq_operators_name (name)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS workspaces (
                id VARCHAR(64) PRIMARY KEY,
                operator_id VARCHAR(64) NOT NULL,
                name VARCHAR(128) NOT NULL,
                path TEXT NOT NULL,
                created_at VARCHAR(32) NOT NULL,
                UNIQUE KEY uq_ws_op_name (operator_id, name),
                KEY idx_ws_op (operator_id),
                CONSTRAINT fk_ws_op FOREIGN KEY (operator_id) REFERENCES operators(id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id VARCHAR(64) PRIMARY KEY,
                operator_id VARCHAR(64) NOT NULL,
                workspace_id VARCHAR(64) NOT NULL,
                title VARCHAR(512) NOT NULL DEFAULT '',
                engine VARCHAR(64) NOT NULL DEFAULT 'claude',
                resume_id VARCHAR(256) NULL,
                status VARCHAR(32) NOT NULL DEFAULT 'idle',
                created_at VARCHAR(32) NOT NULL,
                updated_at VARCHAR(32) NOT NULL,
                KEY idx_sess_op (operator_id),
                KEY idx_sess_ws (workspace_id),
                CONSTRAINT fk_sess_op FOREIGN KEY (operator_id) REFERENCES operators(id),
                CONSTRAINT fk_sess_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS turns (
                id VARCHAR(64) PRIMARY KEY,
                session_id VARCHAR(64) NOT NULL,
                operator_id VARCHAR(64) NOT NULL,
                status VARCHAR(32) NOT NULL,
                note TEXT NULL,
                created_at VARCHAR(32) NOT NULL,
                finished_at VARCHAR(32) NULL,
                input_tokens BIGINT NULL,
                output_tokens BIGINT NULL,
                cache_read_tokens BIGINT NULL,
                cache_creation_tokens BIGINT NULL,
                total_cost_usd DOUBLE NULL,
                model VARCHAR(128) NULL,
                turn_group VARCHAR(64) NULL,
                engine VARCHAR(64) NOT NULL DEFAULT 'claude',
                KEY idx_turn_sess (session_id),
                KEY idx_turn_op (operator_id),
                KEY idx_turn_op_created (operator_id, created_at),
                CONSTRAINT fk_turn_sess FOREIGN KEY (session_id) REFERENCES sessions(id),
                CONSTRAINT fk_turn_op FOREIGN KEY (operator_id) REFERENCES operators(id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS compliance_hits (
                id VARCHAR(64) PRIMARY KEY,
                operator_id VARCHAR(64) NOT NULL,
                session_id VARCHAR(64) NOT NULL,
                engine VARCHAR(64) NOT NULL DEFAULT '',
                category VARCHAR(64) NOT NULL,
                explanation TEXT NULL,
                model VARCHAR(128) NULL,
                created_at VARCHAR(32) NOT NULL,
                KEY idx_ch_op_created (operator_id, created_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS platform_settings (
                setting_key VARCHAR(128) PRIMARY KEY,
                value_json MEDIUMTEXT NOT NULL,
                updated_at VARCHAR(32) NOT NULL,
                updated_by VARCHAR(128) NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
        ]
        with self._conn() as conn:
            with conn.cursor() as cur:
                for stmt in ddl:
                    cur.execute(stmt)
        self._drop_approvals_table()
        self._migrate_turns_usage_columns()
        self._migrate_turns_text_columns()
        self._migrate_operator_isolation_columns()
        self._migrate_workspace_quota_column()
        self._migrate_compliance_engine_column()
        self._drop_operator_control_plane_columns()
        self._stamp_schema_version()

    def _stamp_schema_version(self) -> None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO schema_meta(component, version, updated_at) VALUES(%s,%s,%s) "
                    "ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at)",
                    ("execution-node", SCHEMA_VERSION, _now()),
                )

    def ping(self) -> bool:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
                row = cur.fetchone()
        return bool(row)

    def _drop_approvals_table(self) -> None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("DROP TABLE IF EXISTS approvals")

    def _migrate_turns_text_columns(self) -> None:
        """turns 只记用量，不落对话正文。

        老库里 input_text 存的是 `[usage_report source=…]` 备注、output_text 恒为
        空串、error 恒 NULL，改名并删掉后两列。
        """
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'turns'",
                    (self.mysql.database,),
                )
                existing = {r["COLUMN_NAME"] for r in cur.fetchall()}
                if "input_text" in existing and "note" not in existing:
                    cur.execute("ALTER TABLE turns CHANGE COLUMN input_text note TEXT NULL")
                elif "input_text" in existing:
                    cur.execute("ALTER TABLE turns DROP COLUMN input_text")
                for column in ("output_text", "error"):
                    if column in existing:
                        cur.execute(f"ALTER TABLE turns DROP COLUMN {column}")

    def _migrate_workspace_quota_column(self) -> None:
        """Add per-operator quota override columns on DBs created before quotas."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                for column in ("workspace_quota_bytes", "token_quota_5h"):
                    cur.execute(
                        "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                        "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'operators' "
                        "AND COLUMN_NAME = %s",
                        (self.mysql.database, column),
                    )
                    if not cur.fetchone():
                        cur.execute(
                            f"ALTER TABLE operators ADD COLUMN {column} BIGINT NULL"
                        )

    def _migrate_compliance_engine_column(self) -> None:
        """给 compliance_hits 补 engine 列。

        两个引擎的拒答语义完全不同：Claude 那侧 ``category`` 是 Anthropic 官方
        安全分类器的原始值（cyber / bio / …），codex 那侧是 app-server 回的
        结构化错误标识，而且协议里根本不带模型名。混在一张表里而不标引擎的话，
        管理端既解释不了空白的模型列，也说不清一条命中该按谁的口径追。

        老行没有引擎信息，留空串（不是 ``claude``）——1.1.0 起这张表就同时收
        两种来源，把历史行一律记成 claude 是编数据。
        """
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'compliance_hits' "
                    "AND COLUMN_NAME = 'engine'",
                    (self.mysql.database,),
                )
                if not cur.fetchone():
                    cur.execute(
                        "ALTER TABLE compliance_hits "
                        "ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT '' AFTER session_id"
                    )

    def _drop_operator_control_plane_columns(self) -> None:
        """Remove account and mode fields that belong to the Control Plane."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'operators'",
                    (self.mysql.database,),
                )
                existing = {row["COLUMN_NAME"] for row in cur.fetchall()}
                for column in ("password_hash", "isolation_mode"):
                    if column in existing:
                        cur.execute(f"ALTER TABLE operators DROP COLUMN {column}")

    def _drop_legacy_auth_tables(self) -> None:
        """Physically remove legacy connection-pack secrets before schema migration."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SET FOREIGN_KEY_CHECKS=0")
                try:
                    cur.execute("DROP TABLE IF EXISTS claims")
                    cur.execute("DROP TABLE IF EXISTS tokens")
                finally:
                    cur.execute("SET FOREIGN_KEY_CHECKS=1")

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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'turns'",
                    (self.mysql.database,),
                )
                existing = {r["COLUMN_NAME"] for r in cur.fetchall()}
                for name, decl in cols.items():
                    if name not in existing:
                        cur.execute(f"ALTER TABLE turns ADD COLUMN {name} {decl}")
                # index for per-operator day aggregates (ignore if exists)
                cur.execute(
                    "SELECT INDEX_NAME FROM information_schema.STATISTICS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'turns' AND INDEX_NAME = 'idx_turn_op_created'",
                    (self.mysql.database,),
                )
                if not cur.fetchone():
                    try:
                        cur.execute(
                            "CREATE INDEX idx_turn_op_created ON turns (operator_id, created_at)"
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'operators'",
                    (self.mysql.database,),
                )
                existing = {r["COLUMN_NAME"] for r in cur.fetchall()}
                for name, decl in cols.items():
                    if name not in existing:
                        cur.execute(f"ALTER TABLE operators ADD COLUMN {name} {decl}")
        self._migrate_operator_unix_uid_unique()

    def _migrate_operator_unix_uid_unique(self) -> None:
        """Unique unix_uid among rows that still have a binding.

        MySQL unique indexes allow multiple NULLs, so isolation-off / archived
        rows that cleared the binding do not collide. Duplicate non-NULL values
        (legacy collisions) skip the index until repaired.
        """
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT INDEX_NAME FROM information_schema.STATISTICS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'operators' "
                    "AND INDEX_NAME = 'uq_operators_unix_uid'",
                    (self.mysql.database,),
                )
                if cur.fetchone():
                    return
                cur.execute(
                    "SELECT unix_uid, COUNT(*) AS n FROM operators "
                    "WHERE unix_uid IS NOT NULL GROUP BY unix_uid HAVING n > 1"
                )
                if cur.fetchall():
                    return
                try:
                    cur.execute(
                        "CREATE UNIQUE INDEX uq_operators_unix_uid ON operators (unix_uid)"
                    )
                except Exception:
                    pass

    def ensure_unix_uid_unique_index(self) -> None:
        """Retry unique-index creation after collisions have been repaired."""
        self._migrate_operator_unix_uid_unique()

    def drop_unix_uid_unique_index(self) -> None:
        """Test helper: allow inserting a legacy colliding unix_uid."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                try:
                    cur.execute("DROP INDEX uq_operators_unix_uid ON operators")
                except Exception:
                    pass

    def used_unix_uids(self, *, exclude_operator_id: str | None = None) -> set[int]:
        """UIDs already bound in the operators table (any lifecycle, non-NULL)."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                if exclude_operator_id:
                    cur.execute(
                        "SELECT unix_uid FROM operators "
                        "WHERE unix_uid IS NOT NULL AND id <> %s",
                        (exclude_operator_id,),
                    )
                else:
                    cur.execute(
                        "SELECT unix_uid FROM operators WHERE unix_uid IS NOT NULL"
                    )
                rows = cur.fetchall()
        out: set[int] = set()
        for row in rows:
            uid = row.get("unix_uid") if isinstance(row, dict) else row[0]
            if uid is None:
                continue
            out.add(int(uid))
        return out

    def find_operators_by_unix_uid(self, uid: int) -> list[Operator]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM operators WHERE unix_uid = %s ORDER BY created_at, name",
                    (int(uid),),
                )
                rows = cur.fetchall()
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                try:
                    cur.execute(
                        "INSERT INTO operators(id, name, display_name, personal_root, created_at, "
                        "active, unix_user, unix_uid, unix_gid, home_dir, "
                        "credential_mode, lifecycle, created_unix, workspace_quota_bytes) "
                        "VALUES(%s,%s,%s,%s,%s,1,%s,%s,%s,%s,%s,%s,%s,%s)",
                        (
                            op_id,
                            name,
                            dn,
                            str(root),
                            created,
                            unix_user,
                            unix_uid,
                            unix_gid,
                            home_dir,
                            credential_mode,
                            lifecycle,
                            1 if created_unix else 0,
                            workspace_quota_bytes,
                        ),
                    )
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM operators WHERE name = %s", (name,))
                row = cur.fetchone()
        return self._row_operator(row) if row else None

    def get_operator(self, op_id: str) -> Operator | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM operators WHERE id = %s", (op_id,))
                row = cur.fetchone()
        return self._row_operator(row) if row else None

    def list_operators(self) -> list[Operator]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM operators ORDER BY name")
                rows = cur.fetchall()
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
        sets: list[str] = []
        vals: list[Any] = []
        if display_name is not None:
            sets.append("display_name = %s")
            vals.append(display_name)
        if workspace_quota_bytes is not UNCHANGED:
            if workspace_quota_bytes is None:
                quota: int | None = None
            else:
                quota = int(workspace_quota_bytes)
            sets.append("workspace_quota_bytes = %s")
            vals.append(quota)
        if token_quota_5h is not UNCHANGED:
            tokens = None if token_quota_5h is None else int(token_quota_5h)
            sets.append("token_quota_5h = %s")
            vals.append(tokens)
        if not sets:
            return op
        sets.append("updated_at = %s")
        vals.append(_now())
        vals.append(op.id)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    f"UPDATE operators SET {', '.join(sets)} WHERE id = %s",
                    tuple(vals),
                )
        return self.get_operator(op.id)

    def set_operator_model_group(self, name_or_id: str, group_id: str | None) -> Operator | None:
        """记下 CP 投影下来的模型分组。分组定义本身在运行时配置里，这里只存归属。"""
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE operators SET model_group_id = %s, updated_at = %s WHERE id = %s",
                    (group_id or None, _now(), op.id),
                )
        return self.get_operator(op.id)

    def set_operator_active(self, name_or_id: str, active: bool) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE operators SET active = %s WHERE id = %s",
                    (1 if active else 0, op.id),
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE operators SET lifecycle = %s, updated_at = %s WHERE id = %s",
                    (lifecycle, _now(), op.id),
                )
                # suspended/archived operators cannot authenticate
                active = 1 if lifecycle == "active" else 0
                cur.execute(
                    "UPDATE operators SET active = %s WHERE id = %s",
                    (active, op.id),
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM turns WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM sessions WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM workspaces WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM operators WHERE id = %s", (op.id,))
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE operators SET unix_user = %s, unix_uid = %s, "
                    "unix_gid = %s, home_dir = %s, created_unix = %s, updated_at = %s "
                    "WHERE id = %s",
                    (
                        unix_user,
                        unix_uid,
                        unix_gid,
                        home_dir,
                        1 if created_unix else 0,
                        _now(),
                        op.id,
                    ),
                )
        return self.get_operator(op.id)

    @staticmethod
    def _row_operator(row: dict[str, Any]) -> Operator:
        raw_quota = row.get("workspace_quota_bytes")
        try:
            quota = int(raw_quota) if raw_quota is not None else None
        except (TypeError, ValueError):
            quota = None
        raw_tokens = row.get("token_quota_5h")
        try:
            token_quota = int(raw_tokens) if raw_tokens is not None else None
        except (TypeError, ValueError):
            token_quota = None
        return Operator(
            id=row["id"],
            name=row["name"],
            display_name=row["display_name"],
            personal_root=row["personal_root"],
            created_at=row["created_at"],
            active=bool(row["active"]),
            unix_user=row.get("unix_user"),
            unix_uid=row.get("unix_uid"),
            unix_gid=row.get("unix_gid"),
            home_dir=row.get("home_dir"),
            credential_mode=str(row.get("credential_mode") or "inherit"),
            lifecycle=str(row.get("lifecycle") or "active"),
            created_unix=bool(row.get("created_unix")),
            workspace_quota_bytes=quota,
            token_quota_5h=token_quota,
            model_group_id=row.get("model_group_id") or None,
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                try:
                    cur.execute(
                        "INSERT INTO workspaces(id, operator_id, name, path, created_at) "
                        "VALUES(%s,%s,%s,%s,%s)",
                        (ws_id, operator.id, name, str(ws_path), created),
                    )
                except IntegrityError as e:
                    raise ValueError(f"workspace already exists: {name}") from e
        return Workspace(ws_id, operator.id, name, str(ws_path), created)

    def list_workspaces(self, operator: Operator) -> list[Workspace]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM workspaces WHERE operator_id = %s ORDER BY name",
                    (operator.id,),
                )
                rows = cur.fetchall()
        return [
            Workspace(r["id"], r["operator_id"], r["name"], r["path"], r["created_at"])
            for r in rows
        ]

    def list_workspaces_all(self, operator_name: str | None = None) -> list[dict[str, Any]]:
        q = (
            "SELECT w.*, o.name AS operator FROM workspaces w "
            "JOIN operators o ON o.id = w.operator_id"
        )
        args: tuple = ()
        if operator_name:
            q += " WHERE o.name = %s"
            args = (operator_name,)
        q += " ORDER BY o.name, w.name"
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(q, args)
                rows = cur.fetchall()
        return [dict(r) for r in rows]

    def get_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM workspaces WHERE operator_id = %s AND (name = %s OR id = %s)",
                    (operator.id, name_or_id, name_or_id),
                )
                row = cur.fetchone()
        if not row:
            return None
        return Workspace(
            row["id"], row["operator_id"], row["name"], row["path"], row["created_at"]
        )

    def delete_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        """删除一个工作区：先清挂在上面的 session，再删账本行和磁盘目录。

        仅给蒸馏临时工作区这类可丢弃目录用。调用方负责限制可删范围。
        """
        w = self.get_workspace(operator, name_or_id)
        if not w:
            return None
        if w.operator_id != operator.id:
            raise ValueError("workspace not owned by operator")
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT id FROM sessions WHERE workspace_id = %s", (w.id,))
                sess_ids = [r["id"] for r in cur.fetchall()]
                if sess_ids:
                    placeholders = ",".join(["%s"] * len(sess_ids))
                    cur.execute(f"DELETE FROM turns WHERE session_id IN ({placeholders})", sess_ids)
                    cur.execute(f"DELETE FROM sessions WHERE id IN ({placeholders})", sess_ids)
                cur.execute(
                    "DELETE FROM workspaces WHERE id = %s AND operator_id = %s",
                    (w.id, operator.id),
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT id FROM sessions WHERE operator_id = %s", (operator.id,))
                session_ids = [row["id"] for row in cur.fetchall()]
                if not session_ids:
                    return {"turns": 0, "sessions": 0}
                placeholders = ",".join(["%s"] * len(session_ids))
                cur.execute(f"DELETE FROM turns WHERE session_id IN ({placeholders})", session_ids)
                turns = cur.rowcount
                cur.execute(f"DELETE FROM sessions WHERE id IN ({placeholders})", session_ids)
                sessions = cur.rowcount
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM workspaces WHERE id = %s", (workspace_id,))
                row = cur.fetchone()
        if not row:
            return None
        return Workspace(
            row["id"], row["operator_id"], row["name"], row["path"], row["created_at"]
        )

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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO sessions(id, operator_id, workspace_id, title, engine, "
                    "resume_id, status, created_at, updated_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (sid, operator.id, workspace.id, title or "", engine, None, "idle", now, now),
                )
        return self.get_session(operator, sid)  # type: ignore[return-value]

    def list_sessions(self, operator: Operator) -> list[dict[str, Any]]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT s.*, w.name AS workspace_name, w.path AS workspace_path "
                    "FROM sessions s JOIN workspaces w ON w.id = s.workspace_id "
                    "WHERE s.operator_id = %s ORDER BY s.updated_at DESC",
                    (operator.id,),
                )
                rows = cur.fetchall()
        return [dict(r) for r in rows]

    def list_sessions_all(
        self,
        operator_name: str | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        q = (
            "SELECT s.*, w.name AS workspace_name, w.path AS workspace_path, o.name AS operator "
            "FROM sessions s "
            "JOIN workspaces w ON w.id = s.workspace_id "
            "JOIN operators o ON o.id = s.operator_id"
        )
        args: tuple = ()
        if operator_name:
            q += " WHERE o.name = %s"
            args = (operator_name,)
        q += " ORDER BY s.updated_at DESC"
        if limit is not None:
            q += " LIMIT %s OFFSET %s"
            args = args + (limit, offset)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(q, args)
                rows = cur.fetchall()
        return [dict(r) for r in rows]

    def count_sessions_all(self, operator_name: str | None = None) -> int:
        q = (
            "SELECT COUNT(*) AS c FROM sessions s "
            "JOIN workspaces w ON w.id = s.workspace_id "
            "JOIN operators o ON o.id = s.operator_id"
        )
        args: tuple = ()
        if operator_name:
            q += " WHERE o.name = %s"
            args = (operator_name,)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(q, args)
                row = cur.fetchone()
        return int(row["c"]) if row else 0

    def get_session(self, operator: Operator, session_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT s.*, w.name AS workspace_name, w.path AS workspace_path "
                    "FROM sessions s JOIN workspaces w ON w.id = s.workspace_id "
                    "WHERE s.operator_id = %s AND s.id = %s",
                    (operator.id, session_id),
                )
                row = cur.fetchone()
        return dict(row) if row else None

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
        fields: list[str] = ["updated_at = %s"]
        args: list[Any] = [_now()]
        if clear_resume_id:
            fields.append("resume_id = NULL")
        elif resume_id is not None:
            fields.append("resume_id = %s")
            args.append(resume_id)
        if status is not None:
            fields.append("status = %s")
            args.append(status)
        if title is not None:
            fields.append("title = %s")
            args.append(title)
        where = "WHERE id = %s"
        args.append(session_id)
        if operator_id is not None:
            where += " AND operator_id = %s"
            args.append(operator_id)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    f"UPDATE sessions SET {', '.join(fields)} {where}",
                    tuple(args),
                )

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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO turns(id, session_id, operator_id, status, note, "
                    "created_at, finished_at, input_tokens, output_tokens, "
                    "cache_read_tokens, cache_creation_tokens, total_cost_usd, model, "
                    "turn_group, engine) "
                    "VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (
                        tid,
                        sess_id,
                        operator.id,
                        "done",
                        note,
                        now,
                        now,
                        int(input_tokens or 0),
                        int(output_tokens or 0),
                        int(cache_read_tokens or 0),
                        int(cache_creation_tokens or 0),
                        float(total_cost_usd) if total_cost_usd is not None else None,
                        (model or None),
                        (turn_group or None),
                        engine,
                    ),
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT "
                    "COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + "
                    "COALESCE(cache_read_tokens,0) + COALESCE(cache_creation_tokens,0)),0) "
                    "AS total FROM turns WHERE operator_id = %s AND created_at >= %s"
                    + _USER_TURNS_ONLY,
                    (operator_id, since_iso),
                )
                row = cur.fetchone() or {}
        return _as_int(row.get("total"))

    def token_usage_since_all(self, since_iso: str) -> dict[str, int]:
        """全账号从 ``since_iso`` 起的 token 总数，口径同 ``token_usage_since``。

        管理端额度总表用：一次 GROUP BY 顶掉逐账号查询。没有用量的账号不在返回里。
        """
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT operator_id, "
                    "COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + "
                    "COALESCE(cache_read_tokens,0) + COALESCE(cache_creation_tokens,0)),0) "
                    "AS total FROM turns WHERE created_at >= %s"
                    + _USER_TURNS_ONLY
                    + " GROUP BY operator_id",
                    (since_iso,),
                )
                rows = cur.fetchall() or []
        return {str(row.get("operator_id")): _as_int(row.get("total")) for row in rows}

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
        with self._conn() as conn:
            with conn.cursor() as cur:
                totals: dict[str, Any] = {}
                if not slim:
                    cur.execute(
                        "SELECT "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                        "COUNT(DISTINCT session_id) AS sessions, "
                        "COUNT(DISTINCT CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
                        "OR total_cost_usd IS NOT NULL THEN COALESCE(turn_group, id) END) AS turns_with_usage "
                        "FROM turns WHERE operator_id = %s AND created_at >= %s",
                        (op.id, since),
                    )
                    totals = dict(cur.fetchone() or {})
                cur.execute(
                    "SELECT LEFT(created_at, 10) AS day, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s"
                    + user_only
                    + " GROUP BY LEFT(created_at, 10) ORDER BY day",
                    (op.id, since),
                )
                daily_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    "SELECT LEFT(created_at, 10) AS day, "
                    "COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s"
                    + user_only
                    + " GROUP BY LEFT(created_at, 10), COALESCE(NULLIF(model, ''), 'unknown') "
                    "ORDER BY day, model",
                    (op.id, by_model_since),
                )
                daily_model_rows = [dict(r) for r in cur.fetchall()]
                # 「当天」档要 24 根小时柱：created_at 是 ISO 串，把 T 归一成空格好和零填充对齐
                today_iso = datetime.now(_TZ).date().isoformat()
                tomorrow_iso = (datetime.now(_TZ).date() + timedelta(days=1)).isoformat()
                hour_bucket = "REPLACE(LEFT(created_at, 13), 'T', ' ')"
                cur.execute(
                    f"SELECT {hour_bucket} AS day, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s AND created_at < %s"
                    + user_only
                    + f" GROUP BY {hour_bucket} ORDER BY day",
                    (op.id, today_iso, tomorrow_iso),
                )
                hourly_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    f"SELECT {hour_bucket} AS day, "
                    "COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s AND created_at < %s"
                    + user_only
                    + f" GROUP BY {hour_bucket}, COALESCE(NULLIF(model, ''), 'unknown') "
                    "ORDER BY day, model",
                    (op.id, today_iso, tomorrow_iso),
                )
                hourly_model_rows = [dict(r) for r in cur.fetchall()]
                model_rows: list[dict[str, Any]] = []
                recent: list[dict[str, Any]] = []
                if not slim:
                    cur.execute(
                        "SELECT engine, COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                        "FROM turns WHERE operator_id = %s AND created_at >= %s "
                        "GROUP BY engine, COALESCE(NULLIF(model, ''), 'unknown') "
                        "ORDER BY (COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0) "
                        "+ COALESCE(SUM(cache_read_tokens),0) + COALESCE(SUM(cache_creation_tokens),0)) DESC",
                        (op.id, since),
                    )
                    model_rows = [dict(r) for r in cur.fetchall()]
                    cur.execute(
                        "SELECT id, session_id, status, created_at, finished_at, "
                        "input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, "
                        "total_cost_usd, model "
                        "FROM turns WHERE operator_id = %s ORDER BY created_at DESC LIMIT %s",
                        (op.id, recent_limit),
                    )
                    recent = [dict(r) for r in cur.fetchall()]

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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions, "
                    "COUNT(DISTINCT operator_id) AS operators, "
                    "COUNT(DISTINCT CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
                    "OR total_cost_usd IS NOT NULL THEN COALESCE(turn_group, id) END) AS turns_with_usage "
                    "FROM turns WHERE created_at >= %s AND created_at < %s",
                    (since, until),
                )
                totals = dict(cur.fetchone() or {})
                cur.execute(
                    f"SELECT {bucket} AS day, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions "
                    "FROM turns t WHERE t.created_at >= %s AND t.created_at < %s "
                    f"GROUP BY {bucket} ORDER BY day",
                    (since, until),
                )
                daily_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    "SELECT t.engine AS engine, "
                    "COALESCE(NULLIF(t.model, ''), 'unknown') AS model, "
                    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                    "FROM turns t WHERE t.created_at >= %s AND t.created_at < %s "
                    "GROUP BY t.engine, COALESCE(NULLIF(t.model, ''), 'unknown') "
                    "ORDER BY (COALESCE(SUM(t.input_tokens),0) + COALESCE(SUM(t.output_tokens),0) "
                    "+ COALESCE(SUM(t.cache_read_tokens),0) + COALESCE(SUM(t.cache_creation_tokens),0)) DESC",
                    (since, until),
                )
                model_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    f"SELECT COALESCE(o.name, CONCAT('op#', t.operator_id)) AS operator, "
                    "t.operator_id, "
                    f"{bucket} AS day, "
                    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(DISTINCT COALESCE(t.turn_group, t.id)) AS turns "
                    "FROM turns t LEFT JOIN operators o ON o.id = t.operator_id "
                    "WHERE t.created_at >= %s AND t.created_at < %s "
                    f"GROUP BY t.operator_id, {bucket} "
                    "ORDER BY operator, day",
                    (since, until),
                )
                op_day_rows = [dict(r) for r in cur.fetchall()]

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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO compliance_hits "
                    "(id, operator_id, session_id, engine, category, explanation, model, created_at) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                    (
                        hit_id,
                        operator_id,
                        session_id[:64],
                        engine,
                        category[:64],
                        (explanation or "")[:2000] or None,
                        (model or "")[:128] or None,
                        _now(),
                    ),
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT c.operator_id, "
                    "COALESCE(o.name, CONCAT('op#', c.operator_id)) AS operator, "
                    "COUNT(*) AS total_hits, "
                    "SUM(CASE WHEN c.created_at >= %s THEN 1 ELSE 0 END) AS recent_hits, "
                    "MAX(c.created_at) AS last_hit_at "
                    "FROM compliance_hits c LEFT JOIN operators o ON o.id = c.operator_id "
                    "GROUP BY c.operator_id, operator "
                    "HAVING recent_hits > 0 "
                    "ORDER BY recent_hits DESC, last_hit_at DESC",
                    (since,),
                )
                per_operator = [
                    {
                        "operator_id": str(r.get("operator_id") or ""),
                        "operator": str(r.get("operator") or "unknown"),
                        "total_hits": _as_int(r.get("total_hits")),
                        "recent_hits": _as_int(r.get("recent_hits")),
                        "last_hit_at": str(r.get("last_hit_at") or ""),
                    }
                    for r in cur.fetchall()
                ]
                cur.execute(
                    "SELECT c.id, c.operator_id, "
                    "COALESCE(o.name, CONCAT('op#', c.operator_id)) AS operator, "
                    "c.session_id, c.engine, c.category, c.explanation, c.model, c.created_at "
                    "FROM compliance_hits c LEFT JOIN operators o ON o.id = c.operator_id "
                    "WHERE c.created_at >= %s ORDER BY c.created_at DESC LIMIT %s",
                    (since, limit),
                )
                hits = [
                    {
                        "id": str(r.get("id") or ""),
                        "operator_id": str(r.get("operator_id") or ""),
                        "operator": str(r.get("operator") or "unknown"),
                        "session_id": str(r.get("session_id") or ""),
                        # 补列之前写进来的老行是空串：那时没记引擎，不是 claude。
                        "engine": str(r.get("engine") or ""),
                        "category": str(r.get("category") or ""),
                        "explanation": str(r.get("explanation") or ""),
                        "model": str(r.get("model") or ""),
                        "created_at": str(r.get("created_at") or ""),
                    }
                    for r in cur.fetchall()
                ]
        return {"days": days, "per_operator": per_operator, "hits": hits}

    # --- stats ---

    def admin_stats(self) -> dict[str, Any]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT COUNT(*) AS n FROM operators")
                op_total = int(cur.fetchone()["n"])
                cur.execute("SELECT COUNT(*) AS n FROM operators WHERE active = 1")
                op_active = int(cur.fetchone()["n"])
                cur.execute("SELECT COUNT(*) AS n FROM workspaces")
                ws_total = int(cur.fetchone()["n"])
                cur.execute("SELECT COUNT(*) AS n FROM sessions")
                sess_total = int(cur.fetchone()["n"])
                cur.execute(
                    "SELECT COUNT(*) AS n FROM sessions WHERE status = 'running'"
                )
                sess_running = int(cur.fetchone()["n"])
                # last 24h turns by string compare on ISO local timestamps
                since = _days_ago_iso(1)
                cur.execute(
                    "SELECT COUNT(DISTINCT COALESCE(turn_group, id)) AS n FROM turns WHERE created_at >= %s", (since,)
                )
                turns_24h = int(cur.fetchone()["n"])
        return {
            "operators_total": op_total,
            "operators_active": op_active,
            "workspaces_total": ws_total,
            "sessions_total": sess_total,
            "sessions_running": sess_running,
            "turns_24h": turns_24h,
        }

    def operator_counts(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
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
                rows = cur.fetchall()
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT value_json FROM platform_settings WHERE setting_key = %s",
                    (key,),
                )
                row = cur.fetchone()
        if not row:
            return None
        raw = row.get("value_json")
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO platform_settings(setting_key, value_json, updated_at, updated_by)
                    VALUES(%s, %s, %s, %s)
                    ON DUPLICATE KEY UPDATE
                      value_json = VALUES(value_json),
                      updated_at = VALUES(updated_at),
                      updated_by = VALUES(updated_by)
                    """,
                    (key, payload, _now(), updated_by),
                )

    def delete_platform_setting(self, key: str) -> bool:
        key = str(key or "").strip()
        if not key:
            return False
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM platform_settings WHERE setting_key = %s",
                    (key,),
                )
                return cur.rowcount > 0

    def wipe_all_tables(self) -> None:
        """Test helper: truncate all app tables."""
        tables = [
            "turns",
            "sessions",
            "workspaces",
            "operators",
            "platform_settings",
        ]
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SET FOREIGN_KEY_CHECKS=0")
                for t in tables:
                    cur.execute(f"TRUNCATE TABLE `{t}`")
                cur.execute("SET FOREIGN_KEY_CHECKS=1")
