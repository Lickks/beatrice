"""operator_usage 的 slim 口径：桌面用量页只要它真正渲染的四组序列。

slim 存在的理由是省查询，所以这里盯的就是「跑了几条 SQL、跑在多长的窗口上」，
外加管理端口径不能被顺手削掉。不连真库，用假游标把执行过的 SQL 记下来。
"""

from contextlib import contextmanager
from datetime import datetime, timedelta

import pytest

from awb_common.store import Store


class _FakeCursor:
    def __init__(self, log: list[tuple[str, tuple]]):
        self._log = log

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, args=()):
        self._log.append((" ".join(sql.split()), args))

    def fetchone(self):
        return {}

    def fetchall(self):
        return []


class _FakeConn:
    def __init__(self, log):
        self._log = log

    def cursor(self):
        return _FakeCursor(self._log)


class _Op:
    id = "op_test"
    name = "tester"


def _run(*, slim: bool, days: int = 280):
    log: list[tuple[str, tuple]] = []
    store = Store.__new__(Store)

    @contextmanager
    def _conn():
        yield _FakeConn(log)

    store._conn = _conn  # type: ignore[method-assign]
    store.get_operator_by_name = lambda name: _Op()  # type: ignore[method-assign]
    data = store.operator_usage("tester", days=days, slim=slim)
    assert data is not None
    return data, log


SERIES_KEYS = {"daily", "daily_by_model", "hourly", "hourly_by_model"}
ADMIN_KEYS = {"totals", "models", "recent_turns"}


def _joined(log):
    return " || ".join(sql for sql, _ in log)


def test_slim_只跑四条查询():
    _, log = _run(slim=True)
    assert len(log) == 4, [sql[:70] for sql, _ in log]
    joined = _joined(log)
    assert "turns_with_usage" not in joined  # totals 那条
    assert "ORDER BY created_at DESC" not in joined  # recent_turns 那条
    # models 那条按 (engine, model) 分组、不带天；daily_by_model 的 GROUP BY 前面是日期
    assert "GROUP BY engine, COALESCE(NULLIF(model" not in joined


def test_全量口径仍然跑满七条():
    _, log = _run(slim=False)
    assert len(log) == 7, [sql[:70] for sql, _ in log]
    joined = _joined(log)
    assert "turns_with_usage" in joined
    assert "ORDER BY created_at DESC" in joined
    assert "GROUP BY engine, COALESCE(NULLIF(model" in joined


def test_slim_把按天乘模型收到三十天_按天汇总仍是整段():
    _, log = _run(slim=True, days=280)
    by_day = next(a for sql, a in log if sql.startswith("SELECT LEFT(created_at, 10) AS day, COALESCE(SUM"))
    by_model = next(
        a for sql, a in log if "COALESCE(NULLIF(model" in sql and "LEFT(created_at, 10)" in sql
    )

    def span(since: str) -> int:
        return (datetime.now().astimezone() - datetime.fromisoformat(since)).days

    assert span(by_day[1]) == 280
    assert span(by_model[1]) == 30


def test_全量口径下按天乘模型不收窄():
    _, log = _run(slim=False, days=280)
    by_model = next(
        a for sql, a in log if "COALESCE(NULLIF(model" in sql and "LEFT(created_at, 10)" in sql
    )
    assert (datetime.now().astimezone() - datetime.fromisoformat(by_model[1])).days == 280


def test_slim_载荷只有四组序列_全量载荷带齐管理端字段():
    slim_data, _ = _run(slim=True)
    assert SERIES_KEYS <= set(slim_data)
    assert not (ADMIN_KEYS & set(slim_data))

    full, _ = _run(slim=False)
    assert SERIES_KEYS <= set(full)
    assert ADMIN_KEYS <= set(full)
    assert {"turns", "sessions", "turns_with_usage"} <= set(full["totals"])


@pytest.mark.parametrize("slim", [True, False])
def test_两种口径的日序列都补齐到整段(slim):
    data, _ = _run(slim=slim, days=280)
    assert len(data["daily"]) == 280
    assert len(data["hourly"]) == 24
    yesterday = (datetime.now() - timedelta(days=1)).date().isoformat()
    assert any(p["day"] == yesterday for p in data["daily"])
