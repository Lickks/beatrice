"""用户跨节点迁移：预检、阶段机、翻归属时序、失败回滚方向。

编排与传输分开，所以这里用假 transport 就能把「先搬完再翻归属」「翻之前失败清目标、
翻之后失败翻回源」这些时序全部覆盖，不必起真节点。行导入导出那半边在
``test_operator_transfer.py``。

L1 层：真 ControlStore（SQLite 内存库）+ 真 ControlPlaneService，只有 transport 是假的。
"""

from __future__ import annotations

from pathlib import Path
from threading import Event, Thread
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import StaticPool

from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_cp.control_store import ConflictError, ControlStore, SCHEMA_VERSION
from awb_cp.operator_migration import MIGRATION_PROTOCOL, MigrationError, _verify_counts, build_plan, run_migration
from awb_cp.service import ControlPlaneError, ControlPlaneService


def _store() -> ControlStore:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _fk(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    return ControlStore(engine=engine)


def _service(transport: Any, *, data_dir: Path) -> ControlPlaneService:
    settings = Settings()
    settings.data_dir = str(data_dir)
    settings.admin_token = "admin"
    signer = NodeTokenSigner(Ed25519PrivateKey.generate())
    service = ControlPlaneService(_store(), signer, settings)
    service.migration_transport = transport
    return service


class FakeTransport:
    """记录调用顺序的假传输；可注入各阶段失败。

    ``need_bytes`` 是每一轮比对出要传的字节数，按轮次取；不够长就当 0。
    """

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.operators_root = "/data"
        self.fail_on: str = ""
        self.rows = {
            "workspaces": 1,
            "sessions": 2,
        }
        self.free_bytes: int | None = 100 * 1024**3
        self.free_entries: int | None = 50_000
        self.entries = 10
        self.user_bytes = 1024**3
        self.protocol = MIGRATION_PROTOCOL
        self.files = 9
        self.manifest_bytes = 0
        self.committed_files = 9
        self.need_bytes: list[int] = []
        self.during_round: Any = None

    def _maybe_fail(self, name: str) -> None:
        if self.fail_on == name:
            raise RuntimeError(f"boom at {name}")

    def node_status(self, node_id: str) -> dict[str, Any]:
        return {
            "operators_root": self.operators_root,
            "capacity": None if self.free_bytes is None else {
                "free_bytes": self.free_bytes, "free_entries": self.free_entries, "block_size": 4096,
            },
            "migration_protocol": self.protocol,
        }

    def estimate(self, node_id: str, user_id: str, block_size: int) -> dict[str, Any]:
        return {"bytes": self.user_bytes, "allocated_bytes": self.user_bytes, "entries": self.entries}

    def evict_source(self, node_id: str, user_id: str) -> Any:
        self.calls.append(f"evict:{node_id}")
        self._maybe_fail("evict_source")
        return {"ok": True}

    def sync_round(self, source_node_id, target_node_id, user_id, *, with_rows, on_plan, on_progress):
        kind = "final" if with_rows else "precopy"
        index = sum(1 for c in self.calls if c in ("precopy", "final"))
        self.calls.append(kind)
        need = self.need_bytes[index] if index < len(self.need_bytes) else 0
        plan = {"total_files": self.files, "total_bytes": self.manifest_bytes,
                "need_files": 1, "need_bytes": need, "need_disk_bytes": need, "stream_bytes": need + 100}
        on_plan(plan)
        if self.during_round:
            self.during_round(kind, on_progress)
        self._maybe_fail(kind)
        return {"plan": plan, "stage": {"ok": True, "files": 1, "rows": dict(self.rows) if with_rows else None}}

    def commit(self, node_id: str, user_id: str, migration_id: str) -> dict[str, Any]:
        self.calls.append(f"commit:{node_id}")
        self._maybe_fail("commit")
        return {"ok": True, "rows": dict(self.rows), "files_total": self.committed_files}

    def push_projection(self, node_id: str, user: dict[str, Any]) -> Any:
        self.calls.append(f"projection:{node_id}")
        return {"ok": True}

    def clear_staging(self, node_id: str, user_id: str) -> Any:
        self.calls.append(f"clear_staging:{node_id}")
        return {"ok": True}

    def clear_user_data(self, node_id: str, user_id: str, migration_id: str) -> Any:
        self.calls.append(f"clear:{node_id}")
        return self.clear_staging(node_id, user_id)

    def remove_user(self, node_id: str, user_id: str) -> Any:
        self.calls.append(f"remove:{node_id}")
        return {"ok": True}


def _seed(service: ControlPlaneService) -> dict[str, Any]:
    """两个节点 + 一个归属在 node-a 的用户。节点置为在线且配置已应用。"""
    service.store.create_node(name="a", public_url="http://a:1")
    service.store.create_node(name="b", public_url="http://b:1")
    nodes = {n["name"]: n["id"] for n in service.store.list_nodes()}
    for node_id in nodes.values():
        service.store.update_node(node_id, status="online", config_sync_status="applied")
    created = service.create_user(
        username="alice", password="pw-123456", display_name="Alice", node_id=nodes["a"]
    )
    return {"nodes": nodes, "user": created["user"]}


def test_verify_counts_covers_all_migrated_ledger_tables() -> None:
    counts = {
        "workspaces": 1,
        "sessions": 2,
    }
    _verify_counts(counts, dict(counts))

    for key in counts:
        actual = dict(counts)
        actual.pop(key)
        with pytest.raises(MigrationError) as exc:
            _verify_counts(counts, actual)
        assert exc.value.code == "verify_mismatch"
        assert key in str(exc.value)

    # 旧版归档没有新增表计数时仍可迁移；兼容只看源端是否声明了该键。
    _verify_counts({"workspaces": 1}, counts)


def test_build_plan_blocks_same_node_and_offline(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]

    plan = build_plan(service, {"user_id": user_id, "node_id": ctx["nodes"]["a"]})
    assert "already_on_target_node" in plan["blockers"]

    service.store.update_node(ctx["nodes"]["b"], status="offline")
    plan = build_plan(service, {"user_id": user_id, "node_id": ctx["nodes"]["b"]})
    assert "target_node_offline" in plan["blockers"]


def test_build_plan_blocks_operators_root_mismatch(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    transport.operators_root = "/data"  # both same -> ok
    plan = build_plan(service, {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]})
    assert plan["blockers"] == []

    # 两边根不同 → 拦下（否则 transcript/rollout 路径对不上，续聊断）
    transport.node_status = lambda node_id: {
        "operators_root": "/data" if node_id == ctx["nodes"]["a"] else "/srv"
    }
    plan = build_plan(service, {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]})
    assert "operators_root_mismatch" in plan["blockers"]


