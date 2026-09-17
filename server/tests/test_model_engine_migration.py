"""CP schema v5 → v6 → v7 → v8 迁移：模型属性按引擎拆表、分组绑定加 engine、删登记表。

v6 把「一个不分引擎的全局覆盖字典」改成「(engine, model_id) 各一份」；v8 再把模型
登记表整个删掉（模型在不在由当期上游目录回答），分组绑定去掉指向它的外键。这里直接
造一个 v5 的库，跑一次 ControlStore 初始化，再看迁移结果。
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


def _table_names(engine) -> set[str]:
    with engine.connect() as c:
        return {r[0] for r in c.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}


def test_v5_to_v8_migrates_overrides_drops_registry() -> None:
    engine = _v5_sqlite_engine()
    store = ControlStore(engine=engine)

    with engine.connect() as c:
        version = c.scalar(text("SELECT version FROM schema_meta WHERE component='control-plane'"))
        group_cols = {r[1] for r in c.execute(text("PRAGMA table_info(model_group_models)"))}
        override_cols = {r[1] for r in c.execute(text("PRAGMA table_info(model_overrides)"))}

    assert version == SCHEMA_VERSION == 10
    # v8：登记表整个删掉
    assert "models" not in _table_names(engine)
    # 分组绑定保留 engine 维度
    assert "engine" in group_cols
    # v8 给 model_overrides 加手工标记列
    assert "is_manual" in override_cols
    # v7 把 model_overrides 上的人工档位列删掉（档位改走探测）。
    assert "efforts" not in override_cols
    assert "default_effort" not in override_cols

    # 存量覆盖搬到 claude 名下，一个字段不丢
    assert store.model_override_map(engine="claude") == {
        "gw-opus": {"display_name": "旧名", "context_window": 200_000, "oneshot": True},
        "hand-added": {"context_window": 128_000},
    }
    # Codex 侧不继承 —— 旧覆盖是 Claude 管理员手工加的
    assert store.model_override_map(engine="codex") == {}

    # 旧绑定原样保留（值就是模型 id 字符串，不再挂外键）
    assert [(g["id"], g["model_ids"]) for g in store.list_model_groups()] == [
        ("g1", {"claude": ["gw-opus"]})
    ]


def test_v8_upgrade_is_idempotent() -> None:
    """升级后再开一次不该重复搬、也不该因 models 已删而报错。"""
    engine = _v5_sqlite_engine()
    first = ControlStore(engine=engine)
    assert first.model_override_map(engine="claude")["gw-opus"]["display_name"] == "旧名"

    second = ControlStore(engine=engine)
    assert second.model_override_map(engine="claude")["gw-opus"]["display_name"] == "旧名"
    assert second.model_override_map(engine="codex") == {}


def test_v8_upgrade_preserves_change_made_after_first_run() -> None:
    """升级后管理员改过的值，再跑一次迁移不能被旧数据盖回去。"""
    engine = _v5_sqlite_engine()
    store = ControlStore(engine=engine)
    store.set_model_attributes("gw-opus", engine="claude", display_name_override="新名")
    ControlStore(engine=engine)
    assert store.model_override_map(engine="claude")["gw-opus"]["display_name"] == "新名"


def test_fresh_store_has_engine_dimension_and_no_registry() -> None:
    """全新库直接就是本版：没有登记表，覆盖表主键带 engine。"""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)
    store = ControlStore(engine=engine)
    with engine.connect() as c:
        pk = [r[1] for r in c.execute(text("PRAGMA table_info(model_overrides)")) if r[5]]
    assert pk == ["engine", "model_id"]
    assert "models" not in _table_names(engine)

    group = store.create_model_group(name="g")
    # 绑定不再要求「模型已登记」：目录里此刻有什么由上游决定。
    updated = store.set_model_group_models(group["id"], {"codex": ["gw-opus"]})
    assert updated["model_ids"] == {"codex": ["gw-opus"]}


def test_group_binding_rejects_unknown_engine() -> None:
    """拼错引擎名要报错，不能静默存成一个空分组。"""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)
    store = ControlStore(engine=engine)
    group = store.create_model_group(name="g")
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
        service.update_runtime_settings({"sessions_max_live": 7})

    settings_out = store.get_platform_setting("runtime.config")["settings"]
    assert settings_out["model_groups"] == {
        "g1": {"claude": ["gw-opus"], "codex": ["gw-opus"]}
    }


def test_legacy_ccmgr_session_keys_migrate_to_engine_neutral(tmp_path: Path) -> None:
    """存量 runtime.config 里的 ccmgr_* 会话策略要迁成 sessions_* 并删掉旧键。

    会话上限改成跨引擎共享后键名变了；控制面读的是自己那份 runtime.config，
    不迁就永远读不到新键 —— 管理端显示为空、节点拿不到值。这是升级路径，必须验。
    旧空闲/回收间隔键没有目标（那两个策略已删），迁移时直接丢弃。
    """
    from awb_common.config import Settings
    from awb_cp.service import ControlPlaneService
    from test_control_plane import sqlite_control_store

    store = sqlite_control_store()
    settings = Settings(role="control-plane", data_dir=tmp_path, admin_token="t")
    service = ControlPlaneService(store=store, signer=None, settings=settings)  # type: ignore[arg-type]

    # 模拟升级前存下来的旧形状：只有 ccmgr_*，没有 sessions_*
    current = service.runtime_config()
    current["settings"].pop("sessions_max_live", None)
    current["settings"]["ccmgr_max_live_sessions"] = 11
    # 已删除的空闲 + 回收间隔键：出现在旧配置里也不能带进来
    current["settings"]["ccmgr_idle_reap_interval_ms"] = 30_000
    current["settings"]["ccmgr_session_idle_ms"] = 900_000
    store.set_platform_setting("runtime.config", current, updated_by="bootstrap")

    out = service.runtime_config()["settings"]
    assert out["sessions_max_live"] == 11
    for stale in (
        "ccmgr_max_live_sessions",
        "ccmgr_session_idle_ms",
        "ccmgr_idle_reap_interval_ms",
    ):
        assert stale not in out
    assert "sessions_idle_ms" not in out
    assert "sessions_reap_interval_ms" not in out
    # 管理端读出来的策略块也要是真值，不能是 null
    policy = service.platform_settings()["session_policy"]
    assert policy["max_live"] == 11
    assert "idle_ms" not in policy
    assert "reap_interval_ms" not in policy
