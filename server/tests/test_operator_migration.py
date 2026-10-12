"""用户跨节点迁移：预检、阶段机、翻归属时序、失败回滚方向。

编排与传输分开，所以这里用假 transport 就能把「先搬完再翻归属」「翻之前失败清目标、
翻之后失败翻回源」这些时序全部覆盖，不必起真节点。行导入导出那半边在
``test_operator_transfer.py``。

L1 层：真 ControlStore（SQLite 内存库）+ 真 ControlPlaneService，只有 transport 是假的。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import StaticPool

from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_cp.control_store import ConflictError, ControlStore, SCHEMA_VERSION
from awb_cp.operator_migration import MigrationError, _verify_counts, build_plan, run_migration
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
    """记录调用顺序的假传输；可注入各阶段失败。"""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.operators_root = "/data"
        self.fail_on: str = ""
        self.rows = {
            "workspaces": 1,
            "sessions": 2,
            "turns": 3,
            "compliance_hits": 4,
            "usage_daily": 5,
            "usage_turn_group_days": 6,
            "usage_session_days": 7,
            "compliance_daily": 8,
        }
        self.stopped: list[tuple[str, str]] = []
        self.free_bytes: int | None = 100 * 1024**3
        self.user_bytes = 1024**3
        self.files = 9
        self.imported_files = 9

    def _maybe_fail(self, name: str) -> None:
        if self.fail_on == name:
            raise RuntimeError(f"boom at {name}")

    def node_status(self, node_id: str) -> dict[str, Any]:
        return {
            "operators_root": self.operators_root,
            "data_dir": "/data",
            "data_dir_free_bytes": self.free_bytes,
            "operators_root_free_bytes": self.free_bytes,
        }

    def user_data_size(self, node_id: str, user_id: str) -> dict[str, Any]:
        return {"ok": True, "bytes": self.user_bytes}

    def stop_runtime(self, node_id: str, user_id: str) -> Any:
        self.calls.append(f"stop:{node_id}")
        self.stopped.append((node_id, user_id))
        self._maybe_fail("stop_runtime")
        return {"ok": True}

    def evict_source(self, node_id: str, user_id: str) -> Any:
        self.calls.append(f"evict:{node_id}")
        self._maybe_fail("evict_source")
        return {"ok": True}

    def export_user(self, node_id: str, user_id: str) -> dict[str, Any]:
        self.calls.append("export")
        self._maybe_fail("export_user")
        return {
            "ok": True,
            "archive_path": f"/data/transfer/{user_id}.tar.gz",
            "personal_root": "/data/operators/alice",
            "operators_root": self.operators_root,
            "sha256": "a" * 64,
            "archive_bytes": 123,
            "files": self.files,
            "rows": dict(self.rows),
        }

    def download_archive(self, node_id: str, archive_path: str, dest: Path) -> None:
        self.calls.append("download")
        self._maybe_fail("download_archive")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"archive")

    def cleanup_archive(self, node_id: str, archive_path: str) -> Any:
        self.calls.append("cleanup_archive")
        return {"ok": True}

    def push_projection(self, node_id: str, user: dict[str, Any]) -> Any:
        self.calls.append(f"projection:{node_id}")
        return {"ok": True}

    def upload_archive(
        self, node_id: str, local_path: Path, *, user_id: str, sha256: str | None, source_root: str | None
    ) -> dict[str, Any]:
        self.calls.append("upload")
        self._maybe_fail("upload_archive")
        return {"ok": True, "rows": dict(self.rows), "files_total": self.imported_files}

    def clear_user_data(self, node_id: str, user_id: str) -> Any:
        self.calls.append(f"clear:{node_id}")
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
        "turns": 3,
        "compliance_hits": 4,
        "usage_daily": 5,
        "usage_turn_group_days": 6,
        "usage_session_days": 7,
        "compliance_daily": 8,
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
    _verify_counts({"workspaces": 1, "sessions": 2, "turns": 3}, counts)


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

    run_migration(service, service.store, migration, local_dir=tmp_path / "migrations")

    row = service.store.get_migration(migration["id"])
    assert row is not None
    assert row["state"] == "succeeded"
    assert row["phase"] == "done"
    # 归属切到目标节点，revision +1
    assignment = service.store.get_user_assignment(user_id)
    assert assignment is not None and assignment["node_id"] == ctx["nodes"]["b"]
    assert assignment["revision"] == 2
    # 数据落地（upload）必须早于翻归属：翻归属后才有第二个 projection:b
    upload_idx = transport.calls.index("upload")
    flip_push_idx = max(i for i, c in enumerate(transport.calls) if c == f"projection:{ctx['nodes']['b']}")
    assert upload_idx < flip_push_idx
    # 冻结就把源节点摘掉（导出之前），翻完归属再兜底摘一次
    evicts = [i for i, c in enumerate(transport.calls) if c == f"evict:{ctx['nodes']['a']}"]
    assert len(evicts) == 2
    assert evicts[0] < transport.calls.index("export")
    assert evicts[1] > flip_push_idx


def test_run_migration_failure_before_flip_clears_target_not_source(tmp_path: Path) -> None:
    transport = FakeTransport()
    transport.fail_on = "upload_archive"
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    migration = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    run_migration(service, service.store, migration, local_dir=tmp_path / "migrations")

    row = service.store.get_migration(migration["id"])
    assert row is not None and row["state"] == "failed"
    assert row["flipped"] is False
    # 归属没翻
    assignment = service.store.get_user_assignment(user_id)
    assert assignment is not None and assignment["node_id"] == ctx["nodes"]["a"]
    # 回收的是目标节点，源节点一次都没清
    assert f"clear:{ctx['nodes']['b']}" in transport.calls
    assert f"clear:{ctx['nodes']['a']}" not in transport.calls


def test_run_migration_failure_after_flip_flips_back_to_source(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    user_id = ctx["user"]["id"]
    migration = service.store.create_migration(user_id, ctx["nodes"]["a"], ctx["nodes"]["b"])

    # 在 flip 之后（翻归属成功后的推投影）注入失败。provision 阶段对目标也推过一次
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

    run_migration(service, service.store, migration, local_dir=tmp_path / "migrations")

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
    assert version == SCHEMA_VERSION == 12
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
    assert version == SCHEMA_VERSION == 12
    assert "control_sessions" not in tables, "v10 必须把会话表删掉"
    assert {"session_epoch", "last_login_at"} <= user_cols
    assert last_login_at == "2026-01-04T00:00:00+00:00"


def test_production_sql_matches_python_migration_schema() -> None:
    """建库脚本与 Python 建表一致，且这次的迁移表有配套 ALTER。"""
    sql_dir = Path(__file__).resolve().parents[2] / "deploy" / "production" / "sql"
    init_sql = (sql_dir / "init-schema-control.sql").read_text(encoding="utf-8")
    assert "CREATE TABLE IF NOT EXISTS operator_migrations" in init_sql
    assert "session_epoch" in init_sql
    assert "control_sessions" not in init_sql, "v10 起不再有会话表"
    assert f"'control-plane', {SCHEMA_VERSION}," in init_sql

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
    assert f"'control-plane', {SCHEMA_VERSION}," in alter_text



def test_http_transport_end_to_end_through_real_app(tmp_path: Path) -> None:
    """真 CP app + patch urlopen：走完 plan → migrate → status，覆盖 HTTP 传输实现。

    这一段专门验真 transport 的 URL 拼接、admin token 头、以及归档的流式取/收
    （download 复制 body、upload 发文件体），这些是本改动里唯一的新 I/O。
    """
    import base64
    import json
    from unittest.mock import patch

    from fastapi.testclient import TestClient

    from awb_cp.app import create_control_plane_app

    store = _store()
    tmp = tmp_path

    class NodeResponse:
        def __init__(self, payload: Any = None, body: bytes = b"") -> None:
            self.payload = payload
            self._body = body
            self._offset = 0

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def read(self, size: int = -1) -> bytes:
            data = (
                json.dumps(self.payload).encode("utf-8")
                if self.payload is not None
                else self._body
            )
            if size is None or size < 0:
                chunk = data[self._offset :]
                self._offset = len(data)
                return chunk
            chunk = data[self._offset : self._offset + size]
            self._offset += len(chunk)
            return chunk

    seen: list[dict] = []

    def urlopen(request, timeout=0):
        url = request.full_url
        auth = request.get_header("Authorization") or ""
        token = auth.split(" ", 1)[1] if " " in auth else ""
        claims = {}
        if token:
            part = token.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
        method = ""
        body: bytes = b""
        if request.data:
            body = request.data
            try:
                method = json.loads(body).get("method", "")
            except (ValueError, TypeError):
                method = ""  # 文件体（归档上传）
        seen.append({"url": url, "method": method, "claims": claims, "auth": auth})

        if "/transfer/archive" in url:
            return NodeResponse(body=b"ARCHIVE-BYTES")
        if "/transfer/import" in url:
            return NodeResponse(payload={"result": {"ok": True, "rows": {"workspaces": 1, "sessions": 2, "turns": 3}}})
        if method == "node_status":
            return NodeResponse(payload={"result": {"operators_root": "/data", "data_dir": "/data"}})
        if method == "user_data_export":
            return NodeResponse(
                payload={
                    "result": {
                        "ok": True,
                        "archive_path": "/data/transfer/alice.tar.gz",
                        "personal_root": "/data/operators/alice",
                        "operators_root": "/data",
                        "sha256": "a" * 64,
                        "archive_bytes": 13,
                        "rows": {"workspaces": 1, "sessions": 2, "turns": 3},
                    }
                }
            )
        return NodeResponse(payload={"result": {"ok": True}})

    with (
        patch("awb_cp.control_store.ControlStore", return_value=store),
        patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen),
    ):
        settings = Settings(
            role="control-plane",
            data_dir=tmp,
            admin_token="admin-test",
            control_signing_key_path=tmp / "signing.key",
            node_admin_token_ttl_sec=3600,
        )
        client = TestClient(create_control_plane_app(settings))
        service = client.app.state.control_plane
        nodes = {}
        for name in ("node-a", "node-b"):
            nodes[name] = service.create_node(name=name, public_url=f"https://{name}.example")["node"]["id"]
        for node_id in nodes.values():
            store.update_node(node_id, status="online", config_sync_status="applied")
        user = service.create_user(
            username="alice", password="password-123", node_id=nodes["node-a"]
        )["user"]
        headers = {"Authorization": "Bearer admin-test"}

        plan = client.post(
            "/rpc",
            headers=headers,
            json={"method": "admin_operator_migration_plan", "params": {"user_id": user["id"], "node_id": nodes["node-b"]}},
        )
        assert plan.status_code == 200, plan.text
        assert plan.json()["result"]["blockers"] == []

        # 同步跑真 transport（不启后台线程）：SQLite 静态池是单连接，主线程轮询与
        # 后台线程会抢同一条连接。编排本身的线程语义由假 transport 的用例覆盖。
        from awb_cp.operator_migration import run_migration

        migration = store.create_migration(user["id"], nodes["node-a"], nodes["node-b"])
        run_migration(service, store, migration, local_dir=tmp / "migrations")

        resp = client.post(
            "/rpc",
            headers=headers,
            json={"method": "admin_operator_migration_status", "params": {"migration_id": migration["id"]}},
        )
        status = resp.json()["result"]["migration"]
        assert status is not None and status["state"] == "succeeded", status
        assert store.get_user_assignment(user["id"])["node_id"] == nodes["node-b"]

        urls = [s["url"] for s in seen]
        assert any("/internal/admin/transfer/archive?archive_path=" in u for u in urls)
        assert any("/internal/admin/transfer/import?user_id=" in u for u in urls)
        # 节点 admin token 都带对了 audience
        node_admin = [s for s in seen if "/transfer/" in s["url"]]
        assert all(s["claims"].get("aud") == "node-admin" for s in node_admin)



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
    assert user_id not in projected(node_a)

    transport.fail_on = "upload_archive"
    run_migration(service, service.store, migration, local_dir=tmp_path / "migrations")

    assert service.store.get_migration(migration["id"])["state"] == "failed"
    assert user_id in projected(node_a)
    assert transport.calls.index(f"projection:{node_a}") > transport.calls.index(f"clear:{node_b}")


def test_migration_fails_when_target_file_count_differs(tmp_path: Path) -> None:
    transport = FakeTransport()
    transport.imported_files = transport.files - 1
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    migration = service.store.create_migration(ctx["user"]["id"], ctx["nodes"]["a"], ctx["nodes"]["b"])

    run_migration(service, service.store, migration, local_dir=tmp_path / "migrations")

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


def test_build_plan_blocks_when_disk_too_small(tmp_path: Path) -> None:
    transport = FakeTransport()
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    params = {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]}

    plan = build_plan(service, params)
    assert plan["blockers"] == [] and plan["user_bytes"] == transport.user_bytes

    # 目标节点要放归档 + 解包暂存，约两倍账号体积，再留 1 GiB 余量
    gib = 1024**3
    transport.node_status = lambda node_id: {
        "operators_root": "/data",
        "data_dir_free_bytes": 100 * gib if node_id == ctx["nodes"]["a"] else 2 * transport.user_bytes + gib - 1,
        "operators_root_free_bytes": 100 * gib,
    }
    assert build_plan(service, params)["blockers"] == ["target_disk_insufficient"]

    transport.node_status = lambda node_id: {
        "operators_root": "/data",
        "data_dir_free_bytes": transport.user_bytes if node_id == ctx["nodes"]["a"] else 100 * gib,
        "operators_root_free_bytes": 100 * gib,
    }
    assert build_plan(service, params)["blockers"] == ["source_disk_insufficient"]


def test_build_plan_only_warns_when_node_cannot_report_disk(tmp_path: Path) -> None:
    transport = FakeTransport()
    transport.free_bytes = None
    service = _service(transport, data_dir=tmp_path)
    ctx = _seed(service)
    params = {"user_id": ctx["user"]["id"], "node_id": ctx["nodes"]["b"]}
    plan = build_plan(service, params)
    assert plan["blockers"] == [] and "disk_check_unavailable" in plan["warnings"]

    def old_node(node_id: str, user_id: str) -> dict[str, Any]:
        raise ControlPlaneError("unknown method: user_data_size")

    transport.user_data_size = old_node  # type: ignore[assignment]
    plan = build_plan(service, params)
    assert plan["blockers"] == [] and plan["warnings"] == ["disk_check_unavailable"]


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
        store.create_migration(user["id"], node_a, node_b)
        pushed.clear()

        assert service.push_projection(node_a, user) == {"ok": True, "skipped": "user_migrating"}
        assert pushed == []
        service.push_projection(node_b, user)
        assert pushed and "b.example" in pushed[0]
