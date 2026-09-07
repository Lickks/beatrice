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

from awb_common import store as store_mod  # noqa: E402
from awb_common.engine import (  # noqa: E402
    DEFAULT_ENGINE,
    ENGINE_CLAUDE,
    ENGINE_CODEX,
    VALID_ENGINES,
)
from awb_common.store import Operator, Store, Workspace  # noqa: E402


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
    store = Store.__new__(Store)  # 不建连接：校验发生在 _conn() 之前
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
    ddl = inspect.getsource(Store._init_schema)
    assert "engine VARCHAR(64) NOT NULL DEFAULT 'claude'" in ddl, "turns 建表要带 engine"

    migration = inspect.getsource(Store._migrate_turns_usage_columns)
    assert '"engine"' in migration, "老库升级要补 engine 列"

    record = inspect.getsource(Store.record_usage)
    assert "turn_group, engine)" in record, "INSERT 列表要带 engine"

    # schema 版本跟着表结构走，DBA 靠它判断某个库到第几版。
    assert store_mod.SCHEMA_VERSION == 4


def test_production_sql_matches_python_schema() -> None:
    """建库脚本与 Python 建表必须一致，且这次的列有配套 ALTER。"""
    sql_dir = _SERVER.parent / "deploy" / "production" / "sql"
    init_node = (sql_dir / "init-schema-node.sql").read_text(encoding="utf-8")
    assert init_node.count("engine VARCHAR(64) NOT NULL DEFAULT 'claude'") == 2, (
        "sessions 与 turns 两张表都要有 engine 列"
    )
    assert "'execution-node', 4," in init_node

    alter = sql_dir / "alter-node-1.1.0-to-1.2.0.sql"
    assert alter.is_file(), "新增列必须配一份 ALTER 脚本"
    alter_text = alter.read_text(encoding="utf-8")
    assert "ALTER TABLE turns ADD COLUMN engine" in alter_text
    assert "'execution-node', 4," in alter_text


if __name__ == "__main__":
    test_engine_constants_are_single_sourced()
    test_create_session_rejects_unknown_engine_before_touching_db()
    test_turns_engine_column_declared_migrated_and_written()
    test_production_sql_matches_python_schema()
    print("ok")
