#!/usr/bin/env python3
"""节点侧跨引擎会话回收的单元测试。

被测对象是 ``awb_node.session.reclaim.SessionReclaimer``——**创建前腾位**那一层:
只依赖两个 host 的 ``status()`` / ``request()`` / ``loaded_thread_states`` 接口,
所以用最小 fake host 驱动, 不 spawn 任何真 daemon。

判据只有一条:条数(两引擎合计)。没有空闲/定时回收——那两条已删除。
"""

from __future__ import annotations

import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.session import reclaim as reclaim_mod  # noqa: E402
from awb_node.session.reclaim import SessionReclaimer  # noqa: E402


class FakeCcMgr:
    def __init__(self, live: dict[str, list[dict]]) -> None:
        self._live = live
        self.requests: list[tuple[str, str, dict]] = []

    def status(self) -> dict:
        return {
            "enabled": True,
            "daemons": [
                {"operator": op, "pid": 1, "alive": True, "socket": f"/tmp/{op}.sock"}
                for op in self._live
            ],
        }

    def request(self, operator_id: str, method: str, params: dict, *, timeout: float = 1.0):
        if method != "session/list":  # 只记真正的回收动作, 不记候选枚举
            self.requests.append((operator_id, method, dict(params)))
        if method == "session/list":
            return {"sessions": self._live.get(operator_id, [])}
        return {"ok": True}


class FakeCodex:
    def __init__(self, live: dict[str, list[dict]]) -> None:
        self._live = live
        self.requests: list[tuple[str, str, dict]] = []

    def status(self) -> dict:
        return {
            "enabled": True,
            "daemons": [
                {"operator": op, "pid": 2, "alive": True, "socket": f"/tmp/{op}-codex.sock"}
                for op in self._live
            ],
        }

    def loaded_thread_states(self, operator_id: str, *, timeout: float = 3.0):
        return self._live.get(operator_id, [])

    def request(self, operator_id: str, method: str, params: dict, *, timeout: float = 1.0):
        self.requests.append((operator_id, method, dict(params)))
        return {}


def _claude(session_id: str, *, last_ms: int, turn_active: bool = False) -> dict:
    return {
        "sessionId": session_id,
        "alive": True,
        "lastActivityAtMs": last_ms,
        "turnActive": turn_active,
        "killing": False,
    }


def _codex(thread_id: str, *, last_ms: int, turn_active: bool = False) -> dict:
    return {"threadId": thread_id, "lastActivityMs": last_ms, "turnActive": turn_active}


def _patch_policy(monkeypatch, *, max_live: int) -> None:
    monkeypatch.setattr(reclaim_mod.platset, "sessions_max_live", lambda: max_live)


def test_under_cap_keeps_everything(monkeypatch) -> None:
    _patch_policy(monkeypatch, max_live=5)
    ccmgr = FakeCcMgr({"alice": [_claude("sess-a", last_ms=1)]})
    codex = FakeCodex({"alice": [_codex("thread-a", last_ms=2)]})
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out == {"evicted": 0}
    assert ccmgr.requests == []
    assert codex.requests == []


def test_make_room_evicts_lru_across_engines(monkeypatch) -> None:
    # 上限 3, 现有 3 条, 要再创建 1 条 → 腾 1 条(最久未活动, 跨引擎同一张 LRU 表)。
    _patch_policy(monkeypatch, max_live=3)
    ccmgr = FakeCcMgr(
        {"alice": [
            _claude("sess-new", last_ms=99_900),
            _claude("sess-old", last_ms=10_000),  # 最久 → 淘汰
        ]}
    )
    codex = FakeCodex({"alice": [_codex("thread-mid", last_ms=95_000)]})
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out["evicted"] == 1
    assert ccmgr.requests == [("alice", "session/kill", {"sessionId": "sess-old"})]
    assert codex.requests == []


def test_make_room_evicts_multiple_when_far_over_cap(monkeypatch) -> None:
    # 上限 2, 现有 4 条, 要创建 1 条 → 腾 3 条(4+1-2)。
    _patch_policy(monkeypatch, max_live=2)
    ccmgr = FakeCcMgr(
        {"alice": [
            _claude("c-new", last_ms=99_000),
            _claude("c-old", last_ms=1_000),  # 最久 → 淘汰
        ]}
    )
    codex = FakeCodex(
        {"alice": [
            _codex("x-mid", last_ms=50_000),
            _codex("x-older", last_ms=20_000),  # 次久 → 淘汰
        ]}
    )
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out["evicted"] == 3
    assert ("alice", "session/kill", {"sessionId": "c-old"}) in ccmgr.requests
    assert ("alice", "thread/archive", {"threadId": "x-older"}) in codex.requests
    assert ("alice", "thread/archive", {"threadId": "x-mid"}) in codex.requests


def test_make_room_skips_active_when_evicting(monkeypatch) -> None:
    # 上限 2, 现有 2 条, 要创建 1 条 → 腾 1 条。最久未活动的那条正在跑一轮
    # → 不能碰它, 改收下一条空闲的。
    _patch_policy(monkeypatch, max_live=2)
    ccmgr = FakeCcMgr({"alice": [_claude("sess-idle", last_ms=50_000)]})
    codex = FakeCodex(
        {"alice": [_codex("thread-busy", last_ms=10_000, turn_active=True)]}  # 最久但在跑
    )
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out["evicted"] == 1
    assert ccmgr.requests == [("alice", "session/kill", {"sessionId": "sess-idle"})]
    assert codex.requests == []  # 在跑的那条没被碰


