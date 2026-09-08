#!/usr/bin/env python3
"""引擎标识的单一真源、session_create 的枚举校验、turns.engine 落库形态。

这三条都不需要 MySQL：枚举校验在写库之前就抛，DDL / 迁移 / INSERT 三处是否同步
可以直接读源码判断——真正跑 SQL 的那部分在 test_resume_and_compact.py。
"""

from __future__ import annotations

import inspect
import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import (  # noqa: E402
    DEFAULT_ENGINE,
    ENGINE_CLAUDE,
    ENGINE_CODEX,
    VALID_ENGINES,
)
from awb_common.store.base import Store  # noqa: E402
from awb_common.store.models import NODE_INDEXES, TurnRow  # noqa: E402
from awb_common.store.schema import SCHEMA_VERSION  # noqa: E402
from awb_common.store.types import AuthContext, Operator, Workspace  # noqa: E402


def _operator_and_workspace() -> tuple[Operator, Workspace]:
    operator = Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root="/data/operators/alice",
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
    )
    workspace = Workspace(
        id="ws_1",
        operator_id="op_1",
        name="default",
        path="/data/operators/alice/workspaces/default",
        created_at="2026-01-01T00:00:00+08:00",
    )
    return operator, workspace


def test_engine_constants_are_single_sourced() -> None:
    """CP 的模型目录与执行节点的会话表判的是同一个 engine，取值只有一份。"""
    assert VALID_ENGINES == (ENGINE_CLAUDE, ENGINE_CODEX)
    assert DEFAULT_ENGINE == ENGINE_CLAUDE

    from awb_cp import model_catalog

    assert model_catalog.VALID_ENGINES is VALID_ENGINES
    assert model_catalog.DEFAULT_ENGINE is DEFAULT_ENGINE


def test_create_session_rejects_unknown_engine_before_touching_db() -> None:
    """未知 engine 必须在写库之前就抛。不校验的话 "cODEX" 会原样落库，之后每一处
    按 engine == "codex" 分流的判断都静默走进 claude 分支。"""
    store = Store.__new__(Store)  # 不建连接：校验发生在 _session() 之前
    operator, workspace = _operator_and_workspace()

    for bad in ("cODEX", "Claude", "CODEX", "gpt", "", " claude"):
        try:
            store.create_session(operator, workspace, title="t", engine=bad)
        except ValueError as e:
            assert "engine" in str(e), e
        else:  # pragma: no cover
            raise AssertionError(f"engine={bad!r} 应当被拒")


def test_turns_engine_column_declared_migrated_and_written() -> None:
    """turns.engine 三处必须同步：建表 DDL、老库迁移、INSERT 列表。

    少任何一处的失败方式都不是报错：新库有列但从不写值，或老库升级后 INSERT 报
    unknown column。
    """
    column = TurnRow.__table__.c.engine
    assert column.type.length == 64, "turns.engine 是 VARCHAR(64)"
    assert column.nullable is False
    assert column.server_default.arg == "claude", "turns 建表要带 engine 默认值"

    migration = inspect.getsource(Store._migrate_turns_usage_columns)
    assert '"engine"' in migration, "老库升级要补 engine 列"

    record = inspect.getsource(Store.record_usage)
    assert "engine=engine," in record, "INSERT 要带 engine"

    # schema 版本跟着表结构走，DBA 靠它判断某个库到第几版。
    assert SCHEMA_VERSION == 5


def test_production_sql_matches_python_schema() -> None:
    """建库脚本与 Python 建表必须一致，且这次的列有配套 ALTER。"""
    sql_dir = _SERVER.parent / "deploy" / "production" / "sql"
    init_node = (sql_dir / "init-schema-node.sql").read_text(encoding="utf-8")
    assert init_node.count("engine VARCHAR(64) NOT NULL DEFAULT 'claude'") == 2, (
        "sessions 与 turns 两张表都要有 engine 列"
    )
    # 版本号不再各写各的：直接和 Python 常量对拍，漏改一边就红。
    assert f"'execution-node', {SCHEMA_VERSION}," in init_node

    alter = sql_dir / "alter-node-1.1.0-to-1.2.0.sql"
    assert alter.is_file(), "新增列必须配一份 ALTER 脚本"
    alter_text = alter.read_text(encoding="utf-8")
    assert "ALTER TABLE turns ADD COLUMN engine" in alter_text
    assert "'execution-node', 4," in alter_text, "这份 ALTER 定格在它当时的版本"

    # v5 的索引：Python 里声明了，建库脚本和 ALTER 脚本就都得有。少任何一处的
    # 失败方式都不是报错 —— 新库有索引老库没有，报表在老库上悄悄慢十几倍。
    assert "idx_turn_created" in {index.name for index in NODE_INDEXES}
    assert "KEY idx_turn_created (created_at)" in init_node
    alter_v5 = sql_dir / "alter-node-1.2.0-to-1.3.0.sql"
    assert alter_v5.is_file(), "新增索引必须配一份 ALTER 脚本"
    alter_v5_text = alter_v5.read_text(encoding="utf-8")
    assert "CREATE INDEX idx_turn_created ON turns (created_at)" in alter_v5_text
    assert f"'execution-node', {SCHEMA_VERSION}," in alter_v5_text


class _StubStore:
    """只实现 usage_report 会碰到的三个方法。"""

    def __init__(self, rows: list[dict[str, object]]) -> None:
        self.rows = rows
        self.recorded: dict[str, object] = {}

    def list_sessions(self, _operator: Operator) -> list[dict[str, object]]:
        return self.rows

    def get_session(self, _operator: Operator, session_id: str) -> dict[str, object] | None:
        return next((r for r in self.rows if r["id"] == session_id), None)

    def find_session_by_desktop_id(
        self, operator: Operator, desktop_session_id: str
    ) -> dict[str, object] | None:
        return Store.find_session_by_desktop_id(self, operator, desktop_session_id)  # type: ignore[arg-type]

    def record_usage(self, _operator: Operator, **kwargs: object) -> dict[str, object]:
        self.recorded = kwargs
        return {"id": "turn_1", "engine": kwargs.get("engine")}


