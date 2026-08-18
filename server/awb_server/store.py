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

# Product timezone for admin/ops display (China).
_TZ = ZoneInfo("Asia/Shanghai")


def _now() -> str:
    """Local wall clock in Asia/Shanghai with explicit offset (+08:00)."""
    return datetime.now(_TZ).isoformat(timespec="seconds")


def _today() -> str:
    return datetime.now(_TZ).date().isoformat()


def _days_ago_iso(days: int) -> str:
    return (datetime.now(_TZ) - timedelta(days=max(0, days))).isoformat(timespec="seconds")


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_token() -> str:
    # awb_ prefix helps grepping / accidental paste detection
    return "awb_" + secrets.token_urlsafe(32)


def new_id(prefix: str = "") -> str:
    body = uuid.uuid4().hex[:16]
    return f"{prefix}{body}" if prefix else body


def new_claim_code() -> str:
    # short-ish redeem code for /claim/<code>
    return secrets.token_urlsafe(18)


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


# 登录校验的常量时间占位：账号不存在/无密码时也做一次同价 scrypt，避免
# 「查得到账号 → 慢」的枚举侧信道。import 时算一次即可。
_DUMMY_PASSWORD_HASH = hash_password("timing-equalizer")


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
        return cfg

    def connect_kwargs(self, *, database: str | None = None) -> dict[str, Any]:
        return {
            "host": self.host,
            "port": self.port,
            "user": self.user,
            "password": self.password,
            "database": self.database if database is None else database,
            "charset": self.charset,
            "cursorclass": DictCursor,
            "autocommit": False,
        }


@dataclass
class Operator:
    id: str
    name: str
    display_name: str
    personal_root: str
    created_at: str
    active: bool = True
    isolation_mode: str = "os_user_sandbox"
    unix_user: str | None = None
    unix_uid: int | None = None
    unix_gid: int | None = None
    home_dir: str | None = None
    credential_mode: str = "inherit"  # inherit | operator_file | operator_env
    lifecycle: str = "active"  # provisioning | active | suspended | isolation_degraded | archived
    created_unix: bool = False
    # 个人工作区配额覆盖（字节）：None=跟随全局, 0=不限, >0=自定义。
    workspace_quota_bytes: int | None = None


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
    token_id: str | None = None