def test_make_room_skips_active_then_stops_when_short(monkeypatch) -> None:
    # 上限 1, 现有 3 条(2 条在跑 + 1 条空闲), 要创建 1 条 → 需腾 3, 但只能收 1 条空闲的。
    # 收完仍不够就放行(宁可短暂超限, 不打断在跑的)。
    _patch_policy(monkeypatch, max_live=1)
    ccmgr = FakeCcMgr({"alice": [_claude("sess-idle", last_ms=50_000)]})
    codex = FakeCodex(
        {"alice": [
            _codex("thread-busy-1", last_ms=10_000, turn_active=True),
            _codex("thread-busy-2", last_ms=20_000, turn_active=True),
        ]}
    )
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out["evicted"] == 1
    assert ccmgr.requests == [("alice", "session/kill", {"sessionId": "sess-idle"})]
    assert codex.requests == []


def test_make_room_allows_create_when_only_active_remain(monkeypatch) -> None:
    # 超上限但在跑一轮的不能碰 —— 宁可短暂超限, 也放行创建、不打断用户。
    _patch_policy(monkeypatch, max_live=1)
    ccmgr = FakeCcMgr({"alice": [_claude("sess-busy", last_ms=1, turn_active=True)]})
    codex = FakeCodex({"alice": [_codex("thread-busy", last_ms=2, turn_active=True)]})
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out == {"evicted": 0}
    assert ccmgr.requests == []
    assert codex.requests == []


def test_eviction_failure_is_isolated(monkeypatch) -> None:
    _patch_policy(monkeypatch, max_live=1)

    class BoomCcMgr(FakeCcMgr):
        def request(self, operator_id, method, params, *, timeout=1.0):
            if method == "session/kill":
                raise RuntimeError("daemon gone")
            return super().request(operator_id, method, params, timeout=timeout)

    # 合计 2 > 上限 1 → 腾 1 条;Claude 那条(最久)失败, Codex 照常。
    ccmgr = BoomCcMgr({"alice": [_claude("sess-old", last_ms=1)]})
    codex = FakeCodex({"alice": [_codex("thread-new", last_ms=2)]})
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out["evicted"] == 1
    assert ("alice", "thread/archive", {"threadId": "thread-new"}) in codex.requests


def test_max_live_zero_disables(monkeypatch) -> None:
    _patch_policy(monkeypatch, max_live=0)
    ccmgr = FakeCcMgr({"alice": [_claude("s1", last_ms=1), _claude("s2", last_ms=2)]})
    codex = FakeCodex({})
    out = SessionReclaimer(ccmgr, codex).make_room("alice")
    assert out == {"evicted": 0}
    assert ccmgr.requests == []


def test_empty_codex_thread_falls_back_to_delete(monkeypatch) -> None:
    """没跑过轮、磁盘无 rollout 的 thread:archive 报 no rollout found,改用 delete。

    archive 对空 thread 直接失败(实测),于是这种 thread 回收不掉、白占活跃名额。
    delete 能删掉它,所以撞到 no rollout 必须回退;这条正是 L3 走查在真实节点上
    发现的「有 loaded thread 却既无会话行、又无 rollout 文件」的孤儿。
    """
    _patch_policy(monkeypatch, max_live=1)

    class EmptyThreadCodex(FakeCodex):
        def request(self, operator_id, method, params, *, timeout=1.0):
            self.requests.append((operator_id, method, dict(params)))
            if method == "thread/archive":
                raise RuntimeError(
                    f"codex thread/archive error: no rollout found for thread id {params['threadId']}"
                )
            return {}

    ccmgr = FakeCcMgr({})
    codex = EmptyThreadCodex({"alice": [_codex("thread-empty", last_ms=1)]})
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out["evicted"] == 1, "空 thread 必须被回收成功, 不能算 evict_failed"
    methods = [m for _, m, _ in codex.requests]
    assert methods == ["thread/archive", "thread/delete"], methods


def test_real_codex_archive_failure_is_not_deleted(monkeypatch) -> None:
    """非空 thread 的 archive 失败**不**回退 delete:archive 保留历史, delete 不可逆。

    只有 "no rollout found"(空 thread)才值得 delete;其它错误(daemon 掉线、
    超时)一律按失败计,留给下一轮重试,绝不误删真会话的 rollout。
    """
    _patch_policy(monkeypatch, max_live=1)

    class FlakyCodex(FakeCodex):
        def request(self, operator_id, method, params, *, timeout=1.0):
            self.requests.append((operator_id, method, dict(params)))
            if method == "thread/archive":
                raise RuntimeError("codex control request failed: daemon gone")
            return {}

    ccmgr = FakeCcMgr({})
    codex = FlakyCodex({"alice": [_codex("thread-real", last_ms=1)]})
    out = SessionReclaimer(ccmgr, codex).make_room("alice")

    assert out["evicted"] == 0
    methods = [m for _, m, _ in codex.requests]
    assert methods == ["thread/archive"], methods