def test_run_migration_happy_path_flips_last(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    migration = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    run_migration(service, service.store, migration)

    row = service.store.get_migration(migration["id"])
    assert row is not None
    assert row["state"] == "succeeded"
    assert row["phase"] == "done"
    assert row["finished_at"] and row["finished_at"] >= row["created_at"]
    # 归属切到目标节点，revision +1
    assignment = service.store.get_user_assignment(user_id)
    assert assignment is not None and assignment["node_id"] == ctx["nodes"]["b"]
    assert assignment["revision"] == 2
    # 先供给目标，再预拷贝；数据落位（commit）必须早于翻归属：翻归属后才有第二个 projection:b
    node_b = ctx["nodes"]["b"]
    assert transport.calls.index(f"projection:{node_b}") < transport.calls.index("precopy")
    commit_idx = transport.calls.index(f"commit:{node_b}")
    flip_push_idx = max(i for i, c in enumerate(transport.calls) if c == f"projection:{node_b}")
    assert commit_idx < flip_push_idx
    # 预拷贝时不碰源节点；冻结才摘掉（最后一轮之前），翻完归属再兜底摘一次
    evicts = [i for i, c in enumerate(transport.calls) if c == f"evict:{ctx['nodes']['a']}"]
    assert len(evicts) == 2
    assert transport.calls.index("precopy") < evicts[0] < transport.calls.index("final")
    assert evicts[1] > flip_push_idx
    # 成功后暂存随落位消失，不再另清
    assert not [c for c in transport.calls if c.startswith("clear")]


def test_run_migration_failure_before_commit_keeps_staging_for_resume(tmp_path: Path) -> None:
    """落位前失败：目标账号没被动过，不清；暂存留着，下次迁移接着传。"""
    transport = FakeTransport()
    transport.fail_on = "final"
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    migration = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    run_migration(service, service.store, migration)

    row = service.store.get_migration(migration["id"])
    assert row["state"] == "failed" and row["flipped"] is False and "boom at final" in row["error"]
    assert row["finished_at"] and row["finished_at"] >= row["created_at"]
    assert service.store.get_user_assignment(user_id)["node_id"] == ctx["nodes"]["a"]
    assert not [c for c in transport.calls if c.startswith("clear")]
    # 冻结时摘掉的投影推回源节点
    assert transport.calls[-1] == f"projection:{ctx['nodes']['a']}"


def test_run_migration_failure_after_commit_clears_target_not_source(tmp_path: Path) -> None:
    transport = FakeTransport()
    transport.committed_files = transport.files - 1  # 落位后校验不过
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    migration = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    run_migration(service, service.store, migration)

    row = service.store.get_migration(migration["id"])
    assert row is not None and row["state"] == "failed"
    assert row["flipped"] is False
    # 归属没翻
    assignment = service.store.get_user_assignment(user_id)
    assert assignment is not None and assignment["node_id"] == ctx["nodes"]["a"]
    # 回收的是目标节点，源节点一次都没清
    assert f"clear:{ctx['nodes']['b']}" in transport.calls
    assert f"clear_staging:{ctx['nodes']['b']}" in transport.calls
    assert f"clear:{ctx['nodes']['a']}" not in transport.calls


def test_run_migration_failure_after_flip_flips_back_to_source(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    migration = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    # 在 flip 之后（翻归属成功后的推投影）注入失败。供给阶段对目标也推过一次
    # 投影，所以要让第二次（flip 后）才炸。
    original_push = transport.push_projection
    target_pushes = {"n": 0}

    def push(node_id: str, user: dict[str, Any]) -> Any:
        if node_id == ctx["nodes"]["b"]:
            target_pushes["n"] += 1
            if target_pushes["n"] >= 2:
                raise RuntimeError("boom after flip")
        return original_push(node_id, user)

    transport.push_projection = push  # type: ignore[assignment]

    run_migration(service, service.store, migration)

    row = service.store.get_migration(migration["id"])
    assert row is not None and row["state"] == "failed"
    # flipped 已置真，回滚方向应是翻回源
    assert row["flipped"] is True
    assignment = service.store.get_user_assignment(user_id)
    assert assignment is not None and assignment["node_id"] == ctx["nodes"]["a"]


def test_start_migration_blocks_when_running(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    for node in service.store.list_nodes():
        service.store.update_node(node["id"], status="online")
    user_id = ctx["user"]["id"]
    service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    with pytest.raises(ControlPlaneError) as exc:
        service.start_operator_migration({"user_id": user_id, "node_id": ctx["nodes"]["b"]})
    assert "already running" in str(exc.value)


def test_cleanup_source_refuses_while_still_assigned(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    # 用户仍归属 node-a，拒绝清理 node-a
    with pytest.raises(ControlPlaneError):
        service.cleanup_migrated_source({"user_id": user_id, "source_node_id": ctx["nodes"]["a"]})


def test_cleanup_source_removes_the_account_on_the_source_node(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    service.store.assign_user(user_id, ctx["nodes"]["b"])

    service.cleanup_migrated_source({"user_id": user_id, "source_node_id": ctx["nodes"]["a"]})

    assert transport.calls == [f"remove:{ctx['nodes']['a']}"]


def test_cleanup_source_refuses_while_user_is_migrating(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    service.store.assign_user(user_id, ctx["nodes"]["b"])
    service.store.create_migration(user_id, ctx["nodes"]["b"], ctx["nodes"]["a"])

    with pytest.raises(ConflictError):
        service.cleanup_migrated_source({"user_id": user_id, "source_node_id": ctx["nodes"]["a"]})


def test_v8_database_gains_migration_table_and_restamps() -> None:
    """老库（已 stamp v8、且没有 operator_migrations / node_registrations 表）启动后自动补齐并重戳到当前版本。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _fk(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    ControlStore(engine=engine)  # 建出全套表
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE operator_migrations"))
        conn.execute(text("DROP TABLE node_registrations"))
        conn.execute(
            text("UPDATE schema_meta SET version = 8 WHERE component = 'control-plane'")
        )

    ControlStore(engine=engine)  # 再次启动 = 走升级路径
    with engine.connect() as conn:
        version = conn.scalar(
            text("SELECT version FROM schema_meta WHERE component='control-plane'")
        )
        tables = {r[0] for r in conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}
    assert version == SCHEMA_VERSION == 15
    assert "operator_migrations" in tables
    assert "node_registrations" in tables


def test_v9_database_drops_control_sessions_and_gains_epoch(tmp_path: Path) -> None:
    """v9 老库启动后：删 control_sessions、给 users 补 session_epoch / last_login_at。

    这两件事只在启动升级路径上做（``create_all`` 不删表、也不给已有表加列），
    所以必须有一个「手工造出 v9 形状」的用例守着，否则升级到现场才炸。
    """
    engine = create_engine(f"sqlite:///{tmp_path / 'v9.db'}", future=True)
    ControlStore(engine=engine)  # 先建成当前形状
    with engine.begin() as conn:
        # 退回 v9 的形状：把新列去掉、把 control_sessions 表造回来。
        conn.execute(text("DROP TABLE users"))
        conn.execute(
            text(
                "CREATE TABLE users ("
                " id VARCHAR(64) PRIMARY KEY,"
                " username VARCHAR(128) NOT NULL,"
                " display_name VARCHAR(256) NOT NULL,"
                " password_hash VARCHAR(256) NOT NULL,"
                " active BOOLEAN NOT NULL DEFAULT 1,"
                " lifecycle VARCHAR(32) NOT NULL DEFAULT 'active',"
                " model_group_id VARCHAR(64),"
                " created_at VARCHAR(40) NOT NULL,"
                " updated_at VARCHAR(40) NOT NULL)"
            )
        )
        conn.execute(
            text(
                "CREATE TABLE control_sessions ("
                " id VARCHAR(64) PRIMARY KEY,"
                " user_id VARCHAR(64) NOT NULL,"
                " token_hash VARCHAR(64) NOT NULL,"
                " expires_at VARCHAR(40) NOT NULL,"
                " created_at VARCHAR(40) NOT NULL,"
                " refreshed_at VARCHAR(40),"
                " revoked_at VARCHAR(40))"
            )
        )
        conn.execute(
            text(
                "INSERT INTO users "
                "(id,username,display_name,password_hash,active,lifecycle,model_group_id,created_at,updated_at) "
                "VALUES ('u1','alice','Alice','hash',1,'active',NULL,'2026-01-01T00:00:00+00:00','t')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO control_sessions "
                "(id,user_id,token_hash,expires_at,created_at,refreshed_at,revoked_at) VALUES "
                "('s1','u1','h1','2099-01-01T00:00:00+00:00','2026-01-02T00:00:00+00:00',NULL,NULL),"
                "('s2','u1','h2','2099-01-01T00:00:00+00:00','2026-01-03T00:00:00+00:00',"
                "'2026-01-04T00:00:00+00:00','2026-01-05T00:00:00+00:00')"
            )
        )
        conn.execute(
            text("UPDATE schema_meta SET version = 9 WHERE component = 'control-plane'")
        )

    ControlStore(engine=engine)  # 再次启动 = 走 v9 → v10 升级路径

    with engine.connect() as conn:
        version = conn.scalar(
            text("SELECT version FROM schema_meta WHERE component='control-plane'")
        )
        tables = {r[0] for r in conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}
        user_cols = {r[1] for r in conn.execute(text("PRAGMA table_info(users)"))}
        last_login_at = conn.scalar(text("SELECT last_login_at FROM users WHERE id='u1'"))
    assert version == SCHEMA_VERSION == 15
    assert "control_sessions" not in tables, "v10 必须把会话表删掉"
    assert {"session_epoch", "last_login_at"} <= user_cols
    assert last_login_at == "2026-01-04T00:00:00+00:00"


def test_v12_database_gains_migration_progress_columns() -> None:
    """1.4.0 的库（v12，迁移表带 payload_bytes / sha256）启动后换成按轮进度列，老作业行保留。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    ControlStore(engine=engine)
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE operator_migrations"))
        conn.execute(
            text(
                "CREATE TABLE operator_migrations (id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(64) NOT NULL, "
                "source_node_id VARCHAR(64) NOT NULL, target_node_id VARCHAR(64) NOT NULL, "
                "state VARCHAR(32) NOT NULL DEFAULT 'running', phase VARCHAR(32) NOT NULL DEFAULT 'preflight', "
                "flipped BOOLEAN NOT NULL DEFAULT 0, error_text TEXT NULL, payload_bytes BIGINT NULL, "
                "sha256 VARCHAR(64) NULL, created_at VARCHAR(40) NOT NULL, updated_at VARCHAR(40) NOT NULL, "
                "finished_at VARCHAR(40) NULL)"
            )
        )
        conn.execute(
            text(
                "INSERT INTO operator_migrations (id, user_id, source_node_id, target_node_id, state, phase, "
                "flipped, error_text, payload_bytes, sha256, created_at, updated_at) VALUES "
                "('mig_old', 'u1', 'n1', 'n2', 'failed', 'export', 0, 'timed out', 1, 'x', 't', 't')"
            )
        )
        conn.execute(text("UPDATE schema_meta SET version = 12 WHERE component = 'control-plane'"))

    store = ControlStore(engine=engine)
    old = store.get_migration("mig_old")
    assert old["state"] == "failed" and old["error"] == "timed out"
    assert old["bytes_total"] is None and old["cancel_requested"] is False
    with engine.connect() as conn:
        cols = {r[1] for r in conn.execute(text("PRAGMA table_info(operator_migrations)"))}
        version = conn.scalar(text("SELECT version FROM schema_meta WHERE component='control-plane'"))
    assert {"bytes_total", "bytes_done", "files_total", "cancel_requested"} <= cols
    assert not {"payload_bytes", "sha256"} & cols
    assert version == SCHEMA_VERSION
    ControlStore(engine=engine)  # 再起一次：可重入


def test_production_sql_matches_python_migration_schema() -> None:
    """建库脚本与 Python 建表一致，且这次的迁移表有配套 ALTER。"""
    sql_dir = Path(__file__).resolve().parents[2] / "deploy" / "production" / "sql"
    init_sql = (sql_dir / "init-schema-control.sql").read_text(encoding="utf-8")
    assert "CREATE TABLE IF NOT EXISTS operator_migrations" in init_sql
    assert "session_epoch" in init_sql
    assert "control_sessions" not in init_sql, "v10 起不再有会话表"
    # 初始化 SQL 先标记 v14，控制面启动时回填工位索引并标记 v15。
    assert "'control-plane', 14," in init_sql
    assert "CREATE TABLE IF NOT EXISTS team_run_workspace_facts" in init_sql

    alter = sql_dir / "alter-control-1.1.0-to-1.2.0.sql"
    assert alter.is_file(), "新增迁移作业表必须配一份 ALTER 脚本"
    alter_text = alter.read_text(encoding="utf-8")
    assert "operator_migrations" in alter_text
    assert "INSERT INTO model_overrides" in alter_text
    assert "IF(origin = ''manual'', 1, 0)" in alter_text
    assert "MAX(COALESCE(refreshed_at, created_at))" in alter_text
    assert "TABLE_SCHEMA = @db" in alter_text
    assert alter_text.index("INSERT INTO model_overrides") < alter_text.index("DROP TABLE IF EXISTS models")
    assert alter_text.index("MAX(COALESCE(refreshed_at, created_at))") < alter_text.index(
        "DROP TABLE IF EXISTS control_sessions"
    )
    assert "DROP TABLE IF EXISTS control_sessions" in alter_text
    assert "'control-plane', 12," in alter_text

    progress = (sql_dir / "alter-control-1.3.0-to-1.4.0.sql").read_text(encoding="utf-8")
    for column in ("bytes_total", "bytes_done", "files_total", "cancel_requested"):
        assert column in init_sql and f"ADD COLUMN {column}" in progress
    assert "payload_bytes" not in init_sql and "sha256" not in init_sql.split("operator_migrations")[1].split(";")[0]
    assert "DROP COLUMN payload_bytes" in progress and "DROP COLUMN sha256" in progress
    assert "'control-plane', 13," in progress



def test_http_transport_relays_a_real_sync_through_real_app(tmp_path: Path) -> None:
    """真 CP app + 真节点迁移原语，只把 HTTP 换成进程内路由。

    验真 transport 的四段转发（清单 → 比对 → need → 内容 → 落暂存）怎么串、请求体是
    上一段的响应流（不整块读进内存）、admin token 带对 audience、进度按转发字节回写，
    最后整个账号真的落到目标节点。
    """
    import base64
    import io
    import json
    from unittest.mock import MagicMock, patch

    from fastapi.testclient import TestClient

    import awb_cp.operator_migration as mod
    from awb_common.admin.operator_transfer import OperatorTransfer
    from awb_cp.app import create_control_plane_app
    from test_operator_transfer import _make_operator, _seed_tree, sqlite_node_store

    store = _store()
    node_stores = {"a": sqlite_node_store(tmp_path / "a" / "operators"), "b": sqlite_node_store(tmp_path / "b" / "operators")}
    transfers = {k: OperatorTransfer(v, MagicMock(), MagicMock()) for k, v in node_stores.items()}
    operators: dict[str, Any] = {}

    class Response(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *_):
            self.close()

    def result(payload: Any) -> Response:
        return Response(json.dumps({"result": payload}).encode())

    seen: list[dict] = []
    body_types: list[str] = []

    def drain(data: Any) -> bytes:
        body_types.append(type(data).__name__)
        chunks = []
        while True:
            chunk = data.read(7)  # 小块读：确认转发是边读边发，不依赖一次读完
            if not chunk:
                return b"".join(chunks)
            chunks.append(chunk)

    def urlopen(request, timeout=0):
        url = request.full_url
        token = (request.get_header("Authorization") or " ").split(" ", 1)[1]
        part = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
        node = "a" if "node-a" in url else "b"
        seen.append({"url": url, "aud": claims.get("aud"), "timeout": timeout})
        transfer = transfers[node]
        operator = operators.get(node)
        if "/transfer/manifest" in url:
            return Response(b"".join(transfer.manifest_chunks(operator)))
        if "/transfer/plan" in url:
            return result(transfer.plan(operator, io.BytesIO(drain(request.data))))
        if "/transfer/need" in url:
            return Response(transfer.need_path(operator).read_bytes())
        if "/transfer/export" in url:
            need = drain(request.data).splitlines(keepends=True)
            return Response(b"".join(transfer.export_chunks(operator, need, rows="rows=true" in url)))
        if "/transfer/stage" in url:
            return result(transfer.stage(operator, io.BytesIO(drain(request.data))))
        method = json.loads(request.data)["method"]
        if method == "node_status":
            return result({"operators_root": "/data", "capacity": {
                "free_bytes": 10**12, "free_entries": 10**6, "block_size": 4096,
            }, "migration_protocol": MIGRATION_PROTOCOL})
        if method == "migration_estimate":
            return result(transfer.estimate(operator, 4096))
        if method == "user_data_commit":
            return result(transfer.commit(operator))
        return result({"ok": True})

    with (
        patch("awb_cp.control_store.ControlStore", return_value=store),
        patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen),
        patch("awb_cp.app._NODE_TRANSFER_OPENER.open", side_effect=urlopen),
        patch.object(mod, "PROGRESS_INTERVAL_SEC", 0.0),
    ):
        settings = Settings(
            role="control-plane",
            data_dir=tmp_path,
            admin_token="admin-test",
            control_signing_key_path=tmp_path / "signing.key",
            node_admin_token_ttl_sec=3600,
        )
        client = TestClient(create_control_plane_app(settings))
        service = client.app.state.control_plane
        nodes = {}
        for name in ("node-a", "node-b"):
            nodes[name] = service.create_node(name=name, public_url=f"https://{name}.example")["node"]["id"]
        for node_id in nodes.values():
            store.update_node(node_id, status="online", config_sync_status="applied")
        user = service.create_user(username="alice", password="password-123", node_id=nodes["node-a"])["user"]
        for key, uid in (("a", 30001), ("b", 30002)):
            operators[key] = _make_operator(node_stores[key], user["id"], uid=uid)
        _seed_tree(Path(operators["a"].personal_root))
        headers = {"Authorization": "Bearer admin-test"}

        plan = client.post(
            "/rpc",
            headers=headers,
            json={"method": "admin_operator_migration_plan", "params": {"user_id": user["id"], "node_id": nodes["node-b"]}},
        )
        assert plan.status_code == 200, plan.text
        assert plan.json()["result"]["blockers"] == []

        # 同步跑编排（不启后台线程）：SQLite 静态池是单连接，主线程轮询与
        # 后台线程会抢同一条连接。编排本身的线程语义由假 transport 的用例覆盖。
        from awb_cp.operator_migration import run_migration

        migration = store.create_migration(user["id"], nodes["node-a"], nodes["node-b"])
        run_migration(service, store, migration)

        status = client.post(
            "/rpc",
            headers=headers,
            json={"method": "admin_operator_migration_status", "params": {"migration_id": migration["id"]}},
        ).json()["result"]["migration"]
        assert status["state"] == "succeeded", status
        assert status["files_total"] == 8  # _seed_tree 里除去运行态与凭据的普通文件
        assert store.get_user_assignment(user["id"])["node_id"] == nodes["node-b"]
        moved = Path(operators["b"].personal_root)
        assert (moved / "workspaces/default/uploads/attach.png").read_bytes() == b"\x89PNG"
        assert (moved / "state/ssh/targets/sess-1.json").is_file()

    transfer_calls = [s for s in seen if "/transfer/" in s["url"]]
    # 预拷贝一轮 + 冻结后一轮，每轮五段
    assert [s["url"].split("/transfer/")[1].split("?")[0] for s in transfer_calls] == (
        ["manifest", "plan", "need", "export", "stage"] * 2
    )
    assert all(s["aud"] == "node-admin" for s in transfer_calls)
    assert all(s["timeout"] == mod.STALL_TIMEOUT for s in transfer_calls)
    # 请求体是上一段的响应对象 / 带进度的包装，而不是读好的 bytes
    assert set(body_types) <= {"Response", "_ProgressReader"} and "_ProgressReader" in body_types


def test_migrating_user_is_withheld_from_source_until_migration_ends(tmp_path: Path) -> None:
    """迁移进行中心跳不把账号下发回源节点；翻归属前失败后，投影立即推回源节点。"""
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    node_a, node_b = ctx["nodes"]["a"], ctx["nodes"]["b"]

    def projected(node_id: str) -> set[str]:
        return {p["user_id"] for p in service.store.list_user_projections(node_id)}

    assert user_id in projected(node_a)
    migration = service.store.create_migration(user_id, node_a, node_b)
    # 预拷贝期间用户照常用源节点
    for phase in ("preflight", "provision", "precopy"):
        service.store.update_migration(migration["id"], phase=phase)
        assert user_id in projected(node_a), phase
    seen_during_final: list[bool] = []
    transport.during_round = lambda kind, _progress: kind == "final" and seen_during_final.append(
        user_id in projected(node_a)
    )

    transport.fail_on = "final"
    run_migration(service, service.store, migration)

    assert seen_during_final == [False], "冻结后最后一轮期间不能再下发回源节点"
    assert service.store.get_migration(migration["id"])["state"] == "failed"
    assert user_id in projected(node_a)


def test_migration_fails_when_target_file_count_differs(tmp_path: Path) -> None:
    transport = FakeTransport()
    transport.committed_files = transport.files - 1
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    migration = service.store.create_migration(ctx["user"]["id"], ctx["nodes"]["a"], ctx["nodes"]["b"])

    run_migration(service, service.store, migration)

    row = service.store.get_migration(migration["id"])
    assert row["state"] == "failed" and row["flipped"] is False
    assert "file count mismatch" in (row["error"] or "")


def test_restart_closes_interrupted_migrations(tmp_path: Path) -> None:
    """编排线程随控制面重启没了：没翻归属的记失败（账号回到源节点），翻过的记成功。"""
    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    other = service.create_user(username="bob", password="pw-123456", display_name="Bob", node_id=ctx["nodes"]["a"])
    pending = service.store.create_migration(ctx["user"]["id"], ctx["nodes"]["a"], ctx["nodes"]["b"])
    flipped = service.store.create_migration(other["user"]["id"], ctx["nodes"]["a"], ctx["nodes"]["b"])
    service.store.update_migration(flipped["id"], flipped=True)

    assert service.store.recover_interrupted_migrations() == 2

    assert service.store.get_migration(pending["id"])["state"] == "failed"
    assert service.store.get_migration(flipped["id"])["state"] == "succeeded"
    assert service.store.get_migration(pending["id"])["finished_at"]
    assert ctx["user"]["id"] in {p["user_id"] for p in service.store.list_user_projections(ctx["nodes"]["a"])}
    assert service.store.recover_interrupted_migrations() == 0


def test_reassign_and_delete_refused_while_migrating(tmp_path: Path) -> None:
    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    for attempt in (
        lambda: service.assign_user(user_id, ctx["nodes"]["b"]),
        lambda: service.update_user(user_id, display_name="Renamed", node_id=ctx["nodes"]["b"]),
        lambda: service.delete_operator(user_id),
    ):
        with pytest.raises(ConflictError) as exc:
            attempt()
        assert "正在迁移" in str(exc.value)
    # 被拒的那次请求里的改名也没有落库
    assert service.store.get_user(user_id)["display_name"] == "Alice"
    assert service.store.get_user_assignment(user_id)["node_id"] == ctx["nodes"]["a"]


def test_build_plan_blocks_when_target_disk_too_small(tmp_path: Path) -> None:
    """只查目标盘：源节点与控制面只做流式转发，不占盘。"""
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    params = {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]}

    plan = build_plan(service, params)
    assert plan["blockers"] == [] and plan["user_bytes"] == transport.user_bytes

    gib = 1024**3
    transport.free_bytes = transport.user_bytes + gib - 1  # 放一份账号数据后剩不到 1 GiB
    assert build_plan(service, params)["blockers"] == ["target_disk_insufficient"]
    transport.free_bytes = transport.user_bytes + gib
    assert build_plan(service, params)["blockers"] == []


def test_build_plan_requires_capacity_and_estimate(tmp_path: Path) -> None:
    transport = FakeTransport()
    transport.free_bytes = None
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    params = {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]}
    plan = build_plan(service, params)
    assert plan["blockers"] == ["migration_capacity_unavailable"]
    transport.free_bytes = 100 * 1024**3

    def slow(node_id: str, user_id: str, block_size: int) -> dict[str, Any]:
        raise ControlPlaneError("execution node unavailable: timed out")

    transport.estimate = slow  # type: ignore[assignment]
    plan = build_plan(service, params)
    assert plan["blockers"] == ["migration_estimate_unavailable"]


def test_build_plan_blocks_inode_shortage_even_when_bytes_fit(tmp_path: Path) -> None:
    transport = FakeTransport()
    transport.free_entries = 12
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    params = {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]}
    assert build_plan(service, params)["blockers"] == ["target_inodes_insufficient"]
    transport.free_entries = None
    plan = build_plan(service, params)
    assert plan["blockers"] == []
    assert plan["warnings"] == ["migration_inode_check_unavailable"]


def test_capacity_loss_after_precopy_leaves_source_connected(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    user_id = ctx["user"]["id"]
    transport.during_round = lambda *_: setattr(transport, "free_entries", 0)
    migration = service.start_operator_migration(
        {"user_id": user_id, "node_id": target}, check_available=lambda _: None
    )["migration"]
    from time import monotonic, sleep

    deadline = monotonic() + 5
    while monotonic() < deadline:
        status = service.store.get_migration(migration["id"])
        if status["state"] != "running":
            break
        sleep(0.01)
    assert status["state"] == "failed" and status["error"] == "target_inodes_insufficient"
    assert status["phase"] == "precopy"
    assert f"evict:{source}" not in transport.calls
    assert service.store.get_user_assignment(user_id)["node_id"] == source


def test_build_plan_blocks_nodes_with_older_transfer_protocol(tmp_path: Path) -> None:
    """旧节点没搬数字员工的完整数据，两端都要支持当前协议。"""
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    transport.node_status = lambda node_id: {  # type: ignore[assignment]
        "operators_root": "/data",
        "operators_root_free_bytes": 100 * 1024**3,
        "migration_protocol": MIGRATION_PROTOCOL if node_id == ctx["nodes"]["a"] else MIGRATION_PROTOCOL - 1,
    }
    plan = build_plan(service, {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]})
    assert plan["blockers"] == ["target_node_outdated"]


def test_precopy_repeats_until_little_is_left_then_freezes(tmp_path: Path) -> None:
    from awb_cp.operator_migration import PRECOPY_MAX_ROUNDS, PRECOPY_SETTLE_BYTES

    gib = 1024**3
    for need, rounds in (
        ([30 * gib, 2 * gib, PRECOPY_SETTLE_BYTES], 3),  # 第三轮就剩一点：冻结
        ([30 * gib, 1], 2),
        ([30 * gib] * 10, PRECOPY_MAX_ROUNDS),  # 一直在大量改动：轮数封顶，交给冻结后那一轮
    ):
        transport = FakeTransport()
        transport.need_bytes = need
        service = _service(transport, data_dir=tmp_path)
        ctx = _seed(service)
        migration = service.store.create_migration(ctx["user"]["id"], ctx["nodes"]["a"], ctx["nodes"]["b"])
        run_migration(service, service.store, migration)
        assert service.store.get_migration(migration["id"])["state"] == "succeeded"
        assert transport.calls.count("precopy") == rounds
        assert transport.calls.count("final") == 1


def test_progress_is_written_per_round(tmp_path: Path, monkeypatch) -> None:
    import awb_cp.operator_migration as mod

    monkeypatch.setattr(mod, "PROGRESS_INTERVAL_SEC", 0.0)
    transport = FakeTransport()
    transport.need_bytes = [10_000]
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    migration = service.store.create_migration(ctx["user"]["id"], ctx["nodes"]["a"], ctx["nodes"]["b"])
    seen: list[tuple] = []

    def during(kind: str, progress: Any) -> None:
        if kind != "precopy":
            return
        for done in (2_500, 7_000):
            progress(done)
            row = service.store.get_migration(migration["id"])
            seen.append((row["phase"], row["bytes_done"], row["bytes_total"], row["files_total"]))

    transport.during_round = during
    run_migration(service, service.store, migration)
    assert seen == [("precopy", 2_500, 10_100, 9), ("precopy", 7_000, 10_100, 9)]


def test_cancel_during_precopy_drops_staging_and_never_freezes(tmp_path: Path, monkeypatch) -> None:
    import awb_cp.operator_migration as mod

    monkeypatch.setattr(mod, "PROGRESS_INTERVAL_SEC", 0.0)
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    migration = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    def during(kind: str, progress: Any) -> None:
        service.cancel_operator_migration({"migration_id": migration["id"]})
        progress(1)

    transport.during_round = during
    run_migration(service, service.store, migration)

    row = service.store.get_migration(migration["id"])
    assert row["state"] == "cancelled" and row["error"] is None
    assert row["finished_at"] and row["finished_at"] >= row["created_at"]
    assert not [c for c in transport.calls if c.startswith("evict")], "取消发生在冻结之前，源节点不该被摘"
    assert f"clear_staging:{ctx['nodes']['b']}" in transport.calls
    assert f"clear:{ctx['nodes']['b']}" not in transport.calls
    assert service.store.get_user_assignment(user_id)["node_id"] == ctx["nodes"]["a"]


def test_cancel_is_refused_once_frozen(tmp_path: Path) -> None:
    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    migration = service.store.create_migration(ctx["user"]["id"], ctx["nodes"]["a"], ctx["nodes"]["b"])
    service.store.update_migration(migration["id"], phase="final")
    with pytest.raises(ControlPlaneError) as exc:
        service.cancel_operator_migration({"migration_id": migration["id"]})
    assert "冻结" in str(exc.value)


def test_retry_elsewhere_clears_old_staging_and_discard_clears_on_request(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    service.store.create_node(name="c", public_url="http://c:1")
    node_c = next(n["id"] for n in service.store.list_nodes() if n["name"] == "c")
    service.store.update_node(node_c, status="online", config_sync_status="applied")
    user_id = ctx["user"]["id"]
    failed = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])
    service.store.update_migration(failed["id"], state="failed")

    # 放弃续传：清掉失败那次在目标节点上的暂存
    service.discard_migration_staging({"migration_id": failed["id"]})
    assert transport.calls == [f"clear_staging:{ctx['nodes']['b']}"]

    # 改迁到别的节点：上次目标的暂存顺手清掉
    transport.calls.clear()
    from unittest.mock import patch

    with patch("threading.Thread"):
        service.start_operator_migration({"user_id": user_id, "node_id": node_c})
    assert transport.calls == [f"clear_staging:{ctx['nodes']['b']}"]


def test_side_pushes_do_not_reattach_migrating_user_to_source(tmp_path: Path) -> None:
    """登出、改密顺带的投影推送，不能在迁移中把账号重新挂回源节点。"""
    from unittest.mock import patch

    from fastapi.testclient import TestClient

    from awb_cp.app import create_control_plane_app

    store = _store()
    pushed: list[str] = []

    class Ok:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def read(self, size: int = -1) -> bytes:
            return b"" if size == 0 else b'{"result": {"ok": true}}'

    def urlopen(request, timeout=0):
        pushed.append(request.full_url)
        return Ok()

    with (
        patch("awb_cp.control_store.ControlStore", return_value=store),
        patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen),
    ):
        settings = Settings(
            role="control-plane",
            data_dir=tmp_path,
            admin_token="admin-test",
            control_signing_key_path=tmp_path / "signing.key",
        )
        service = TestClient(create_control_plane_app(settings)).app.state.control_plane
        node_a = service.create_node(name="node-a", public_url="https://a.example")["node"]["id"]
        node_b = service.create_node(name="node-b", public_url="https://b.example")["node"]["id"]
        user = service.create_user(username="alice", password="password-123", node_id=node_a)["user"]
        migration = store.create_migration(user["id"], node_a, node_b)
        store.update_migration(migration["id"], phase="final")
        pushed.clear()

        assert service.push_projection(node_a, user) == {"ok": True, "skipped": "user_migrating"}
        assert pushed == []
        service.push_projection(node_b, user)
        assert pushed and "b.example" in pushed[0]