class Store:
    """MySQL-backed metadata store. File trees live under operators_root."""

    def __init__(self, mysql: MysqlConfig, operators_root: Path) -> None:
        self.mysql = mysql
        self.operators_root = Path(operators_root)
        self.operators_root.mkdir(parents=True, exist_ok=True)
        # Instant revoke denylist (hash → rejected without relying on stale reads)
        self._denied_hashes: set[str] = set()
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
        ddl = [
            """
            CREATE TABLE IF NOT EXISTS operators (
                id VARCHAR(64) PRIMARY KEY,
                name VARCHAR(128) NOT NULL,
                display_name VARCHAR(256) NOT NULL,
                personal_root TEXT NOT NULL,
                created_at VARCHAR(32) NOT NULL,
                active TINYINT(1) NOT NULL DEFAULT 1,
                isolation_mode VARCHAR(32) NOT NULL DEFAULT 'os_user_sandbox',
                unix_user VARCHAR(128) NULL,
                unix_uid BIGINT NULL,
                unix_gid BIGINT NULL,
                home_dir TEXT NULL,
                credential_mode VARCHAR(32) NOT NULL DEFAULT 'inherit',
                lifecycle VARCHAR(32) NOT NULL DEFAULT 'active',
                created_unix TINYINT(1) NOT NULL DEFAULT 0,
                workspace_quota_bytes BIGINT NULL,
                updated_at VARCHAR(32) NULL,
                UNIQUE KEY uq_operators_name (name)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS tokens (
                id VARCHAR(64) PRIMARY KEY,
                operator_id VARCHAR(64) NOT NULL,
                token_hash VARCHAR(64) NOT NULL,
                label VARCHAR(256) NULL,
                created_at VARCHAR(32) NOT NULL,
                revoked_at VARCHAR(32) NULL,
                last_used_at VARCHAR(32) NULL,
                UNIQUE KEY uq_tokens_hash (token_hash),
                KEY idx_tokens_hash (token_hash),
                KEY idx_tokens_op (operator_id),
                CONSTRAINT fk_tokens_op FOREIGN KEY (operator_id) REFERENCES operators(id)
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
                input_text MEDIUMTEXT NOT NULL,
                output_text MEDIUMTEXT NOT NULL,
                error TEXT NULL,
                created_at VARCHAR(32) NOT NULL,
                finished_at VARCHAR(32) NULL,
                input_tokens BIGINT NULL,
                output_tokens BIGINT NULL,
                cache_read_tokens BIGINT NULL,
                cache_creation_tokens BIGINT NULL,
                total_cost_usd DOUBLE NULL,
                model VARCHAR(128) NULL,
                KEY idx_turn_sess (session_id),
                KEY idx_turn_op (operator_id),
                KEY idx_turn_op_created (operator_id, created_at),
                CONSTRAINT fk_turn_sess FOREIGN KEY (session_id) REFERENCES sessions(id),
                CONSTRAINT fk_turn_op FOREIGN KEY (operator_id) REFERENCES operators(id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS approvals (
                id VARCHAR(64) PRIMARY KEY,
                turn_id VARCHAR(64) NOT NULL,
                session_id VARCHAR(64) NOT NULL,
                tool_name VARCHAR(256) NOT NULL,
                detail TEXT NOT NULL,
                status VARCHAR(32) NOT NULL DEFAULT 'pending',
                created_at VARCHAR(32) NOT NULL,
                resolved_at VARCHAR(32) NULL,
                KEY idx_appr_turn (turn_id),
                KEY idx_appr_sess (session_id),
                CONSTRAINT fk_appr_turn FOREIGN KEY (turn_id) REFERENCES turns(id),
                CONSTRAINT fk_appr_sess FOREIGN KEY (session_id) REFERENCES sessions(id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """,
            """
            CREATE TABLE IF NOT EXISTS claims (
                id VARCHAR(64) PRIMARY KEY,
                code_hash VARCHAR(64) NOT NULL,
                operator_id VARCHAR(64) NOT NULL,
                token_id VARCHAR(64) NULL,
                label VARCHAR(256) NULL,
                payload_json MEDIUMTEXT NULL,
                expires_at VARCHAR(32) NOT NULL,
                redeemed_at VARCHAR(32) NULL,
                revoked_at VARCHAR(32) NULL,
                created_at VARCHAR(32) NOT NULL,
                UNIQUE KEY uq_claims_code (code_hash),
                KEY idx_claims_op (operator_id),
                CONSTRAINT fk_claims_op FOREIGN KEY (operator_id) REFERENCES operators(id)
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
        self._migrate_turns_usage_columns()
        self._migrate_operator_isolation_columns()
        self._migrate_workspace_quota_column()
        self._migrate_token_profile_json()
        self._migrate_operator_password_column()

    def _migrate_workspace_quota_column(self) -> None:
        """Add per-operator workspace quota override on DBs created before quotas."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'operators' "
                    "AND COLUMN_NAME = 'workspace_quota_bytes'",
                    (self.mysql.database,),
                )
                if not cur.fetchone():
                    cur.execute(
                        "ALTER TABLE operators ADD COLUMN workspace_quota_bytes BIGINT NULL"
                    )

    def _migrate_operator_password_column(self) -> None:
        """Add account-login password_hash on DBs created before password auth."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'operators' "
                    "AND COLUMN_NAME = 'password_hash'",
                    (self.mysql.database,),
                )
                if not cur.fetchone():
                    cur.execute(
                        "ALTER TABLE operators ADD COLUMN password_hash VARCHAR(256) NULL"
                    )

    def _migrate_token_profile_json(self) -> None:
        """Persist client_profile on tokens so connection packs can be re-viewed."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'tokens' AND COLUMN_NAME = 'profile_json'",
                    (self.mysql.database,),
                )
                if not cur.fetchone():
                    cur.execute("ALTER TABLE tokens ADD COLUMN profile_json MEDIUMTEXT NULL")

    def _migrate_turns_usage_columns(self) -> None:
        """Add usage columns on existing DBs created before usage tracking."""
        cols = {
            "input_tokens": "BIGINT NULL",
            "output_tokens": "BIGINT NULL",
            "cache_read_tokens": "BIGINT NULL",
            "cache_creation_tokens": "BIGINT NULL",
            "total_cost_usd": "DOUBLE NULL",
            "model": "VARCHAR(128) NULL",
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
            "isolation_mode": "VARCHAR(32) NOT NULL DEFAULT 'os_user_sandbox'",
            "unix_user": "VARCHAR(128) NULL",
            "unix_uid": "BIGINT NULL",
            "unix_gid": "BIGINT NULL",
            "home_dir": "TEXT NULL",
            "credential_mode": "VARCHAR(32) NOT NULL DEFAULT 'inherit'",
            "lifecycle": "VARCHAR(32) NOT NULL DEFAULT 'active'",
            "created_unix": "TINYINT(1) NOT NULL DEFAULT 0",
            "updated_at": "VARCHAR(32) NULL",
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
                cur.execute(
                    "UPDATE operators SET isolation_mode = 'os_user_sandbox' "
                    "WHERE isolation_mode IS NULL OR isolation_mode <> 'os_user_sandbox'"
                )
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
        isolation_mode: str = "os_user_sandbox",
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
        if isolation_mode != "os_user_sandbox":
            raise ValueError("invalid isolation_mode")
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
                        "active, isolation_mode, unix_user, unix_uid, unix_gid, home_dir, "
                        "credential_mode, lifecycle, created_unix, workspace_quota_bytes) "
                        "VALUES(%s,%s,%s,%s,%s,1,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                        (
                            op_id,
                            name,
                            dn,
                            str(root),
                            created,
                            isolation_mode,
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
            isolation_mode,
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
    ) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        sets: list[str] = []
        vals: list[Any] = []
        if display_name is not None:
            sets.append("display_name = %s")
            vals.append(op.name)
        if workspace_quota_bytes is not UNCHANGED:
            if workspace_quota_bytes is None:
                quota: int | None = None
            else:
                quota = int(workspace_quota_bytes)
            sets.append("workspace_quota_bytes = %s")
            vals.append(quota)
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

    # --- account password (account-login mode) ---

    def set_operator_password(self, name_or_id: str, plaintext: str) -> bool:
        """Hash + store a new password for an operator. Never stores plaintext."""
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return False
        pw_hash = hash_password(plaintext)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE operators SET password_hash = %s, updated_at = %s WHERE id = %s",
                    (pw_hash, _now(), op.id),
                )
        return True

    def verify_operator_password(self, name: str, password: str) -> Operator | None:
        """Return the operator when the password matches and the account can log in.

        Account missing / password unset / disabled still costs one scrypt verify
        (dummy hash) so response timing does not leak which accounts exist.
        """
        op = self.get_operator_by_name(name)
        if not op:
            verify_password_hash(_DUMMY_PASSWORD_HASH, password)
            return None
        if not op.active or op.lifecycle not in ("active", "isolation_degraded"):
            verify_password_hash(_DUMMY_PASSWORD_HASH, password)
            return None
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT password_hash FROM operators WHERE id = %s", (op.id,)
                )
                row = cur.fetchone()
        stored = row.get("password_hash") if row else None
        if not stored or not verify_password_hash(str(stored), password):
            return None
        return op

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
                cur.execute(
                    "SELECT token_hash FROM tokens "
                    "WHERE operator_id = %s AND revoked_at IS NULL",
                    (op.id,),
                )
                rows = cur.fetchall()
                cur.execute(
                    "UPDATE tokens SET revoked_at = %s "
                    "WHERE operator_id = %s AND revoked_at IS NULL",
                    (_now(), op.id),
                )
        for r in rows:
            self._deny_token_hash(r["token_hash"])
        return self.get_operator(op.id)

    def delete_operator(self, name_or_id: str) -> Operator | None:
        """物理删除一个 operator 的全部数据行（usage/turns、sessions、workspaces、claims、tokens、operators）。

        调用方负责先停 runtime、再删 Linux 用户与 personal_root 目录。
        已签发未使用的 token 一并加入即时 deny 名单，防止行删除瞬间仍可认证。
        返回删除前的 Operator 行；不存在返回 None。
        """
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT token_hash FROM tokens WHERE operator_id = %s", (op.id,))
                hashes = [r["token_hash"] for r in cur.fetchall()]
                # 子表先删（tokens/sessions/claims 均带 FK → operators，sessions 还 FK → workspaces）。
                cur.execute("DELETE FROM turns WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM sessions WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM workspaces WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM claims WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM tokens WHERE operator_id = %s", (op.id,))
                cur.execute("DELETE FROM operators WHERE id = %s", (op.id,))
        for h in hashes:
            self._deny_token_hash(h)
        return op

    def set_operator_isolation(
        self,
        name_or_id: str,
        *,
        isolation_mode: str,
        unix_user: str | None,
        unix_uid: int | None,
        unix_gid: int | None,
        home_dir: str | None,
        created_unix: bool,
    ) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        if isolation_mode != "os_user_sandbox":
            raise ValueError("invalid isolation_mode")
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE operators SET isolation_mode = %s, unix_user = %s, unix_uid = %s, "
                    "unix_gid = %s, home_dir = %s, created_unix = %s, updated_at = %s "
                    "WHERE id = %s",
                    (
                        isolation_mode,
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
        return Operator(
            id=row["id"],
            name=row["name"],
            display_name=row["display_name"],
            personal_root=row["personal_root"],
            created_at=row["created_at"],
            active=bool(row["active"]),
            isolation_mode="os_user_sandbox",
            unix_user=row.get("unix_user"),
            unix_uid=row.get("unix_uid"),
            unix_gid=row.get("unix_gid"),
            home_dir=row.get("home_dir"),
            credential_mode=str(row.get("credential_mode") or "inherit"),
            lifecycle=str(row.get("lifecycle") or "active"),
            created_unix=bool(row.get("created_unix")),
            workspace_quota_bytes=quota,
        )

    def ensure_personal_root(self, op: Operator) -> Path:
        root = Path(op.personal_root)
        root.mkdir(parents=True, exist_ok=True)
        (root / "workspaces").mkdir(exist_ok=True)
        return root

    # --- tokens ---

    def issue_token(self, operator_name: str, label: str | None = None) -> tuple[str, str]:
        """Returns (token_id, plaintext_token). Call set_token_profile to store the pack."""
        op = self.get_operator_by_name(operator_name)
        if not op or not op.active:
            raise ValueError(f"unknown operator: {operator_name}")
        self.ensure_personal_root(op)
        plain = new_token()
        tid = new_id("tok_")
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO tokens(id, operator_id, token_hash, label, created_at) "
                    "VALUES(%s,%s,%s,%s,%s)",
                    (tid, op.id, hash_token(plain), label or "", _now()),
                )
        return tid, plain

    def set_token_profile(self, token_id: str, profile: dict[str, Any]) -> None:
        """Store flat client_profile JSON for re-view / re-download."""
        payload = json.dumps(profile, ensure_ascii=False)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE tokens SET profile_json = %s WHERE id = %s",
                    (payload, token_id),
                )

    def revoke_token(self, token_id: str) -> bool:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT token_hash FROM tokens WHERE id = %s AND revoked_at IS NULL",
                    (token_id,),
                )
                row = cur.fetchone()
                if not row:
                    return False
                cur.execute(
                    "UPDATE tokens SET revoked_at = %s WHERE id = %s AND revoked_at IS NULL",
                    (_now(), token_id),
                )
                ok = cur.rowcount > 0
        if ok:
            self._deny_token_hash(row["token_hash"])
        return ok

    def revoke_token_by_hash(self, plain: str) -> bool:
        h = hash_token(plain)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE tokens SET revoked_at = %s WHERE token_hash = %s AND revoked_at IS NULL",
                    (_now(), h),
                )
                ok = cur.rowcount > 0
        if ok:
            self._deny_token_hash(h)
        return ok

    def revoke_all_tokens(self, operator_name: str) -> int:
        op = self.get_operator_by_name(operator_name)
        if not op:
            return 0
        now = _now()
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT token_hash FROM tokens WHERE operator_id = %s AND revoked_at IS NULL",
                    (op.id,),
                )
                rows = cur.fetchall()
                cur.execute(
                    "UPDATE tokens SET revoked_at = %s WHERE operator_id = %s AND revoked_at IS NULL",
                    (now, op.id),
                )
                n = cur.rowcount
        for r in rows:
            self._deny_token_hash(r["token_hash"])
        return int(n or 0)

    def _deny_token_hash(self, token_hash: str) -> None:
        self._denied_hashes.add(token_hash)

    def clear_deny_cache(self) -> None:
        self._denied_hashes.clear()

    def list_tokens(self, operator_name: str | None = None) -> list[dict[str, Any]]:
        q = (
            "SELECT t.id, t.label, t.created_at, t.revoked_at, t.last_used_at, t.profile_json, "
            "o.name AS operator "
            "FROM tokens t JOIN operators o ON o.id = t.operator_id"
        )
        args: tuple = ()
        if operator_name:
            q += " WHERE o.name = %s"
            args = (operator_name,)
        q += " ORDER BY t.created_at DESC"
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(q, args)
                rows = cur.fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            raw = d.pop("profile_json", None)
            if raw:
                try:
                    d["client_profile"] = json.loads(raw) if isinstance(raw, str) else raw
                except (TypeError, json.JSONDecodeError):
                    d["client_profile"] = None
            else:
                d["client_profile"] = None
            out.append(d)
        return out

    def resolve_access_token(self, plain: str) -> AuthContext | None:
        h = hash_token(plain)
        if h in self._denied_hashes:
            return None
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT t.id AS token_id, t.revoked_at, o.id, o.name, o.display_name, "
                    "o.personal_root, o.created_at, o.active, o.isolation_mode, "
                    "o.unix_user, o.unix_uid, o.unix_gid, o.home_dir, o.credential_mode, "
                    "o.lifecycle, o.created_unix "
                    "FROM tokens t JOIN operators o ON o.id = t.operator_id "
                    "WHERE t.token_hash = %s",
                    (h,),
                )
                row = cur.fetchone()
                if not row:
                    return None
                if row["revoked_at"]:
                    self._denied_hashes.add(h)
                    return None
                # isolation_degraded operators may still authenticate (view own
                # files/sessions); new turns are blocked at the RPC/bridge guards.
                if not row["active"] or row["lifecycle"] not in ("active", "isolation_degraded"):
                    return None
                cur.execute(
                    "UPDATE tokens SET last_used_at = %s WHERE id = %s",
                    (_now(), row["token_id"]),
                )
        op = Operator(
            id=row["id"],
            name=row["name"],
            display_name=row["display_name"],
            personal_root=row["personal_root"],
            created_at=row["created_at"],
            active=bool(row["active"]),
            isolation_mode="os_user_sandbox",
            unix_user=row.get("unix_user"),
            unix_uid=row.get("unix_uid"),
            unix_gid=row.get("unix_gid"),
            home_dir=row.get("home_dir"),
            credential_mode=str(row.get("credential_mode") or "inherit"),
            lifecycle=str(row.get("lifecycle") or "active"),
            created_unix=bool(row.get("created_unix")),
        )
        return AuthContext(kind="operator", operator=op, token_id=row["token_id"])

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
            from .fs import chown_path_to_operator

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
        """Delete one operator's approvals, turns and sessions, preserving workspaces."""
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT id FROM sessions WHERE operator_id = %s", (operator.id,))
                session_ids = [row["id"] for row in cur.fetchall()]
                if not session_ids:
                    return {"approvals": 0, "turns": 0, "sessions": 0}
                placeholders = ",".join(["%s"] * len(session_ids))
                cur.execute(f"DELETE FROM approvals WHERE session_id IN ({placeholders})", session_ids)
                approvals = cur.rowcount
                cur.execute(f"DELETE FROM turns WHERE session_id IN ({placeholders})", session_ids)
                turns = cur.rowcount
                cur.execute(f"DELETE FROM sessions WHERE id IN ({placeholders})", session_ids)
                sessions = cur.rowcount
        return {"approvals": approvals, "turns": turns, "sessions": sessions}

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

    def create_session(
        self,
        operator: Operator,
        workspace: Workspace,
        title: str = "",
        engine: str = "claude",
    ) -> dict[str, Any]:
        if workspace.operator_id != operator.id:
            raise ValueError("workspace not owned by operator")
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

    def list_sessions_all(self, operator_name: str | None = None) -> list[dict[str, Any]]:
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
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(q, args)
                rows = cur.fetchall()
        return [dict(r) for r in rows]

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

    def create_turn(
        self, operator: Operator, session_id: str, input_text: str
    ) -> dict[str, Any]:
        sess = self.get_session(operator, session_id)
        if not sess:
            raise ValueError("session not found")
        tid = new_id("turn_")
        now = _now()
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO turns(id, session_id, operator_id, status, input_text, "
                    "output_text, error, created_at, finished_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (tid, session_id, operator.id, "running", input_text, "", None, now, None),
                )
                cur.execute(
                    "UPDATE sessions SET status = %s, updated_at = %s WHERE id = %s",
                    ("running", now, session_id),
                )
        return self.get_turn(operator, tid)  # type: ignore[return-value]

    def get_turn(self, operator: Operator, turn_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM turns WHERE id = %s AND operator_id = %s",
                    (turn_id, operator.id),
                )
                row = cur.fetchone()
        return dict(row) if row else None

    def finish_turn(
        self,
        turn_id: str,
        *,
        status: str,
        output_text: str = "",
        error: str | None = None,
        session_id: str | None = None,
        usage: dict[str, Any] | None = None,
        operator_id: str | None = None,
    ) -> None:
        now = _now()
        u = self._normalize_usage(usage)
        where = "WHERE id = %s"
        args: list[Any] = [turn_id]
        if operator_id is not None:
            where += " AND operator_id = %s"
            args.append(operator_id)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE turns SET status = %s, output_text = %s, error = %s, finished_at = %s, "
                    "input_tokens = %s, output_tokens = %s, cache_read_tokens = %s, "
                    "cache_creation_tokens = %s, total_cost_usd = %s, model = %s "
                    + where,
                    (
                        status,
                        output_text,
                        error,
                        now,
                        u["input_tokens"],
                        u["output_tokens"],
                        u["cache_read_tokens"],
                        u["cache_creation_tokens"],
                        u["total_cost_usd"],
                        u["model"],
                        *args,
                    ),
                )
                if session_id:
                    sess_status = "idle" if status in ("done", "error", "interrupted") else status
                    sess_where = "WHERE id = %s"
                    sess_args: list[Any] = [sess_status, now, session_id]
                    if operator_id is not None:
                        sess_where += " AND operator_id = %s"
                        sess_args.append(operator_id)
                    cur.execute(
                        f"UPDATE sessions SET status = %s, updated_at = %s {sess_where}",
                        tuple(sess_args),
                    )

    @staticmethod
    def _normalize_usage(usage: dict[str, Any] | None) -> dict[str, Any]:
        """Extract persistable fields from runtime done-payload usage summary."""
        out: dict[str, Any] = {
            "input_tokens": None,
            "output_tokens": None,
            "cache_read_tokens": None,
            "cache_creation_tokens": None,
            "total_cost_usd": None,
            "model": None,
        }
        if not usage or not isinstance(usage, dict):
            return out

        def _num(v: Any) -> int | None:
            if isinstance(v, bool):
                return None
            if isinstance(v, (int, float)):
                return int(v)
            return None

        def _float(v: Any) -> float | None:
            if isinstance(v, bool):
                return None
            if isinstance(v, (int, float)):
                return float(v)
            return None

        inner = usage.get("usage") if isinstance(usage.get("usage"), dict) else usage
        if not isinstance(inner, dict):
            inner = {}
        out["input_tokens"] = _num(inner.get("input_tokens")) or _num(inner.get("inputTokens"))
        out["output_tokens"] = _num(inner.get("output_tokens")) or _num(inner.get("outputTokens"))
        out["cache_read_tokens"] = _num(inner.get("cache_read_input_tokens")) or _num(
            inner.get("cacheReadInputTokens")
        )
        out["cache_creation_tokens"] = _num(inner.get("cache_creation_input_tokens")) or _num(
            inner.get("cacheCreationInputTokens")
        )
        out["total_cost_usd"] = _float(usage.get("total_cost_usd"))
        if out["total_cost_usd"] is None:
            out["total_cost_usd"] = _float(usage.get("totalCostUsd"))

        model = usage.get("model")
        if not model and isinstance(usage.get("model_usage"), dict):
            # pick first model key if present
            keys = list(usage["model_usage"].keys())
            if keys:
                model = keys[0]
        if not model and isinstance(usage.get("modelUsage"), dict):
            keys = list(usage["modelUsage"].keys())
            if keys:
                model = keys[0]
        if isinstance(model, str) and model.strip():
            out["model"] = model.strip()[:128]
        return out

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
        source: str = "cc-mgr",
        desktop_session_id: str | None = None,
        resume_id: str | None = None,
    ) -> dict[str, Any]:
        """Record one product turn's model usage for an operator (cc-mgr path).

        Creates a lightweight turns row so admin aggregation keeps working even when
        chat does not go through legacy turn_start/finish_turn.

        When a real Claude ``resume_id`` (SDK session uuid) is provided, persist it on
        the bound AWB session so admin can show the true Claude session.
        """
        from .runtime_claude import normalize_claude_resume_id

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
            desktop_title = desktop_session_id[:48]
            for s in self.list_sessions(operator):
                title = str(s.get("title") or "")
                if title == desktop_title or title == desktop_session_id:
                    sess_id = s["id"]
                    break

        if not sess_id:
            title = "usage"
            if desktop_session_id:
                title = f"usage:{desktop_session_id[:48]}"
            # Reuse open usage session for this desktop id when possible
            if desktop_session_id:
                for s in self.list_sessions(operator):
                    if str(s.get("title") or "") == title:
                        sess_id = s["id"]
                        break
            if not sess_id:
                sess = self.create_session(operator, ws, title=title, engine=source or "cc-mgr")
                sess_id = sess["id"]

        claude_resume = normalize_claude_resume_id(resume_id)
        if claude_resume and sess_id:
            # Keep admin / compact aligned with the live Claude transcript.
            prev = None
            bound = self.get_session(operator, sess_id)
            if bound:
                prev = normalize_claude_resume_id(bound.get("resume_id"))
            if prev != claude_resume:
                self.update_session(sess_id, resume_id=claude_resume)

        tid = new_id("turn_")
        now = _now()
        note = f"[usage_report source={source}]"
        if desktop_session_id:
            note += f" desktop_session={desktop_session_id}"
        if claude_resume:
            note += f" claude_session={claude_resume}"
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO turns(id, session_id, operator_id, status, input_text, "
                    "output_text, error, created_at, finished_at, input_tokens, output_tokens, "
                    "cache_read_tokens, cache_creation_tokens, total_cost_usd, model) "
                    "VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (
                        tid,
                        sess_id,
                        operator.id,
                        "done",
                        note,
                        "",
                        None,
                        now,
                        now,
                        int(input_tokens or 0),
                        int(output_tokens or 0),
                        int(cache_read_tokens or 0),
                        int(cache_creation_tokens or 0),
                        float(total_cost_usd) if total_cost_usd is not None else None,
                        (model or None),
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
            "resume_id": claude_resume,
            "created_at": now,
        }

    def operator_usage(
        self,
        operator_name: str,
        *,
        days: int = 30,
        recent_limit: int = 20,
    ) -> dict[str, Any] | None:
        """Per-operator model token usage: totals + daily series + recent turns."""
        op = self.get_operator_by_name(operator_name)
        if not op:
            return None
        days = max(1, min(int(days), 280))
        recent_limit = max(1, min(int(recent_limit), 100))
        since = _days_ago_iso(days)
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions, "
                    "SUM(CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
                    "OR total_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS turns_with_usage "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s",
                    (op.id, since),
                )
                totals = dict(cur.fetchone() or {})
                cur.execute(
                    "SELECT LEFT(created_at, 10) AS day, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s "
                    "GROUP BY LEFT(created_at, 10) ORDER BY day",
                    (op.id, since),
                )
                daily_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    "SELECT LEFT(created_at, 10) AS day, "
                    "COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s "
                    "GROUP BY LEFT(created_at, 10), COALESCE(NULLIF(model, ''), 'unknown') "
                    "ORDER BY day, model",
                    (op.id, since),
                )
                daily_model_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    "SELECT COALESCE(NULLIF(model, ''), 'unknown') AS model, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns "
                    "FROM turns WHERE operator_id = %s AND created_at >= %s "
                    "GROUP BY COALESCE(NULLIF(model, ''), 'unknown') "
                    "ORDER BY (COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0)) DESC",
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
            row = day_map.get(d) or {
                "day": d,
                "input_tokens": 0,
                "output_tokens": 0,
                "total_cost_usd": 0,
                "turns": 0,
            }
            series.append(
                {
                    "day": d,
                    "input_tokens": int(row.get("input_tokens") or 0),
                    "output_tokens": int(row.get("output_tokens") or 0),
                    "total_tokens": int(row.get("input_tokens") or 0)
                    + int(row.get("output_tokens") or 0),
                    "total_cost_usd": float(row.get("total_cost_usd") or 0),
                    "turns": int(row.get("turns") or 0),
                    "sessions": int(row.get("sessions") or 0),
                }
            )

        def _i(v: Any) -> int:
            try:
                return int(v or 0)
            except (TypeError, ValueError):
                return 0

        tin = _i(totals.get("input_tokens"))
        tout = _i(totals.get("output_tokens"))
        models = [
            {
                "model": str(r.get("model") or "unknown"),
                "input_tokens": _i(r.get("input_tokens")),
                "output_tokens": _i(r.get("output_tokens")),
                "total_tokens": _i(r.get("input_tokens")) + _i(r.get("output_tokens")),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": _i(r.get("turns")),
            }
            for r in model_rows
        ]
        daily_by_model = [
            {
                "day": str(r.get("day") or ""),
                "model": str(r.get("model") or "unknown"),
                "input_tokens": _i(r.get("input_tokens")),
                "output_tokens": _i(r.get("output_tokens")),
                "total_tokens": _i(r.get("input_tokens")) + _i(r.get("output_tokens")),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": _i(r.get("turns")),
            }
            for r in daily_model_rows
            if r.get("day")
        ]
        return {
            "operator": op.name,
            "days": days,
            "since": since,
            "totals": {
                "input_tokens": tin,
                "output_tokens": tout,
                "total_tokens": tin + tout,
                "cache_read_tokens": _i(totals.get("cache_read_tokens")),
                "cache_creation_tokens": _i(totals.get("cache_creation_tokens")),
                "total_cost_usd": float(totals.get("total_cost_usd") or 0),
                "turns": _i(totals.get("turns")),
                "turns_with_usage": _i(totals.get("turns_with_usage")),
                "sessions": _i(totals.get("sessions")),
            },
            "daily": series,
            "daily_by_model": daily_by_model,
            "models": models,
            "recent_turns": recent,
        }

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
        bucket = "LEFT(t.created_at, 13)" if hourly else "LEFT(t.created_at, 10)"
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions, "
                    "COUNT(DISTINCT operator_id) AS operators, "
                    "SUM(CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
                    "OR total_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS turns_with_usage "
                    "FROM turns WHERE created_at >= %s AND created_at < %s",
                    (since, until),
                )
                totals = dict(cur.fetchone() or {})
                cur.execute(
                    f"SELECT {bucket} AS day, "
                    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns, "
                    "COUNT(DISTINCT session_id) AS sessions "
                    "FROM turns t WHERE t.created_at >= %s AND t.created_at < %s "
                    f"GROUP BY {bucket} ORDER BY day",
                    (since, until),
                )
                daily_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    "SELECT COALESCE(NULLIF(t.model, ''), 'unknown') AS model, "
                    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns "
                    "FROM turns t WHERE t.created_at >= %s AND t.created_at < %s "
                    "GROUP BY COALESCE(NULLIF(t.model, ''), 'unknown') "
                    "ORDER BY (COALESCE(SUM(t.input_tokens),0) + COALESCE(SUM(t.output_tokens),0)) DESC",
                    (since, until),
                )
                model_rows = [dict(r) for r in cur.fetchall()]
                cur.execute(
                    f"SELECT COALESCE(o.name, CONCAT('op#', t.operator_id)) AS operator, "
                    "t.operator_id, "
                    f"{bucket} AS day, "
                    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
                    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
                    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
                    "COUNT(*) AS turns "
                    "FROM turns t LEFT JOIN operators o ON o.id = t.operator_id "
                    "WHERE t.created_at >= %s AND t.created_at < %s "
                    f"GROUP BY t.operator_id, {bucket} "
                    "ORDER BY operator, day",
                    (since, until),
                )
                op_day_rows = [dict(r) for r in cur.fetchall()]

        def _i(v: Any) -> int:
            try:
                return int(v or 0)
            except (TypeError, ValueError):
                return 0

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
                        "input_tokens": _i(row.get("input_tokens")),
                        "output_tokens": _i(row.get("output_tokens")),
                        "total_tokens": _i(row.get("input_tokens")) + _i(row.get("output_tokens")),
                        "total_cost_usd": float(row.get("total_cost_usd") or 0),
                        "turns": _i(row.get("turns")),
                        "sessions": _i(row.get("sessions")),
                    }
                )
        else:
            for i in range(days - 1, -1, -1):
                d = (end - timedelta(days=i)).isoformat()
                row = day_map.get(d) or {}
                daily.append(
                    {
                        "day": d,
                        "input_tokens": _i(row.get("input_tokens")),
                        "output_tokens": _i(row.get("output_tokens")),
                        "total_tokens": _i(row.get("input_tokens")) + _i(row.get("output_tokens")),
                        "total_cost_usd": float(row.get("total_cost_usd") or 0),
                        "turns": _i(row.get("turns")),
                        "sessions": _i(row.get("sessions")),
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
                    "total_tokens": 0,
                    "total_cost_usd": 0.0,
                    "turns": 0,
                    "daily": [],
                }
            entry = op_map[name]
            entry["input_tokens"] += _i(r.get("input_tokens"))
            entry["output_tokens"] += _i(r.get("output_tokens"))
            entry["total_tokens"] += _i(r.get("input_tokens")) + _i(r.get("output_tokens"))
            entry["total_cost_usd"] += float(r.get("total_cost_usd") or 0)
            entry["turns"] += _i(r.get("turns"))
            entry["daily"].append(
                {
                    "day": str(r.get("day") or ""),
                    "total_tokens": _i(r.get("input_tokens")) + _i(r.get("output_tokens")),
                    "total_cost_usd": float(r.get("total_cost_usd") or 0),
                }
            )
        per_operator = sorted(
            op_map.values(), key=lambda e: e["total_tokens"], reverse=True
        )

        models = [
            {
                "model": str(r.get("model") or "unknown"),
                "input_tokens": _i(r.get("input_tokens")),
                "output_tokens": _i(r.get("output_tokens")),
                "total_tokens": _i(r.get("input_tokens")) + _i(r.get("output_tokens")),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": _i(r.get("turns")),
            }
            for r in model_rows
        ]

        tin = _i(totals.get("input_tokens"))
        tout = _i(totals.get("output_tokens"))
        return {
            "days": days,
            "since": since,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "granularity": "hour" if hourly else "day",
            "totals": {
                "input_tokens": tin,
                "output_tokens": tout,
                "total_tokens": tin + tout,
                "cache_read_tokens": _i(totals.get("cache_read_tokens")),
                "cache_creation_tokens": _i(totals.get("cache_creation_tokens")),
                "total_cost_usd": float(totals.get("total_cost_usd") or 0),
                "turns": _i(totals.get("turns")),
                "turns_with_usage": _i(totals.get("turns_with_usage")),
                "sessions": _i(totals.get("sessions")),
                "operators": _i(totals.get("operators")),
            },
            "daily": daily,
            "models": models,
            "per_operator": per_operator,
        }

    def create_approval(
        self,
        turn_id: str,
        session_id: str,
        tool_name: str,
        detail: str = "",
    ) -> dict[str, Any]:
        aid = new_id("appr_")
        now = _now()
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO approvals(id, turn_id, session_id, tool_name, detail, "
                    "status, created_at, resolved_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s)",
                    (aid, turn_id, session_id, tool_name, detail, "pending", now, None),
                )
                cur.execute("SELECT * FROM approvals WHERE id = %s", (aid,))
                row = cur.fetchone()
        return dict(row)

    def get_approval(self, approval_id: str, operator: Operator) -> dict[str, Any] | None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT a.* FROM approvals a "
                    "JOIN sessions s ON s.id = a.session_id "
                    "WHERE a.id = %s AND s.operator_id = %s",
                    (approval_id, operator.id),
                )
                row = cur.fetchone()
        return dict(row) if row else None

    def resolve_approval(
        self, approval_id: str, operator: Operator, decision: str
    ) -> dict[str, Any] | None:
        if decision not in ("approve", "deny"):
            raise ValueError("decision must be approve|deny")
        ap = self.get_approval(approval_id, operator)
        if not ap:
            return None
        if ap["status"] != "pending":
            raise ValueError("approval already resolved")
        status = "approved" if decision == "approve" else "denied"
        now = _now()
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE approvals SET status = %s, resolved_at = %s WHERE id = %s",
                    (status, now, approval_id),
                )
        return self.get_approval(approval_id, operator)

    def list_pending_approvals_for_turn(self, turn_id: str) -> list[dict[str, Any]]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM approvals WHERE turn_id = %s AND status = 'pending' "
                    "ORDER BY created_at",
                    (turn_id,),
                )
                rows = cur.fetchall()
        return [dict(r) for r in rows]

    # --- claims (one-time connection packs) ---

    def create_claim(
        self,
        *,
        operator: Operator,
        token_id: str | None,
        payload: dict[str, Any],
        ttl_hours: int = 72,
        label: str = "",
    ) -> tuple[str, str, dict[str, Any]]:
        """Returns (claim_id, plaintext_code, meta). Payload stored until redeem."""
        code = new_claim_code()
        cid = new_id("clm_")
        created = _now()
        expires_at = (
            datetime.now(_TZ) + timedelta(hours=max(1, int(ttl_hours)))
        ).isoformat(timespec="seconds")
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO claims(id, code_hash, operator_id, token_id, label, "
                    "payload_json, expires_at, redeemed_at, revoked_at, created_at) "
                    "VALUES(%s,%s,%s,%s,%s,%s,%s,NULL,NULL,%s)",
                    (
                        cid,
                        hash_token(code),
                        operator.id,
                        token_id,
                        label or "",
                        json.dumps(payload, ensure_ascii=False),
                        expires_at,
                        created,
                    ),
                )
        meta = {
            "id": cid,
            "operator": operator.name,
            "token_id": token_id,
            "label": label or "",
            "expires_at": expires_at,
            "created_at": created,
            "redeemed_at": None,
            "revoked_at": None,
        }
        return cid, code, meta

    def list_claims(self, operator_name: str | None = None) -> list[dict[str, Any]]:
        q = (
            "SELECT c.id, c.token_id, c.label, c.expires_at, c.redeemed_at, c.revoked_at, "
            "c.created_at, o.name AS operator, "
            "(c.payload_json IS NOT NULL) AS has_payload "
            "FROM claims c JOIN operators o ON o.id = c.operator_id"
        )
        args: tuple = ()
        if operator_name:
            q += " WHERE o.name = %s"
            args = (operator_name,)
        q += " ORDER BY c.created_at DESC"
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(q, args)
                rows = cur.fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["has_payload"] = bool(d.get("has_payload"))
            out.append(d)
        return out

    def revoke_claim(self, claim_id: str) -> bool:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE claims SET revoked_at = %s, payload_json = NULL "
                    "WHERE id = %s AND revoked_at IS NULL AND redeemed_at IS NULL",
                    (_now(), claim_id),
                )
                return cur.rowcount > 0

    def redeem_claim(self, plain_code: str) -> dict[str, Any] | None:
        """One-shot redeem. Returns payload dict or None if invalid/used/expired."""
        h = hash_token(plain_code.strip())
        now = _now()
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT c.*, o.name AS operator_name, o.display_name "
                    "FROM claims c JOIN operators o ON o.id = c.operator_id "
                    "WHERE c.code_hash = %s",
                    (h,),
                )
                row = cur.fetchone()
                if not row:
                    return None
                if row["revoked_at"] or row["redeemed_at"] or not row["payload_json"]:
                    return None
                if row["expires_at"] < now:
                    cur.execute(
                        "UPDATE claims SET payload_json = NULL WHERE id = %s",
                        (row["id"],),
                    )
                    return None
                try:
                    payload = json.loads(row["payload_json"])
                except json.JSONDecodeError:
                    return None
                cur.execute(
                    "UPDATE claims SET redeemed_at = %s, payload_json = NULL WHERE id = %s "
                    "AND redeemed_at IS NULL AND revoked_at IS NULL",
                    (now, row["id"]),
                )
                if cur.rowcount <= 0:
                    return None
        return payload if isinstance(payload, dict) else None

    # --- stats ---

    def admin_stats(self) -> dict[str, Any]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT COUNT(*) AS n FROM operators")
                op_total = int(cur.fetchone()["n"])
                cur.execute("SELECT COUNT(*) AS n FROM operators WHERE active = 1")
                op_active = int(cur.fetchone()["n"])
                cur.execute("SELECT COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL")
                tok_active = int(cur.fetchone()["n"])
                cur.execute("SELECT COUNT(*) AS n FROM tokens WHERE revoked_at IS NOT NULL")
                tok_revoked = int(cur.fetchone()["n"])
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
                    "SELECT COUNT(*) AS n FROM turns WHERE created_at >= %s", (since,)
                )
                turns_24h = int(cur.fetchone()["n"])
                cur.execute(
                    "SELECT COUNT(*) AS n FROM claims WHERE redeemed_at IS NULL "
                    "AND revoked_at IS NULL AND payload_json IS NOT NULL AND expires_at >= %s",
                    (_now(),),
                )
                claims_open = int(cur.fetchone()["n"])
        return {
            "operators_total": op_total,
            "operators_active": op_active,
            "tokens_active": tok_active,
            "tokens_revoked": tok_revoked,
            "workspaces_total": ws_total,
            "sessions_total": sess_total,
            "sessions_running": sess_running,
            "turns_24h": turns_24h,
            "claims_open": claims_open,
        }

    def operator_counts(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT o.id, o.name, o.display_name, o.personal_root, o.created_at, o.active,
                      o.isolation_mode, o.unix_user, o.unix_uid, o.unix_gid, o.home_dir,
                      o.lifecycle, o.credential_mode, o.created_unix,
                      (SELECT COUNT(*) FROM tokens t
                         WHERE t.operator_id = o.id AND t.revoked_at IS NULL) AS tokens_active,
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
            d["isolation_mode"] = "os_user_sandbox"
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
            "approvals",
            "turns",
            "sessions",
            "claims",
            "tokens",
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
        self.clear_deny_cache()
