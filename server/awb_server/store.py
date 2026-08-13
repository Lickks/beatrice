from __future__ import annotations

import hashlib
import secrets
import sqlite3
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_token() -> str:
    # awb_ prefix helps grepping / accidental paste detection
    return "awb_" + secrets.token_urlsafe(32)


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
    def __init__(self, db_path: Path, operators_root: Path) -> None:
        self.db_path = Path(db_path)
        self.operators_root = Path(operators_root)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.operators_root.mkdir(parents=True, exist_ok=True)
        # Instant revoke denylist (hash → rejected without relying on stale reads)
        self._denied_hashes: set[str] = set()
        self._init_schema()

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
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
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS operators (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL UNIQUE,
                    display_name TEXT NOT NULL,
                    personal_root TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    active INTEGER NOT NULL DEFAULT 1
                );

                CREATE TABLE IF NOT EXISTS tokens (
                    id TEXT PRIMARY KEY,
                    operator_id TEXT NOT NULL REFERENCES operators(id),
                    token_hash TEXT NOT NULL UNIQUE,
                    label TEXT,
                    created_at TEXT NOT NULL,
                    revoked_at TEXT,
                    last_used_at TEXT
                );

                CREATE TABLE IF NOT EXISTS workspaces (
                    id TEXT PRIMARY KEY,
                    operator_id TEXT NOT NULL REFERENCES operators(id),
                    name TEXT NOT NULL,
                    path TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(operator_id, name)
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    operator_id TEXT NOT NULL REFERENCES operators(id),
                    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
                    title TEXT NOT NULL DEFAULT '',
                    engine TEXT NOT NULL DEFAULT 'claude',
                    resume_id TEXT,
                    status TEXT NOT NULL DEFAULT 'idle',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS turns (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions(id),
                    operator_id TEXT NOT NULL REFERENCES operators(id),
                    status TEXT NOT NULL,
                    input_text TEXT NOT NULL,
                    output_text TEXT NOT NULL DEFAULT '',
                    error TEXT,
                    created_at TEXT NOT NULL,
                    finished_at TEXT
                );

                CREATE TABLE IF NOT EXISTS approvals (
                    id TEXT PRIMARY KEY,
                    turn_id TEXT NOT NULL REFERENCES turns(id),
                    session_id TEXT NOT NULL REFERENCES sessions(id),
                    tool_name TEXT NOT NULL,
                    detail TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'pending',
                    created_at TEXT NOT NULL,
                    resolved_at TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(token_hash);
                CREATE INDEX IF NOT EXISTS idx_ws_op ON workspaces(operator_id);
                CREATE INDEX IF NOT EXISTS idx_sess_op ON sessions(operator_id);
                CREATE INDEX IF NOT EXISTS idx_turn_sess ON turns(session_id);
                """
            )

    # --- operators ---

    def create_operator(self, name: str, display_name: str | None = None) -> Operator:
        name = name.strip()
        if not name or "/" in name or "\\" in name or ".." in name:
            raise ValueError("invalid operator name")
        op_id = new_id("op_")
        root = (self.operators_root / name).resolve()
        root.mkdir(parents=True, exist_ok=True)
        (root / "workspaces").mkdir(exist_ok=True)
        dn = (display_name or name).strip() or name
        created = _now()
        with self._conn() as conn:
            try:
                conn.execute(
                    "INSERT INTO operators(id, name, display_name, personal_root, created_at, active) "
                    "VALUES(?,?,?,?,?,1)",
                    (op_id, name, dn, str(root), created),
                )
            except sqlite3.IntegrityError as e:
                raise ValueError(f"operator already exists: {name}") from e
        return Operator(op_id, name, dn, str(root), created, True)

    def get_operator_by_name(self, name: str) -> Operator | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM operators WHERE name = ?", (name,)
            ).fetchone()
        return self._row_operator(row) if row else None

    def get_operator(self, op_id: str) -> Operator | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM operators WHERE id = ?", (op_id,)
            ).fetchone()
        return self._row_operator(row) if row else None

    def list_operators(self) -> list[Operator]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM operators ORDER BY name"
            ).fetchall()
        return [self._row_operator(r) for r in rows]

    @staticmethod
    def _row_operator(row: sqlite3.Row) -> Operator:
        return Operator(
            id=row["id"],
            name=row["name"],
            display_name=row["display_name"],
            personal_root=row["personal_root"],
            created_at=row["created_at"],
            active=bool(row["active"]),
        )

    def ensure_personal_root(self, op: Operator) -> Path:
        root = Path(op.personal_root)
        root.mkdir(parents=True, exist_ok=True)
        (root / "workspaces").mkdir(exist_ok=True)
        return root

    # --- tokens ---

    def issue_token(self, operator_name: str, label: str | None = None) -> tuple[str, str]:
        """Returns (token_id, plaintext_token). Plaintext shown once."""
        op = self.get_operator_by_name(operator_name)
        if not op or not op.active:
            raise ValueError(f"unknown operator: {operator_name}")
        self.ensure_personal_root(op)
        plain = new_token()
        tid = new_id("tok_")
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO tokens(id, operator_id, token_hash, label, created_at) "
                "VALUES(?,?,?,?,?)",
                (tid, op.id, hash_token(plain), label or "", _now()),
            )
        return tid, plain

    def revoke_token(self, token_id: str) -> bool:
        # Load hash first so we can mark denylist for immediate rejection
        # even if a concurrent request already resolved the row.
        with self._conn() as conn:
            row = conn.execute(
                "SELECT token_hash FROM tokens WHERE id = ? AND revoked_at IS NULL",
                (token_id,),
            ).fetchone()
            if not row:
                return False
            cur = conn.execute(
                "UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
                (_now(), token_id),
            )
            ok = cur.rowcount > 0
        if ok:
            self._deny_token_hash(row["token_hash"])
        return ok

    def revoke_token_by_hash(self, plain: str) -> bool:
        h = hash_token(plain)
        with self._conn() as conn:
            cur = conn.execute(
                "UPDATE tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
                (_now(), h),
            )
            ok = cur.rowcount > 0
        if ok:
            self._deny_token_hash(h)
        return ok

    def _deny_token_hash(self, token_hash: str) -> None:
        self._denied_hashes.add(token_hash)

    def clear_deny_cache(self) -> None:
        self._denied_hashes.clear()

    def list_tokens(self, operator_name: str | None = None) -> list[dict[str, Any]]:
        q = (
            "SELECT t.id, t.label, t.created_at, t.revoked_at, t.last_used_at, o.name AS operator "
            "FROM tokens t JOIN operators o ON o.id = t.operator_id"
        )
        args: tuple = ()
        if operator_name:
            q += " WHERE o.name = ?"
            args = (operator_name,)
        q += " ORDER BY t.created_at DESC"
        with self._conn() as conn:
            rows = conn.execute(q, args).fetchall()
        return [dict(r) for r in rows]

    def resolve_access_token(self, plain: str) -> AuthContext | None:
        h = hash_token(plain)
        if h in self._denied_hashes:
            return None
        with self._conn() as conn:
            row = conn.execute(
                "SELECT t.id AS token_id, t.revoked_at, o.* "
                "FROM tokens t JOIN operators o ON o.id = t.operator_id "
                "WHERE t.token_hash = ?",
                (h,),
            ).fetchone()
            if not row:
                return None
            if row["revoked_at"]:
                self._denied_hashes.add(h)
                return None
            if not row["active"]:
                return None
            conn.execute(
                "UPDATE tokens SET last_used_at = ? WHERE id = ?",
                (_now(), row["token_id"]),
            )
        op = Operator(
            id=row["id"],
            name=row["name"],
            display_name=row["display_name"],
            personal_root=row["personal_root"],
            created_at=row["created_at"],
            active=bool(row["active"]),
        )
        return AuthContext(kind="operator", operator=op, token_id=row["token_id"])

    # --- workspaces ---

    def create_workspace(self, operator: Operator, name: str) -> Workspace:
        name = name.strip()
        if not name or "/" in name or "\\" in name or ".." in name or name in (".",):
            raise ValueError("invalid workspace name")
        root = self.ensure_personal_root(operator)
        ws_path = (root / "workspaces" / name).resolve()
        # must stay under personal root
        try:
            ws_path.relative_to(root)
        except ValueError as e:
            raise ValueError("workspace path escapes personal root") from e
        ws_path.mkdir(parents=True, exist_ok=True)
        ws_id = new_id("ws_")
        created = _now()
        with self._conn() as conn:
            try:
                conn.execute(
                    "INSERT INTO workspaces(id, operator_id, name, path, created_at) "
                    "VALUES(?,?,?,?,?)",
                    (ws_id, operator.id, name, str(ws_path), created),
                )
            except sqlite3.IntegrityError as e:
                raise ValueError(f"workspace already exists: {name}") from e
        return Workspace(ws_id, operator.id, name, str(ws_path), created)

    def list_workspaces(self, operator: Operator) -> list[Workspace]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM workspaces WHERE operator_id = ? ORDER BY name",
                (operator.id,),
            ).fetchall()
        return [
            Workspace(r["id"], r["operator_id"], r["name"], r["path"], r["created_at"])
            for r in rows
        ]

    def get_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM workspaces WHERE operator_id = ? AND (name = ? OR id = ?)",
                (operator.id, name_or_id, name_or_id),
            ).fetchone()
        if not row:
            return None
        return Workspace(
            row["id"], row["operator_id"], row["name"], row["path"], row["created_at"]
        )

    def get_workspace_by_id(self, workspace_id: str) -> Workspace | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM workspaces WHERE id = ?", (workspace_id,)
            ).fetchone()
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
            conn.execute(
                "INSERT INTO sessions(id, operator_id, workspace_id, title, engine, "
                "resume_id, status, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (sid, operator.id, workspace.id, title or "", engine, None, "idle", now, now),
            )
        return self.get_session(operator, sid)  # type: ignore[return-value]

    def list_sessions(self, operator: Operator) -> list[dict[str, Any]]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT s.*, w.name AS workspace_name, w.path AS workspace_path "
                "FROM sessions s JOIN workspaces w ON w.id = s.workspace_id "
                "WHERE s.operator_id = ? ORDER BY s.updated_at DESC",
                (operator.id,),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_session(self, operator: Operator, session_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT s.*, w.name AS workspace_name, w.path AS workspace_path "
                "FROM sessions s JOIN workspaces w ON w.id = s.workspace_id "
                "WHERE s.operator_id = ? AND s.id = ?",
                (operator.id, session_id),
            ).fetchone()
        return dict(row) if row else None

    def update_session(
        self,
        session_id: str,
        *,
        resume_id: str | None = None,
        status: str | None = None,
        title: str | None = None,
    ) -> None:
        fields: list[str] = ["updated_at = ?"]
        args: list[Any] = [_now()]
        if resume_id is not None:
            fields.append("resume_id = ?")
            args.append(resume_id)
        if status is not None:
            fields.append("status = ?")
            args.append(status)
        if title is not None:
            fields.append("title = ?")
            args.append(title)
        args.append(session_id)
        with self._conn() as conn:
            conn.execute(
                f"UPDATE sessions SET {', '.join(fields)} WHERE id = ?",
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
            conn.execute(
                "INSERT INTO turns(id, session_id, operator_id, status, input_text, "
                "output_text, error, created_at, finished_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (tid, session_id, operator.id, "running", input_text, "", None, now, None),
            )
            conn.execute(
                "UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?",
                ("running", now, session_id),
            )
        return self.get_turn(operator, tid)  # type: ignore[return-value]

    def get_turn(self, operator: Operator, turn_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM turns WHERE id = ? AND operator_id = ?",
                (turn_id, operator.id),
            ).fetchone()
        return dict(row) if row else None

    def finish_turn(
        self,
        turn_id: str,
        *,
        status: str,
        output_text: str = "",
        error: str | None = None,
        session_id: str | None = None,
    ) -> None:
        now = _now()
        with self._conn() as conn:
            conn.execute(
                "UPDATE turns SET status = ?, output_text = ?, error = ?, finished_at = ? "
                "WHERE id = ?",
                (status, output_text, error, now, turn_id),
            )
            if session_id:
                sess_status = "idle" if status in ("done", "error", "interrupted") else status
                conn.execute(
                    "UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?",
                    (sess_status, now, session_id),
                )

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
            conn.execute(
                "INSERT INTO approvals(id, turn_id, session_id, tool_name, detail, "
                "status, created_at, resolved_at) VALUES(?,?,?,?,?,?,?,?)",
                (aid, turn_id, session_id, tool_name, detail, "pending", now, None),
            )
            row = conn.execute("SELECT * FROM approvals WHERE id = ?", (aid,)).fetchone()
        return dict(row)

    def get_approval(self, approval_id: str, operator: Operator) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT a.* FROM approvals a "
                "JOIN sessions s ON s.id = a.session_id "
                "WHERE a.id = ? AND s.operator_id = ?",
                (approval_id, operator.id),
            ).fetchone()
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
            conn.execute(
                "UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ?",
                (status, now, approval_id),
            )
        return self.get_approval(approval_id, operator)