def test_migration_projection_uses_tree_repair_timeout(tmp_path, monkeypatch):
    import io
    import json
    from awb_cp.app import create_control_plane_app
    from awb_cp.operator_migration import COMMIT_TIMEOUT

    store = _store()
    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda *_a, **_k: store)
    app = create_control_plane_app(Settings(
        role="control-plane", data_dir=tmp_path, admin_token="test",
        control_signing_key_path=tmp_path / "signing.key",
    ))
    service = app.state.control_plane
    node = service.create_node(name="target", public_url="http://target:8787")["node"]
    user = service.create_user(username="alice", password="pw-123456", node_id=node["id"])["user"]
    seen = []

    def open_request(request, *, timeout):
        seen.append((json.loads(request.data)["method"], timeout))
        if timeout < 60:
            raise TimeoutError("tree repair exceeds short timeout")
        return io.BytesIO(b'{"result":{"ok":true}}')

    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", open_request)
    assert service.migration_transport.push_projection(node["id"], user)["ok"]
    assert seen == [("user_projection_upsert", COMMIT_TIMEOUT)]


def test_flip_and_recovery_share_the_same_durable_assignment(tmp_path: Path) -> None:
    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    migration = service.store.create_migration(user_id, source, target)

    service.store.assign_user(user_id, target, migration_id=migration["id"])
    assert service.store.recover_interrupted_migrations() == 1
    assert service.store.get_migration(migration["id"])["state"] == "succeeded"
    assert service.store.get_user_assignment(user_id)["node_id"] == target


