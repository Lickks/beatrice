"""update_operator 的字段写入。

display_name 曾经把 op.name（也就是 CP 的 user_id）写进 display_name 列，改名
永远不生效、管理端和 whoami 一律显示 user_… —— 没有任何用例盯着，一直没人发现。
"""

from __future__ import annotations

from contextlib import contextmanager
from unittest.mock import MagicMock

from awb_server.core.store import Operator, Store


def _store_with_capture(op: Operator) -> tuple[Store, list[tuple[str, tuple]]]:
    store = Store.__new__(Store)  # 不连库：只测 SQL 参数怎么拼
    calls: list[tuple[str, tuple]] = []

    cursor = MagicMock()
    cursor.execute.side_effect = lambda sql, params=(): calls.append((sql, params))
    cursor.__enter__ = lambda self=cursor: cursor
    cursor.__exit__ = lambda *a: None
    conn = MagicMock()
    conn.cursor.return_value = cursor

    @contextmanager
    def fake_conn():
        yield conn

    store._conn = fake_conn  # type: ignore[method-assign]
    store.get_operator_by_name = lambda _n: op  # type: ignore[method-assign]
    store.get_operator = lambda _i: op  # type: ignore[method-assign]
    return store, calls


def _op() -> Operator:
    return Operator(
        id="op_1",
        name="user_abc123",  # 节点侧 operator.name 就是 CP 的 user_id
        display_name="旧名",
        personal_root="/data/operators/alice",
        created_at="2026-01-01T00:00:00+08:00",
    )


def test_update_operator_writes_the_given_display_name() -> None:
    store, calls = _store_with_capture(_op())
    store.update_operator("op_1", display_name="Alice")
    update = next(params for sql, params in calls if sql.startswith("UPDATE operators SET"))
    assert update[0] == "Alice"
    assert "user_abc123" not in update[:-1]  # 最后一个是 WHERE id


def test_update_operator_quota_only_leaves_display_name_alone() -> None:
    store, calls = _store_with_capture(_op())
    store.update_operator("op_1", workspace_quota_bytes=1024)
    sql, params = next((s, p) for s, p in calls if s.startswith("UPDATE operators SET"))
    assert "display_name" not in sql
    assert params[0] == 1024
