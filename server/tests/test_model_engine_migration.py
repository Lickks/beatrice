"""CP schema v5 → v6 迁移：模型属性按引擎拆表 + 分组绑定加 engine。

v6 把「一个不分引擎的全局覆盖字典」改成「(engine, model_id) 各一份」。升级后
管理端不该看到覆盖凭空消失，两个引擎的绑定也不该互相串。这里直接造一个 v5 的库，
跑一次 ControlStore 初始化，再看迁移结果。
"""

from __future__ import annotations

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import StaticPool

from awb_cp.control_store import SCHEMA_VERSION, ControlStore


def _v5_sqlite_engine():
    """建一个 schema v5 的 SQLite 库：models 带属性列，分组绑定不带 engine。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _enable_foreign_keys(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    with engine.begin() as c:
        c.execute(text(
            "CREATE TABLE models ("
            "id VARCHAR(190) PRIMARY KEY, display_name VARCHAR(256), "
            "origin VARCHAR(32) NOT NULL DEFAULT 'gateway', first_seen_at VARCHAR(40) NOT NULL, "
            "last_seen_at VARCHAR(40), display_name_override VARCHAR(128), context_window INT, "
            "efforts JSON, default_effort VARCHAR(16), "
            "is_oneshot TINYINT(1) NOT NULL DEFAULT 0, updated_at VARCHAR(40) NOT NULL)"
        ))
        c.execute(text(
            "CREATE TABLE model_groups ("
            "id VARCHAR(64) PRIMARY KEY, name VARCHAR(128) NOT NULL, description VARCHAR(512), "
            "created_at VARCHAR(40) NOT NULL, updated_at VARCHAR(40) NOT NULL)"
        ))
        c.execute(text(
            "CREATE TABLE model_group_models ("
            "group_id VARCHAR(64) NOT NULL, model_id VARCHAR(190) NOT NULL, "
            "created_at VARCHAR(40) NOT NULL, PRIMARY KEY (group_id, model_id))"
        ))
        c.execute(text(
            "CREATE TABLE schema_meta ("
            "component VARCHAR(64) PRIMARY KEY, version INT NOT NULL, updated_at VARCHAR(40) NOT NULL)"
        ))
        # 存量：一条探测到的模型带覆盖，一条管理端手工添加的；一个分组绑了一个模型。
        c.execute(text(
            "INSERT INTO models (id, origin, first_seen_at, updated_at, display_name_override, "
            "context_window, is_oneshot) VALUES ('gw-opus','gateway','t','t','旧名',200000,1)"
        ))
        c.execute(text(
            "INSERT INTO models (id, origin, first_seen_at, updated_at, context_window) "
            "VALUES ('hand-added','manual','t','t',128000)"
        ))
        c.execute(text("INSERT INTO model_groups (id,name,description,created_at,updated_at) VALUES ('g1','组一',NULL,'t','t')"))
        c.execute(text("INSERT INTO model_group_models (group_id,model_id,created_at) VALUES ('g1','gw-opus','t')"))
        c.execute(text("INSERT INTO schema_meta VALUES ('control-plane',5,'t')"))
    return engine


def test_v5_to_v6_migrates_overrides_and_groups() -> None:
    engine = _v5_sqlite_engine()
    store = ControlStore(engine=engine)

    with engine.connect() as c:
        version = c.scalar(text("SELECT version FROM schema_meta WHERE component='control-plane'"))
        model_cols = {r[1] for r in c.execute(text("PRAGMA table_info(models)"))}
        group_cols = {r[1] for r in c.execute(text("PRAGMA table_info(model_group_models)"))}

    assert version == SCHEMA_VERSION == 6
    # 旧属性列全部删干净，不留第二个事实源
    assert "display_name_override" not in model_cols
    assert "context_window" not in model_cols
    assert "is_oneshot" not in model_cols
    assert "engine" in group_cols

    # 存量覆盖搬到 claude 名下，一个字段不丢
    assert store.model_override_map(engine="claude") == {
        "gw-opus": {"display_name": "旧名", "context_window": 200_000, "oneshot": True},
        "hand-added": {"context_window": 128_000},
    }
    # Codex 侧不继承 —— 旧覆盖是 Claude 管理员手工加的
    assert store.model_override_map(engine="codex") == {}

    # 登记行还在，来源不变
    assert {row["id"]: row["origin"] for row in store.list_model_registry()} == {
        "gw-opus": "gateway",
        "hand-added": "manual",
    }
    # 旧绑定归 claude
    assert [(g["id"], g["model_ids"]) for g in store.list_model_groups()] == [
        ("g1", {"claude": ["gw-opus"]})
    ]


def test_v6_upgrade_is_idempotent() -> None:
    """升级后再开一次不该重复搬或报错（重复执行安全）。"""
    engine = _v5_sqlite_engine()
    first = ControlStore(engine=engine)
    assert first.model_override_map(engine="claude")["gw-opus"]["display_name"] == "旧名"

    second = ControlStore(engine=engine)
    assert second.model_override_map(engine="claude")["gw-opus"]["display_name"] == "旧名"
    assert second.model_override_map(engine="codex") == {}


def test_v6_upgrade_preserves_change_made_after_first_run() -> None:
    """升级后管理员改过的值，再跑一次迁移不能被旧数据盖回去。"""
    engine = _v5_sqlite_engine()
    store = ControlStore(engine=engine)
    store.set_model_attributes("gw-opus", engine="claude", display_name_override="新名")
    ControlStore(engine=engine)
    assert store.model_override_map(engine="claude")["gw-opus"]["display_name"] == "新名"


def test_fresh_v6_store_has_engine_dimension() -> None:
    """全新库直接就是 v6：没有旧表要改，分组绑定带上 engine 主键。"""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)
    store = ControlStore(engine=engine)
    with engine.connect() as c:
        pk = [r[1] for r in c.execute(text("PRAGMA table_info(model_overrides)")) if r[5]]
    assert pk == ["engine", "model_id"]

    group = store.create_model_group(name="g")
    store.sync_models([{"id": "gw-opus"}], origin="gateway")
    updated = store.set_model_group_models(group["id"], {"codex": ["gw-opus"]})
    assert updated["model_ids"] == {"codex": ["gw-opus"]}


def test_group_binding_rejects_unknown_engine() -> None:
    """拼错引擎名要报错，不能静默存成一个空分组。"""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)
    store = ControlStore(engine=engine)
    group = store.create_model_group(name="g")
    store.sync_models([{"id": "gw-opus"}], origin="gateway")
    with pytest.raises(ValueError):
        store.set_model_group_models(group["id"], {"claud": ["gw-opus"]})


def test_legacy_group_wire_shape_is_normalized_on_write() -> None:
    """升级前写进 runtime.config 的分组是旧形状 {gid: [id]}。

    节点或 CP 只要跑一次写操作（改任何运行设置都会重算这份配置），旧形状不能把
    写入整个挡下来 —— 就地补成两个引擎都有，等价于升级前的语义。
    """
    from pathlib import Path
    from awb_common.config import Settings
    from awb_cp.control_store import ControlStore
    from awb_cp.service import ControlPlaneService
    from test_control_plane import sqlite_control_store
    import tempfile

    store = sqlite_control_store()
    with tempfile.TemporaryDirectory() as tmp:
        settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="t")
        service = ControlPlaneService(store=store, signer=None, settings=settings)  # type: ignore[arg-type]
        # 先走真实 bootstrap 生成一份完整配置，再把分组改成升级前的旧形状
        current = service.runtime_config()
        current["settings"]["model_groups"] = {"g1": ["gw-opus"]}
        store.set_platform_setting("runtime.config", current, updated_by="bootstrap")
        service.update_runtime_settings({"ccmgr_max_live_sessions": 7})

    settings_out = store.get_platform_setting("runtime.config")["settings"]
    assert settings_out["model_groups"] == {
        "g1": {"claude": ["gw-opus"], "codex": ["gw-opus"]}
    }


# --- Codex 目录：真实 Responses 能力探测（不再镜像 Claude 名录） ---


def _stub_codex_gateway(models: list[dict]) -> None:
    from awb_common.engine import models as modelsmod

    modelsmod.invalidate_gateway_models_cache()


def test_codex_catalog_drops_models_responses_cannot_serve(monkeypatch) -> None:
    """网关列着、但 Responses 协议确定供不出来的模型要从 Codex 目录里去掉。"""
    from awb_common.engine import models as modelsmod, engine_auth
    import awb_common.engine.model_connection_test as mct

    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda: "https://gw.example")
    monkeypatch.setattr(modelsmod, "_gateway_key", lambda: "k")
    monkeypatch.setattr(
        modelsmod, "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude": (
            [{"id": "good-model"}, {"id": "no-channel-model"}], None,
        ),
    )
    modelsmod.invalidate_codex_probe_cache()

    def fake_probe(model_id: str, *, timeout_sec: float | None = None):
        if model_id == "no-channel-model":
            return {"ok": False, "code": "MODEL_NOT_FOUND", "status": 503, "detail": "no available channel"}
        return {"ok": True, "code": None, "status": 200, "detail": "ok"}

    monkeypatch.setattr(mct, "test_codex_model_responses", fake_probe)
    payload = modelsmod.list_models(engine="codex", force_refresh=True)
    ids = {m["id"] for m in payload["models"]}
    assert ids == {"good-model"}


def test_codex_catalog_keeps_models_when_probe_is_inconclusive(monkeypatch) -> None:
    """探测没探明白（超时等）不该把模型藏掉 —— 一次抖动不能清空选择器。"""
    from awb_common.engine import models as modelsmod, engine_auth
    import awb_common.engine.model_connection_test as mct

    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda: "https://gw.example")
    monkeypatch.setattr(modelsmod, "_gateway_key", lambda: "k")
    monkeypatch.setattr(
        modelsmod, "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude": ([{"id": "slow-model"}], None),
    )
    modelsmod.invalidate_codex_probe_cache()
    monkeypatch.setattr(
        mct, "test_codex_model_responses",
        lambda model_id, timeout_sec=None: {"ok": False, "code": "TIMEOUT", "status": None, "detail": "timed out"},
    )
    payload = modelsmod.list_models(engine="codex", force_refresh=True)
    assert {m["id"] for m in payload["models"]} == {"slow-model"}


def test_codex_catalog_hot_path_does_not_probe(monkeypatch) -> None:
    """开会话的热路径（force_refresh=False）只读缓存，不发真实请求。"""
    from awb_common.engine import models as modelsmod, engine_auth
    import awb_common.engine.model_connection_test as mct

    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda: "https://gw.example")
    monkeypatch.setattr(modelsmod, "_gateway_key", lambda: "k")
    monkeypatch.setattr(
        modelsmod, "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude": ([{"id": "m1"}], None),
    )
    modelsmod.invalidate_codex_probe_cache()
    calls: list[str] = []

    def fail_probe(model_id: str, *, timeout_sec: float | None = None):
        calls.append(model_id)
        raise AssertionError("hot path must not probe")

    monkeypatch.setattr(mct, "test_codex_model_responses", fail_probe)
    # 缓存为空 + 不刷新 = 不发请求、按可用放行
    payload = modelsmod.list_models(engine="codex", force_refresh=False)
    assert {m["id"] for m in payload["models"]} == {"m1"}
    assert calls == []


def test_codex_probe_verdict_caches_definitive_result(monkeypatch) -> None:
    """确定性结论进缓存，重复读不再打请求。"""
    from awb_common.engine import models as modelsmod
    import awb_common.engine.model_connection_test as mct

    modelsmod.invalidate_codex_probe_cache()
    calls: list[str] = []

    def probe(model_id: str, *, timeout_sec: float | None = None):
        calls.append(model_id)
        return {"ok": False, "code": "MODEL_NOT_FOUND", "status": 503, "detail": "no channel"}

    monkeypatch.setattr(mct, "test_codex_model_responses", probe)
    first = modelsmod._codex_probe_verdict("x", "https://gw.example", allow_probe=True)
    second = modelsmod._codex_probe_verdict("x", "https://gw.example", allow_probe=True)
    assert first is False and second is False
    assert calls == ["x"]  # 第二次命中缓存
    modelsmod.invalidate_codex_probe_cache()
