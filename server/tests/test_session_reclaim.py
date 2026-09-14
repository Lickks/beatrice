#!/usr/bin/env python3
"""节点侧跨引擎会话回收的单元测试。

被测对象是 ``awb_node.session.reclaim.SessionReclaimer``, 只依赖两个 host 的
``status()`` / ``request()`` 接口, 所以用最小 fake host 驱动, 不 spawn 任何真 daemon。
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


def _claude(session_id: str, *, idle_ms: int, turn_active: bool = False) -> dict:
    return {
        "sessionId": session_id,
        "alive": True,
        "lastActivityAtMs": idle_ms,
        "turnActive": turn_active,
        "killing": False,
    }


def _codex(thread_id: str, *, idle_ms: int, turn_active: bool = False) -> dict:
    return {"threadId": thread_id, "lastActivityMs": idle_ms, "turnActive": turn_active}


def _patch_policy(monkeypatch, *, max_live: int, idle_ms: int) -> None:
    monkeypatch.setattr(reclaim_mod.platset, "sessions_max_live", lambda: max_live)
    monkeypatch.setattr(reclaim_mod.platset, "sessions_idle_ms", lambda: idle_ms)
    monkeypatch.setattr(reclaim_mod.platset, "sessions_reap_interval_ms", lambda: 60_000)


def test_idle_claude_and_codex_are_evicted(monkeypatch) -> None:
    _patch_policy(monkeypatch, max_live=5, idle_ms=1_000)
    now = 10_000
    ccmgr = FakeCcMgr({"alice": [_claude("sess-idle", idle_ms=now - 2_000)]})
    codex = FakeCodex({"alice": [_codex("thread-idle", idle_ms=now - 2_000)]})
    out = SessionReclaimer(ccmgr, codex).scan_once(now_ms=now)

    assert out["idle"] == 2
    assert ("alice", "session/kill", {"sessionId": "sess-idle"}) in ccmgr.requests
    assert ("alice", "thread/archive", {"threadId": "thread-idle"}) in codex.requests


def test_active_turns_are_never_touched(monkeypatch) -> None:
    _patch_policy(monkeypatch, max_live=5, idle_ms=1_000)
    now = 10_000
    ccmgr = FakeCcMgr({"alice": [_claude("sess-busy", idle_ms=now - 99_000, turn_active=True)]})
    codex = FakeCodex({"alice": [_codex("thread-busy", idle_ms=now - 99_000, turn_active=True)]})
    out = SessionReclaimer(ccmgr, codex).scan_once(now_ms=now)

    assert out == {"idle": 0, "cap": 0}
    assert ccmgr.requests == []
    assert codex.requests == []


def test_recent_sessions_are_kept(monkeypatch) -> None:
    _patch_policy(monkeypatch, max_live=5, idle_ms=60_000)
    now = 10_000
    ccmgr = FakeCcMgr({"alice": [_claude("sess-fresh", idle_ms=now - 100)]})
    codex = FakeCodex({"alice": [_codex("thread-fresh", idle_ms=now - 100)]})
    out = SessionReclaimer(ccmgr, codex).scan_once(now_ms=now)

    assert out == {"idle": 0, "cap": 0}
    assert ccmgr.requests == []
    assert codex.requests == []


def test_combined_cap_evicts_lru_across_engines(monkeypatch) -> None:
    # 上限 3, 两引擎合计 5 个 → 淘汰最久未活动的 2 个 (跨引擎同一张 LRU 表)。
    _patch_policy(monkeypatch, max_live=3, idle_ms=0)
    now = 100_000
    ccmgr = FakeCcMgr(
        {
            "alice": [
                _claude("sess-new", idle_ms=now - 100),
                _claude("sess-old", idle_ms=now - 9_000),  # 最久 → 淘汰
            ]
        }
    )
    codex = FakeCodex(
        {
            "alice": [
                _codex("thread-new", idle_ms=now - 200),
                _codex("thread-mid", idle_ms=now - 5_000),
                _codex("thread-oldest", idle_ms=now - 20_000),  # 最久 → 淘汰
            ]
        }
    )
    out = SessionReclaimer(ccmgr, codex).scan_once(now_ms=now)

    assert out["cap"] == 2
    assert out["idle"] == 0
    assert ccmgr.requests == [("alice", "session/kill", {"sessionId": "sess-old"})]
    assert codex.requests == [("alice", "thread/archive", {"threadId": "thread-oldest"})]


def test_cap_skips_active_when_evicting(monkeypatch) -> None:
    # 上限 2, 合计 3 个;最久未活动的那个正在跑一轮 → 跳过它, 淘汰下一个。
    _patch_policy(monkeypatch, max_live=2, idle_ms=0)
    now = 100_000
    ccmgr = FakeCcMgr({"alice": [_claude("sess-a", idle_ms=now - 1)]})
    codex = FakeCodex(
        {
            "alice": [
                _codex("thread-busy", idle_ms=now - 30_000, turn_active=True),
                _codex("thread-idle", idle_ms=now - 10_000),
            ]
        }
    )
    out = SessionReclaimer(ccmgr, codex).scan_once(now_ms=now)

    assert out["cap"] == 1
    assert codex.requests == [("alice", "thread/archive", {"threadId": "thread-idle"})]


def test_eviction_failure_is_isolated(monkeypatch) -> None:
    _patch_policy(monkeypatch, max_live=5, idle_ms=1_000)
    now = 10_000

    class BoomCcMgr(FakeCcMgr):
        def request(self, operator_id, method, params, *, timeout=1.0):
            if method == "session/kill":
                raise RuntimeError("daemon gone")
            return super().request(operator_id, method, params, timeout=timeout)

    ccmgr = BoomCcMgr({"alice": [_claude("sess-idle", idle_ms=now - 2_000)]})
    codex = FakeCodex({"alice": [_codex("thread-idle", idle_ms=now - 2_000)]})
    out = SessionReclaimer(ccmgr, codex).scan_once(now_ms=now)

    # Claude 那条失败不计入, Codex 那条照常回收 —— 互不影响。
    assert out["idle"] == 1
    assert ("alice", "thread/archive", {"threadId": "thread-idle"}) in codex.requests
