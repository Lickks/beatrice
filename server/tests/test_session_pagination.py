"""管理端会话列表分页：SQL 拼接与 limit/offset 限幅。"""

from __future__ import annotations

from contextlib import contextmanager
from typing import Any

from awb_common.node_ops import NodeOperations
from awb_common.store.base import Store


class _FakeResult:
    def __init__(self, rows: list[Any]) -> None:
        self._rows = rows

    def all(self) -> list[Any]:
        return self._rows


class _FakeSession:
    """记录最后一次执行的语句，供断言检查。"""

    def __init__(self, sink: dict[str, Any], rows: list[Any]) -> None:
        self._sink = sink
        self._rows = rows

    def execute(self, stmt: Any, params: Any = None) -> _FakeResult:
        self._sink["stmt"] = stmt
        return _FakeResult(self._rows)

    def scalar(self, stmt: Any) -> int:
        self._sink["stmt"] = stmt
        return len(self._rows)


def _store(rows: list[Any] | None = None) -> tuple[Store, dict[str, Any]]:
    """不连库的 Store：只替换 _session，语句拼接逻辑保持真实。"""
    sink: dict[str, Any] = {}
    store = Store.__new__(Store)

    @contextmanager
    def fake_session():
        yield _FakeSession(sink, rows if rows is not None else [])

    store._session = fake_session  # type: ignore[method-assign]
    return store, sink


def _sql(sink: dict[str, Any]) -> str:
    """编译成带字面值的 SQL：分页参数直接读得出来。"""
    return " ".join(
        str(sink["stmt"].compile(compile_kwargs={"literal_binds": True})).split()
    )


def test_不传_limit_时不加_LIMIT_子句() -> None:
    store, sink = _store()
    store.list_sessions_all()
    assert "LIMIT" not in _sql(sink)


def test_传_limit_时拼上_LIMIT_OFFSET() -> None:
    store, sink = _store()
    store.list_sessions_all(limit=50, offset=100)
    assert _sql(sink).endswith("LIMIT 50 OFFSET 100")


def test_按账号过滤和分页可以同时生效() -> None:
    store, sink = _store()
    store.list_sessions_all("alice", limit=20, offset=40)
    sql = _sql(sink)
    assert "operators.name = 'alice'" in sql
    assert sql.index("operators.name") < sql.index("LIMIT")
    assert sql.endswith("LIMIT 20 OFFSET 40")


def test_count_不带分页参数() -> None:
    store, sink = _store([("a",), ("b",)])
    assert store.count_sessions_all("alice") == 2
    sql = _sql(sink)
    assert "LIMIT" not in sql
    assert "operators.name = 'alice'" in sql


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
