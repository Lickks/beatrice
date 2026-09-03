"""管理端会话列表分页：SQL 拼接与 limit/offset 限幅。"""

from __future__ import annotations

from typing import Any

from awb_server.nodes.node_ops import NodeOperations
from awb_server.core.store import Store


class _FakeCursor:
    """记录最后一次 execute 的 SQL 与参数，供断言检查。"""

    def __init__(self, sink: dict[str, Any], rows: list[dict[str, Any]]) -> None:
        self._sink = sink
        self._rows = rows

    def __enter__(self) -> "_FakeCursor":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def execute(self, query: str, args: tuple = ()) -> None:
        self._sink["query"] = query
        self._sink["args"] = args

    def fetchall(self) -> list[dict[str, Any]]:
        return self._rows

    def fetchone(self) -> dict[str, Any]:
        return {"c": len(self._rows)}


class _FakeConn:
    def __init__(self, sink: dict[str, Any], rows: list[dict[str, Any]]) -> None:
        self._sink = sink
        self._rows = rows

    def __enter__(self) -> "_FakeConn":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def cursor(self) -> _FakeCursor:
        return _FakeCursor(self._sink, self._rows)


def _store(rows: list[dict[str, Any]] | None = None) -> tuple[Store, dict[str, Any]]:
    """不连库的 Store：只替换 _conn，其余 SQL 拼接逻辑保持真实。"""
    sink: dict[str, Any] = {}
    store = Store.__new__(Store)
    store._conn = lambda: _FakeConn(sink, rows if rows is not None else [])  # type: ignore[method-assign]
    return store, sink


def test_不传_limit_时不加_LIMIT_子句() -> None:
    store, sink = _store()
    store.list_sessions_all()
    assert "LIMIT" not in sink["query"]
    assert sink["args"] == ()


def test_传_limit_时拼上_LIMIT_OFFSET_且参数顺序正确() -> None:
    store, sink = _store()
    store.list_sessions_all(limit=50, offset=100)
    assert sink["query"].endswith("LIMIT %s OFFSET %s")
    assert sink["args"] == (50, 100)


def test_按账号过滤时_operator_参数排在分页参数之前() -> None:
    store, sink = _store()
    store.list_sessions_all("alice", limit=20, offset=40)
    # 顺序错了 SQL 会把 operator 名当成 LIMIT，必须是 (operator, limit, offset)
    assert sink["args"] == ("alice", 20, 40)
    assert sink["query"].index("WHERE o.name") < sink["query"].index("LIMIT")


def test_count_不带分页参数() -> None:
    store, sink = _store([{"id": "a"}, {"id": "b"}])
    assert store.count_sessions_all("alice") == 2
    assert "LIMIT" not in sink["query"]
    assert sink["args"] == ("alice",)


class _RecordingStore:
    """记录 list_sessions_all 收到的 limit/offset。"""

    def __init__(self) -> None:
        self.calls: list[tuple[int | None, int]] = []

    def list_sessions_all(
        self, operator_name: str | None = None, limit: int | None = None, offset: int = 0
    ) -> list[dict[str, Any]]:
        self.calls.append((limit, offset))
        return [{"id": "s1"}]

    def count_sessions_all(self, operator_name: str | None = None) -> int:
        return 137


class _NoProcs:
    def list_alive(self) -> list[dict[str, Any]]:
        return []


def _ops(store: Any) -> NodeOperations:
    ops = NodeOperations.__new__(NodeOperations)
    ops.store = store
    ops.procs = _NoProcs()
    return ops


def test_limit_限幅在_1_到_200_之间() -> None:
    store = _RecordingStore()
    ops = _ops(store)
    ops.session_list({"limit": 5000})
    ops.session_list({"limit": 0})
    assert store.calls[0][0] == 200
    assert store.calls[1][0] == 1


def test_负数_offset_归零() -> None:
    store = _RecordingStore()
    ops = _ops(store)
    ops.session_list({"limit": 50, "offset": -10})
    assert store.calls[0] == (50, 0)


def test_分页时_total_取全量计数而非本页条数() -> None:
    store = _RecordingStore()
    result = _ops(store).session_list({"limit": 50})
    # 本页只有 1 条，total 必须是 count_sessions_all 的 137，否则翻页按钮会算错
    assert len(result["sessions"]) == 1
    assert result["total"] == 137


def test_不分页时_total_等于返回条数() -> None:
    store = _RecordingStore()
    result = _ops(store).session_list({})
    assert store.calls[0] == (None, 0)
    assert result["total"] == 1