def test_batch_continues_after_changed_source_and_returns_same_request(tmp_path: Path, monkeypatch) -> None:
    from awb_cp.operator_migration_batches import OperatorMigrationBatches

    class DeferredWorker:
        def __init__(self, **_kwargs):
            pass

        def start(self):
            pass

    monkeypatch.setattr("awb_cp.operator_migration_batches.Thread", DeferredWorker)
    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    first = ctx["user"]["id"]
    second = service.create_user(username="bob", password="pw-123456", display_name="Bob", node_id=source)["user"]["id"]
    skipped = service.create_user(username="carol", password="pw-123456", display_name="Carol", node_id=target)["user"]["id"]
    batcher = OperatorMigrationBatches(service, lambda _user: None)
    assert batcher.preview({"user_id": skipped, "target_node_id": target})["blockers"] == ["already_on_target_node"]
    assert batcher.preview({"user_id": "alice", "target_node_id": target})["blockers"] == ["user_missing"]
    params = {
        "request_id": "8abd6dbb-c76b-4d29-8dc3-9d0c57c1f40f", "target_node_id": target,
        "items": [
            {"user_id": first, "source_node_id": source, "source_revision": 1},
            {"user_id": second, "source_node_id": source, "source_revision": 1},
            {"user_id": skipped, "source_node_id": target, "source_revision": 1, "skip_reason": "already_on_target_node"},
        ],
    }

    batch = batcher.start(params)["batch"]
    assert batcher.start(params)["batch"]["id"] == batch["id"]
    with pytest.raises(ConflictError):
        batcher.start({**params, "items": params["items"][1:]})
    with pytest.raises(ConflictError):
        batcher.start({**params, "request_id": "1abd6dbb-c76b-4d29-8dc3-9d0c57c1f40f"})
    # A round trip leaves the same source node with a different revision.
    service.assign_user(first, target)
    service.assign_user(first, source)
    batcher.run(batch["id"])

    finished = batcher.status({"batch_id": batch["id"]})["batch"]
    assert finished["state"] == "finished"
    assert [item["state"] for item in finished["items"]] == ["not_run", "succeeded", "skipped"]
    assert finished["items"][0]["migration"] is None
    assert "归属已变化" in finished["items"][0]["reason"]
    assert finished["items"][1]["migration"]["id"] == service.store.latest_migration_for_user(second)["id"]
    assert service.store.get_user_assignment(first)["node_id"] == source
    assert service.store.get_user_assignment(second)["node_id"] == target
    assert service.store.latest_migration_for_user(skipped) is None
    assert batcher.list({})["batches"][0]["id"] == batch["id"]