def _usage_report(rows: list[dict[str, object]], params: dict[str, object]) -> _StubStore:
    from awb_node.rpc import RpcRouter

    router = RpcRouter.__new__(RpcRouter)
    store = _StubStore(rows)
    router.store = store  # type: ignore[attr-defined]
    operator, _ = _operator_and_workspace()
    router.usage_report(AuthContext(kind="operator", operator=operator), params)
    return store


def test_usage_report_derives_codex_engine_without_awb_session_id() -> None:
    """codex 的用量上报不带 awb_session_id —— 引擎必须靠 desktop_session_id 找回来。

    只认 session_id 的话，codex 会话的每一轮都记成 claude，管理端拆不出 token 归属，
    而且 resume_id 会走 Claude 的归一化函数。失败方式不是报错，是数据全错。
    """
    desktop_id = "e644299e-5cb9-422b-9729-82ec9c09ff65"
    rows = [{"id": "sess_codex", "title": desktop_id, "engine": ENGINE_CODEX}]
    store = _usage_report(
        rows,
        {
            "desktop_session_id": desktop_id,
            "usage": {"input_tokens": 100, "output_tokens": 20},
        },
    )
    assert store.recorded["engine"] == ENGINE_CODEX


def test_usage_report_keeps_claude_for_claude_bound_session() -> None:
    desktop_id = "4a57d17d-8cff-4134-900d-ee38f537fcc2"
    rows = [{"id": "sess_cc", "title": desktop_id, "engine": ENGINE_CLAUDE}]
    store = _usage_report(
        rows,
        {
            "desktop_session_id": desktop_id,
            "usage": {"input_tokens": 5, "output_tokens": 1},
        },
    )
    assert store.recorded["engine"] == ENGINE_CLAUDE


def test_usage_report_passes_bound_engine_through_verbatim() -> None:
    """引擎取绑定会话行的原值。写成「是不是 codex」的二选一，等于把将来任何第三个
    引擎都静默记成 claude —— 不报错，只是账全记到 Claude 头上。"""
    desktop_id = "0f3a6f4c-6c6e-4a1b-8a3f-3f2a8b1c9d0e"
    rows = [{"id": "sess_x", "title": desktop_id, "engine": "gemini"}]
    store = _usage_report(
        rows,
        {
            "desktop_session_id": desktop_id,
            "usage": {"input_tokens": 7, "output_tokens": 2},
        },
    )
    assert store.recorded["engine"] == "gemini"


def test_session_create_requires_engine() -> None:
    """缺 engine 就拒。缺省成 claude 的话，codex 会话会带着 engine='claude' 落库，
    之后每一处按它分流的判断都静默走进 Claude 分支。"""
    from awb_node.rpc import RpcError, RpcRouter

    operator, workspace = _operator_and_workspace()

    class _WorkspaceStore:
        def get_workspace(self, _operator, _key):
            return workspace

        def create_session(self, _operator, _workspace, *, title, engine):
            return {"id": "sess_1", "title": title, "engine": engine}

    router = RpcRouter.__new__(RpcRouter)
    router.store = _WorkspaceStore()  # type: ignore[attr-defined]
    ctx = AuthContext(kind="operator", operator=operator)

    for params in ({"workspace": "default"}, {"workspace": "default", "engine": "  "}):
        try:
            router.session_create(ctx, params)
        except RpcError as e:
            assert e.code == "bad_params", e
        else:  # pragma: no cover
            raise AssertionError(f"缺 engine 应当被拒: {params!r}")

    created = router.session_create(
        ctx, {"workspace": "default", "engine": ENGINE_CODEX}
    )
    assert created["engine"] == ENGINE_CODEX


def test_find_session_by_desktop_id_matches_truncated_title() -> None:
    """建行时 title 截到 48 字符，解析必须两种形态都认。"""
    operator, _ = _operator_and_workspace()
    long_id = "x" * 60
    store = _StubStore([{"id": "sess_long", "title": long_id[:48], "engine": ENGINE_CODEX}])
    assert store.find_session_by_desktop_id(operator, long_id)["id"] == "sess_long"
    assert store.find_session_by_desktop_id(operator, "nope") is None


def test_client_passes_engine_on_session_create() -> None:
    """桌面建 Server 会话行时必须带 engine —— 不带就全落 claude，服务端派生跟着错。"""
    ts = (
        _SERVER.parent
        / "client/apps/desktop/src/main/awb/chatTransport.ts"
    ).read_text(encoding="utf-8")
    assert "'session_create', {" in ts
    create_call = ts.split("'session_create', {", 1)[1].split("})", 1)[0]
    assert "engine," in create_call, "session_create 调用要带 engine"


if __name__ == "__main__":
    test_engine_constants_are_single_sourced()
    test_create_session_rejects_unknown_engine_before_touching_db()
    test_turns_engine_column_declared_migrated_and_written()
    test_production_sql_matches_python_schema()
    test_usage_report_derives_codex_engine_without_awb_session_id()
    test_usage_report_keeps_claude_for_claude_bound_session()
    test_usage_report_passes_bound_engine_through_verbatim()
    test_session_create_requires_engine()
    test_find_session_by_desktop_id_matches_truncated_title()
    test_client_passes_engine_on_session_create()
    print("ok")