def test_recovery_reports_only_the_child_that_actually_started(tmp_path: Path) -> None:
    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    first = ctx["user"]["id"]
    second = service.create_user(username="bob", password="pw-123456", display_name="Bob", node_id=source)["user"]["id"]
    service.store.submit_migration_batch("mb_test", target, "test", [
        {"user_id": first, "state": "queued"}, {"user_id": second, "state": "queued"},
    ])
    migration = service.store.create_migration(first, source, target, batch_id="mb_test")
    service.store.assign_user(first, target, migration_id=migration["id"])

    service.store.recover_interrupted_migrations()

    batch = service.store.get_migration_batch("mb_test")
    assert batch["state"] == "finished"
    assert [item["state"] for item in batch["items"]] == ["succeeded", "not_run"]
    assert batch["items"][0]["migration"]["id"] == migration["id"]
    assert batch["items"][1]["migration"] is None
    assert "控制面重启" in batch["items"][1]["reason"]


def test_batch_can_retry_the_same_confirmation_when_worker_fails_to_start(tmp_path: Path, monkeypatch) -> None:
    from awb_cp.operator_migration_batches import OperatorMigrationBatches

    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    user_id = ctx["user"]["id"]
    batcher = OperatorMigrationBatches(service, lambda _user: None)
    params = {
        "request_id": "8abd6dbb-c76b-4d29-8dc3-9d0c57c1f40f", "target_node_id": target,
        "items": [{"user_id": user_id, "source_node_id": source, "source_revision": 1}],
    }
    launched = []

    def start(_thread):
        if not launched:
            launched.append(False)
            raise RuntimeError("could not start thread")
        launched.append(True)

    monkeypatch.setattr("awb_cp.operator_migration_batches.Thread.start", start)
    with pytest.raises(ControlPlaneError, match="后台任务未能启动，请重试"):
        batcher.start(params)
    entry, = batcher.list({})["batches"]
    assert entry["state"] == "start_failed"
    stopped = batcher.status({"batch_id": entry["id"]})["batch"]
    assert stopped["items"][0]["state"] == "not_run"
    assert "后台任务未能启动" in stopped["items"][0]["reason"]
    assert stopped["items"][0]["migration"] is None

    retried = batcher.start(params)["batch"]
    assert retried["id"] == entry["id"]
    assert retried["state"] == "running" and retried["finished_at"] is None
    assert retried["items"][0]["state"] == "queued" and retried["items"][0]["reason"] is None
    assert batcher.start(params)["batch"]["id"] == retried["id"]
    assert launched == [False, True]
    batcher.run(retried["id"])
    assert batcher.status({"batch_id": retried["id"]})["batch"]["items"][0]["state"] == "succeeded"


def test_batch_reports_failed_assignment_rollback_and_current_node(tmp_path: Path, monkeypatch) -> None:
    from awb_cp.operator_migration_batches import OperatorMigrationBatches

    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    user_id = ctx["user"]["id"]
    batcher = OperatorMigrationBatches(service, lambda _user: None)
    monkeypatch.setattr("awb_cp.operator_migration_batches.Thread.start", lambda _thread: None)
    batch = batcher.start({
        "request_id": "8abd6dbb-c76b-4d29-8dc3-9d0c57c1f40f", "target_node_id": target,
        "items": [{"user_id": user_id, "source_node_id": source, "source_revision": 1}],
    })["batch"]
    update = service.store.update_migration
    assign = service.store.assign_user

    def update_migration(migration_id, **changes):
        if changes.get("state") == "succeeded":
            raise RuntimeError("failed to save migration result")
        return update(migration_id, **changes)

    def assign_user(user_id, node_id, *, migration_id=None):
        if node_id == source and migration_id is not None:
            raise ConflictError("failed to restore source assignment")
        return assign(user_id, node_id, migration_id=migration_id)

    monkeypatch.setattr(service.store, "update_migration", update_migration)
    monkeypatch.setattr(service.store, "assign_user", assign_user)
    batcher.run(batch["id"])

    item = batcher.status({"batch_id": batch["id"]})["batch"]["items"][0]
    assert item["state"] == "failed"
    assert item["migration"]["phase"] == "rollback_failed"
    assert item["migration"]["error"] == "failed to save migration result"
    assert item["migration"]["current_node_id"] == target
    assert service.operator_migration_status({"user_id": user_id})["migration"]["current_node_id"] == target
    service.store.assign_user(user_id, source)
    assert service.operator_migration_status({"user_id": user_id})["migration"]["current_node_id"] == source


def test_rollback_keeps_running_guard_until_cleaned(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    migration = service.store.create_migration(user_id, source, target)
    transport.fail_on = "commit"

    def clear(_node, _user, _migration):
        assert service.store.active_migration_for_user(user_id)["id"] == migration["id"]
        assert user_id not in service.store.users_migrating_off(source)
        with pytest.raises(ConflictError):
            service.assign_user(user_id, target)

    transport.clear_user_data = clear
    run_migration(service, service.store, migration)
    assert service.store.get_migration(migration["id"])["state"] == "failed"
    assert service.store.active_migration_for_user(user_id) is None


def test_unconfirmed_rollback_blocks_migration_until_target_acknowledges(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    job = service.store.create_migration(user_id, source, target)
    transport.fail_on = "commit"
    cleanup = transport.clear_user_data

    def unavailable(_node, _user, _job):
        raise TimeoutError("node has not confirmed cleanup")

    transport.clear_user_data = unavailable
    run_migration(service, service.store, job)
    terminal = service.store.get_migration(job["id"])
    assert terminal["state"] == "failed"
    assert terminal["phase"] == "rollback_pending"
    assert service.store.get_user_assignment(user_id)["node_id"] == source
    with pytest.raises(ControlPlaneError, match="already running"):
        service.start_operator_migration({"user_id": user_id, "node_id": target})
    assert service.store.recover_interrupted_migrations() == 0
    assert service.store.active_migration_for_user(user_id)["id"] == job["id"]

    transport.clear_user_data = cleanup
    service.discard_migration_staging({"migration_id": job["id"]})
    assert service.store.active_migration_for_user(user_id) is None


def test_restart_fences_target_if_interrupted_during_commit(tmp_path: Path) -> None:
    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    job = service.store.create_migration(user_id, source, target)
    service.store.update_migration(job["id"], phase="commit")

    service.store.recover_interrupted_migrations()

    assert service.store.active_migration_for_user(user_id)["phase"] == "rollback_pending"
    assert service.store.get_user_assignment(user_id)["node_id"] == source


def test_scheduler_limits_active_jobs_and_switches_in_ready_order() -> None:
    from awb_cp.operator_migration import MigrationScheduler, MigrationCancelled

    scheduler = MigrationScheduler()
    first = scheduler.admit("b", batch=False)
    second = scheduler.admit("b", batch=True)
    third = scheduler.admit("b", batch=False)
    fourth = scheduler.admit("b", batch=True)
    with pytest.raises(ConflictError):
        scheduler.admit("b", batch=False)

    second.wait_to_switch(lambda: None)
    fourth.wait_to_switch(lambda: None)
    assert not first.switching

    waiting = Event()
    def cancel_after_wait():
        if waiting.is_set():
            raise MigrationCancelled()
        waiting.set()

    with pytest.raises(MigrationCancelled):
        third.wait_to_switch(cancel_after_wait)
    assert not scheduler.switch_queue
    second.close()
    third.wait_to_switch(lambda: None)
    first.close()
    third.close()
    fourth.close()
    assert not scheduler.targets


def test_50_gib_account_can_share_the_switch_limit(tmp_path, monkeypatch):
    transport = FakeTransport()
    transport.manifest_bytes = 50 * 1024**3
    transport.need_bytes = [transport.manifest_bytes, 0, 0]
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    job = service.store.create_migration(ctx["user"]["id"], source, target)
    other = service.migration_scheduler.admit(target, batch=False)
    other.wait_to_switch(lambda: None)
    slot = service.migration_scheduler.admit(target, batch=False)
    check = slot.wait_to_switch

    def verify_shared_switch(check_cancel):
        # Fail the test promptly if this migration cannot use the free switching slot.
        attempts = iter(range(2))
        def check_once():
            check_cancel()
            assert next(attempts) == 0, "50 GiB migration waited despite an available switching slot"
        check(check_once)

    monkeypatch.setattr(slot, "wait_to_switch", verify_shared_switch)
    try:
        run_migration(service, service.store, job, slot=slot)
        assert service.store.get_migration(job["id"])["state"] == "succeeded"
        assert slot.switching and other.switching
    finally:
        slot.close()
        other.close()


@pytest.mark.parametrize("low", ["bytes", "inodes"])
def test_scheduler_does_not_spend_another_jobs_reservation(low: str) -> None:
    from awb_cp.operator_migration import MigrationScheduler, MigrationCancelled

    transport = FakeTransport()
    scheduler = MigrationScheduler()
    first = scheduler.admit("b", batch=True)
    second = scheduler.admit("b", batch=True)
    if low == "bytes":
        transport.free_bytes = 1024**3 + 15
    else:
        transport.free_entries = 15
    first.reserve(transport, 10, 10, frozen=False, check_cancel=lambda: None)

    def cancel_wait():
        raise MigrationCancelled()

    with pytest.raises(MigrationCancelled):
        second.reserve(transport, 10, 10, frozen=False, check_cancel=cancel_wait)
    assert second.reserved is None
    first.close()
    second.reserve(transport, 10, 10, frozen=False, check_cancel=cancel_wait)
    second.close()
    assert not scheduler.targets


@pytest.mark.parametrize("low", ["bytes", "entries"])
def test_all_outstanding_reservations_count_and_cancel_frees_budget(low):
    from awb_cp.operator_migration import MigrationCancelled, MigrationScheduler

    scheduler = MigrationScheduler()
    slots = [scheduler.admit("b", batch=True) for _ in range(4)]
    transport = FakeTransport()
    if low == "bytes":
        transport.free_bytes = 1024**3 + 35
    else:
        transport.free_entries = 35
    for slot in slots[:3]:
        slot.reserve(transport, 10, 10, frozen=False, check_cancel=lambda: None)

    def cancel():
        raise MigrationCancelled()

    with pytest.raises(MigrationCancelled):
        slots[3].reserve(transport, 10, 10, frozen=False, check_cancel=cancel)
    slots[1].close()
    slots[3].reserve(transport, 10, 10, frozen=False, check_cancel=cancel)
    assert slots[3].reserved == (10, 10)


def test_switch_queue_serves_waiters_in_ready_order():
    from awb_cp.operator_migration import MigrationScheduler

    scheduler = MigrationScheduler()
    active_one, active_two, last_ready, first_ready = [scheduler.admit("b", batch=True) for _ in range(4)]
    active_one.wait_to_switch(lambda: None)
    active_two.wait_to_switch(lambda: None)
    first_queued, last_queued, first_switched, last_switched = (Event() for _ in range(4))

    def switch(slot, queued, switched):
        slot.wait_to_switch(queued.set)
        switched.set()

    first_worker = Thread(target=switch, args=(first_ready, first_queued, first_switched), daemon=True)
    last_worker = Thread(target=switch, args=(last_ready, last_queued, last_switched), daemon=True)
    first_worker.start()
    started_last = False
    closed_active_one = False
    try:
        assert first_queued.wait(5)
        last_worker.start()
        started_last = True
        assert last_queued.wait(5)
        active_one.close()
        closed_active_one = True
        assert first_switched.wait(5)
        assert not last_switched.is_set()
    finally:
        if not closed_active_one:
            active_one.close()
        active_two.close()
        first_worker.join(5)
        if started_last:
            last_worker.join(5)
    assert last_switched.is_set()
    first_ready.close()
    last_ready.close()
    assert not scheduler.switch_queue


def test_offline_target_stops_pending_batch_items(tmp_path):
    from awb_cp.operator_migration_batches import OperatorMigrationBatches

    service = _service(FakeTransport(), data_dir=tmp_path)
    ctx = _seed(service)
    source, target = ctx["nodes"]["a"], ctx["nodes"]["b"]
    items = [{"user_id": uid, "source_node_id": source, "source_revision": 1, "state": "queued"}
             for uid in (ctx["user"]["id"], "not-yet-started")]
    service.store.submit_migration_batch("mb_offline", target, "hash", items)
    service.store.update_node(target, status="offline")
    OperatorMigrationBatches(service, lambda _: None).run("mb_offline")
    batch = service.store.get_migration_batch("mb_offline")
    assert batch["state"] == "finished"
    assert all(item["state"] == "not_run" and "目标节点离线" in item["reason"] for item in batch["items"])
