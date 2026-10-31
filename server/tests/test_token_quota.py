"""Unit tests for the per-operator 5h token quota (token_quota.py)."""

from __future__ import annotations

import asyncio
import json
import os
import time
from datetime import datetime, timedelta
from typing import Any

import pytest

from awb_common.admin import platform_settings as platset
from awb_common.engine import codex_auth
from awb_common.quota import token as token_quota
from awb_node.session.ccmgr import _TOKEN_GATED_METHODS
from awb_common.store.types import Operator


@pytest.fixture(autouse=True)
def _clean_settings_state():
    """全局默认值走 DB/env，测试之间必须互不污染。"""
    env_bak = os.environ.get("AWB_TOKEN_QUOTA_5H")
    os.environ.pop("AWB_TOKEN_QUOTA_5H", None)
    platset.configure(store=None, settings=None)
    codex_auth.clear_usage_cache()
    yield
    platset.configure(store=None, settings=None)
    codex_auth.clear_usage_cache()
    if env_bak is None:
        os.environ.pop("AWB_TOKEN_QUOTA_5H", None)
    else:
        os.environ["AWB_TOKEN_QUOTA_5H"] = env_bak


def _op(
    *, op_id: str = "op_1", name: str = "alice", token_quota_5h: int | None = None, kind: str = "human"
) -> Operator:
    return Operator(
        id=op_id,
        name=name,
        display_name=name.title(),
        personal_root=f"/tmp/{op_id}",
        created_at="2026-01-01T00:00:00+08:00",
        token_quota_5h=token_quota_5h,
        kind=kind,
    )


class _FakeStore:
    """只实现额度判定要用的那一个窗口 SUM（桶冷加载时调用）。"""

    def __init__(self, used: int) -> None:
        self.used = used
        self.calls: list[tuple[str, str]] = []

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        self.calls.append((operator_id, since_iso))
        return self.used


class _FakeSettingStore:
    """platset.configure() 用的 platform_settings 假库：字典直存，读写都计数。

    桶状态的读写走 platform_settings 的 set/get（A3 设计），这里让读写都能
    在内存里成立，同时把 SQL 往返次数暴露给断言。
    """

    def __init__(self) -> None:
        self.values: dict[str, Any] = {}
        self.set_calls = 0
        self.get_calls = 0

    def set_platform_setting(self, key: str, value: Any, updated_by: str | None = None) -> None:
        self.set_calls += 1
        self.values[key] = value

    def get_platform_setting(self, key: str) -> Any | None:
        self.get_calls += 1
        return self.values.get(key)


@pytest.fixture(autouse=True)
def _bucket_isolation():
    """桶的进程内缓存与 DB 状态在用例之间必须互不污染。"""
    from awb_common.quota import token as token_mod

    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()
    token_mod._last_reset = 0
    yield
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()
    token_mod._last_reset = 0


def _snapshot(resets_in_sec: float) -> dict[str, Any]:
    return {
        "available": True,
        "fiveHour": {"utilization": 10.0, "resetsAt": int(time.time() + resets_in_sec)},
    }


# --- 上限解析 ------------------------------------------------------------- #


def test_no_limit_configured_is_unlimited() -> None:
    assert token_quota.resolved_limit(_op()) is None


def test_personal_override_wins_over_global() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    assert token_quota.resolved_limit(_op(token_quota_5h=50)) == 50


def test_personal_zero_means_unlimited_even_when_global_set() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    assert token_quota.resolved_limit(_op(token_quota_5h=0)) is None


def test_falls_back_to_global_default() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    assert token_quota.resolved_limit(_op()) == 1000


def _employee_default(value: int | None) -> None:
    store = _FakeSettingStore()
    platset.configure(store=store, settings=None)
    if value is not None:
        platset.apply_patch({"employee_token_quota_5h": value}, actor="test")


def test_employee_follows_employee_default_not_global() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    _employee_default(300)
    assert token_quota.resolved_limit(_op(kind="ai")) == 300
    # 真人不受数字员工默认值影响
    assert token_quota.resolved_limit(_op()) == 1000


def test_employee_without_employee_default_follows_global() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    _employee_default(None)
    assert token_quota.resolved_limit(_op(kind="ai")) == 1000


def test_employee_default_zero_means_unlimited() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    _employee_default(0)
    assert token_quota.resolved_limit(_op(kind="ai")) is None


def test_employee_personal_override_wins_over_employee_default() -> None:
    _employee_default(300)
    assert token_quota.resolved_limit(_op(kind="ai", token_quota_5h=50)) == 50
    assert token_quota.resolved_limit(_op(kind="ai", token_quota_5h=0)) is None


def test_employee_default_rejects_out_of_range() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    with pytest.raises(ValueError):
        platset.apply_patch({"employee_token_quota_5h": -1}, actor="test")
    assert platset.employee_token_quota_5h() is None


# --- 窗口 ----------------------------------------------------------------- #


def test_window_aligns_to_subscription_reset() -> None:
    snap = _snapshot(3600)  # 还有 1 小时重置 ⇒ 本档已经跑了 4 小时
    start_iso, resets_at = token_quota.current_window(snap)
    assert resets_at == snap["fiveHour"]["resetsAt"]
    start = datetime.fromisoformat(start_iso)
    elapsed = datetime.now(start.tzinfo) - start
    assert timedelta(hours=3, minutes=50) < elapsed < timedelta(hours=4, minutes=10)


def test_window_falls_back_to_rolling_5h_without_snapshot() -> None:
    start_iso, resets_at = token_quota.current_window({"available": False})
    assert resets_at is None
    start = datetime.fromisoformat(start_iso)
    elapsed = datetime.now(start.tzinfo) - start
    assert timedelta(hours=4, minutes=50) < elapsed < timedelta(hours=5, minutes=10)


def test_window_ignores_reset_time_outside_the_window() -> None:
    # 脏数据把重置点推到 3 天后：起点会落在未来，必须退回滚动窗口。
    start_iso, resets_at = token_quota.current_window(_snapshot(3 * 86400))
    assert resets_at is None
    assert datetime.fromisoformat(start_iso) < datetime.now(
        datetime.fromisoformat(start_iso).tzinfo
    )


def test_rolling_fallback_logs_once_per_gap(caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(token_quota, "_last_rolling_log", 0.0)
    with caplog.at_level("INFO", logger="awb.quota"):
        token_quota.current_window({"available": False})
        token_quota.current_window({"available": False})
    assert len([r for r in caplog.records if "rolling 5h window" in r.getMessage()]) == 1


def test_rolling_window_start_is_stable_within_ten_minutes() -> None:
    """滚动窗口起点按 10 分钟取整：桶不会每次判定都作废、重新 SUM。"""
    start = datetime.fromisoformat(token_quota.current_window({"available": False})[0])
    assert start.minute % 10 == 0 and start.second == 0

    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    store = _FakeStore(10)
    op = _op(token_quota_5h=1000)
    for _ in range(3):
        token_quota.ensure_can_send(op, store)
    token_quota.record(op, store, tokens=990, window_start=token_quota.current_window()[0])
    assert len(store.calls) == 1
    with pytest.raises(token_quota.TokenQuotaError):
        token_quota.ensure_can_send(op, store)


def test_window_starts_at_passed_reset_until_next_one_is_known() -> None:
    """订阅档整档清零：缓存里的重置点刚过，新一档从它起算，不退回滚动窗口。"""
    snap = _snapshot(-600)  # 10 分钟前重置，缓存还没刷新
    start_iso, resets_at = token_quota.current_window(snap)
    assert resets_at is None
    assert int(datetime.fromisoformat(start_iso).timestamp()) == snap["fiveHour"]["resetsAt"]

    # 过去超过 5 小时就不再沿用，退回滚动窗口。
    start_iso, resets_at = token_quota.current_window(_snapshot(-(5 * 3600 + 60)))
    assert resets_at is None and datetime.fromisoformat(start_iso).minute % 10 == 0


def test_last_reset_survives_snapshot_without_window_and_restart() -> None:
    """重置后订阅那边还没开新一档（快照里没有重置点）、节点重启：都从记下的重置点起算。"""
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    snap = _snapshot(1)
    token_quota.current_window(snap)  # 见过这一档
    token_quota.save_last_reset()
    token_quota.save_last_reset()
    assert settings_store.set_calls == 1

    time.sleep(1.1)
    token_quota._last_reset = 0  # 节点重启
    platset._cache_clear(token_quota.LAST_RESET_KEY)
    start_iso, resets_at = token_quota.current_window({"available": True, "fiveHour": {"utilization": 0}})
    assert resets_at is None
    assert int(datetime.fromisoformat(start_iso).timestamp()) == snap["fiveHour"]["resetsAt"]
    assert token_quota.reset_passed() is False  # 只看缓存，不看记下的那个


def _cache_codex_usage(resets_in_sec: float, *, window_sec: int = 18000) -> int:
    """往 Codex 订阅余量缓存里塞一份 rateLimits，返回主窗口的重置时刻。"""
    resets_at = int(time.time() + resets_in_sec)
    codex_auth._store_usage(
        {
            "rateLimits": {
                "primary": {"usedPercent": 12, "windowDurationMins": window_sec // 60, "resetsAt": resets_at},
                "secondary": {"usedPercent": 3, "windowDurationMins": 10080, "resetsAt": resets_at + 86400},
            }
        }
    )
    return resets_at


def test_window_aligns_to_codex_subscription_when_claude_has_none() -> None:
    resets_at = _cache_codex_usage(3600)
    start_iso, got = token_quota.current_window({"available": False})
    assert got == resets_at
    elapsed = datetime.now(datetime.fromisoformat(start_iso).tzinfo) - datetime.fromisoformat(start_iso)
    assert timedelta(hours=3, minutes=50) < elapsed < timedelta(hours=4, minutes=10)


def test_window_prefers_claude_subscription_over_codex() -> None:
    _cache_codex_usage(3600)
    snap = _snapshot(7200)
    assert token_quota.current_window(snap)[1] == snap["fiveHour"]["resetsAt"]


def test_window_skips_stale_claude_reset_and_uses_codex() -> None:
    resets_at = _cache_codex_usage(3600)
    assert token_quota.current_window(_snapshot(3 * 86400))[1] == resets_at


def test_window_ignores_codex_window_that_is_not_5h() -> None:
    _cache_codex_usage(3600, window_sec=7 * 86400)
    assert token_quota.current_window({"available": False})[1] is None


def test_codex_mode_switch_drops_cached_window(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_common.engine import ENGINE_CODEX, engine_auth

    class _ModeStore:
        def __init__(self) -> None:
            self.rows: dict[str, Any] = {}

        def get_platform_setting(self, key: str) -> Any:
            return self.rows.get(key)

        def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None:
            self.rows[key] = value

    _cache_codex_usage(3600)
    monkeypatch.setattr(engine_auth, "_store", _ModeStore())
    engine_auth.set_mode("gateway", engine=ENGINE_CODEX)
    assert token_quota.current_window({"available": False})[1] is None


# --- 拦截 ----------------------------------------------------------------- #


def test_under_limit_passes() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    store = _FakeStore(999)
    token_quota.ensure_can_send(_op(token_quota_5h=1000), store)


def test_at_limit_is_rejected() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    with pytest.raises(token_quota.TokenQuotaError) as err:
        token_quota.ensure_can_send(_op(token_quota_5h=1000), _FakeStore(1000))
    assert err.value.code == "token_quota_exceeded"
    # 用户看得懂：带用量、上限，不是一个裸错误码。
    assert "1,000" in err.value.message


def test_冷加载只做一次窗口SUM_稳态零SQL() -> None:
    """A3 mutation 判据：多次 send 只初始化一次 DB。

    旧实现每次 send 都 SUM（quota/token.py 的 token_usage_since 直打 MySQL）；
    新机制下只有首次判定冷加载做一次 SUM，之后稳态判定读内存桶，零 SQL。
    """
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    store = _FakeStore(500)
    op = _op(token_quota_5h=1000)

    token_quota.ensure_can_send(op, store)
    first_calls = list(store.calls)
    assert len(first_calls) == 1

    for _ in range(5):
        token_quota.ensure_can_send(op, store)
    assert store.calls == first_calls, "稳态判定不得再碰窗口 SUM"

    # 桶状态落了库（重启后冷加载有据可依），且只写一次。
    assert settings_store.set_calls == 1
    raw = settings_store.values[token_quota.bucket_key("op_1")]
    assert raw["value"]["used"] == 500
    assert raw["value"]["limit_ref"] == 1000


def test_record后桶用量并入_下一判定即拒绝() -> None:
    """A3 mutation 判据：提交后下一 send 即拒绝。

    旧实现里用量要等下一次 SUM 才可见；新机制下 record() 把增量并入桶，
    下一判定直接读内存就拒——不再有任何 SQL。"""
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    store = _FakeStore(0)
    op = _op(token_quota_5h=1000)

    token_quota.ensure_can_send(op, store)  # 冷加载 used=0
    window_start, _ = token_quota.current_window()
    token_quota.record(op, store, tokens=1000, window_start=window_start)

    sum_calls = list(store.calls)
    with pytest.raises(token_quota.TokenQuotaError) as err:
        token_quota.ensure_can_send(op, store)
    assert err.value.code == "token_quota_exceeded"
    # record 之后判定的拒绝路径没有再做窗口 SUM。
    assert store.calls == sum_calls


def test_窗口翻转后重新SUM() -> None:
    """A3 mutation 判据：窗口翻转重置。

    桶记的是旧窗口的起点；窗口翻转后（订阅快照换了 5 小时档），旧桶作废，
    冷加载对新窗口重新 SUM 一次。
    """
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    op = _op(token_quota_5h=1000)

    store_old = _FakeStore(999)
    token_quota.ensure_can_send(op, store_old)  # 旧窗口：used=999，未超，桶建立
    assert len(store_old.calls) == 1

    # 模拟窗口翻转：持久层与内存里的桶都是旧窗口（起点挪到过去），判定时
    # 起点对不上、桶作废，对新窗口重新 SUM。
    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket, _load_bucket

    stale = _Bucket(window_start="2026-01-01T00:00:00+08:00", used=1000, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale
    assert _load_bucket(op.id) == stale

    store_new = _FakeStore(42)
    token_quota.ensure_can_send(op, store_new)  # 应当放行：新窗口只用了 42
    assert len(store_new.calls) == 1, "翻转后对新窗口重新 SUM 一次"
    # 重建的桶持久化下来：起点是当前窗口、used 是新 SUM。
    rebuilt = _load_bucket(op.id)
    assert rebuilt is not None and rebuilt.window_start == token_quota.current_window()[0]
    assert rebuilt.used == 42


def test_unlimited_operator_never_queries_usage() -> None:
    store = _FakeStore(10**12)
    token_quota.ensure_can_send(_op(), store)
    assert store.calls == []


def test_status_reports_percent_and_window() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    snap = _snapshot(3600)
    got = token_quota.status(_op(token_quota_5h=200), _FakeStore(50), snapshot=snap)
    assert got["limit"] == 200
    assert got["used"] == 50
    assert got["utilization"] == 25.0
    assert got["resetsAt"] == snap["fiveHour"]["resetsAt"]
    assert got["exceeded"] is False


# --- 管理端额度总表 ------------------------------------------------------- #


def test_list_operator_quotas_resolves_each_row() -> None:
    """管理端总表：三种上限来源各自算对，用量按一次聚合分发到人头上。"""
    from awb_common.admin.admin_service import AdminService

    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"

    class _BulkStore:
        def list_operators(self) -> list[Operator]:
            return [
                _op(),  # 跟随默认 1000
                _op(op_id="op_2", name="bob", token_quota_5h=200),  # 自定义
                _op(op_id="op_3", name="carol", token_quota_5h=0),  # 不限
            ]

        def token_usage_since_all(self, since_iso: str) -> dict[str, int]:
            return {"op_1": 500, "op_3": 10**9}

    admin = AdminService.__new__(AdminService)
    admin.store = _BulkStore()  # type: ignore[assignment]
    result = admin.list_operator_quotas()

    assert result["default_limit"] == 1000
    rows = {row["name"]: row for row in result["operators"]}
    assert rows["alice"]["token_quota_limit"] == 1000
    assert rows["alice"]["token_quota_used"] == 500
    assert rows["alice"]["token_quota_used_percent"] == 50.0
    assert rows["bob"]["token_quota_limit"] == 200
    # 没用量的账号也要在表里，不能被聚合结果的缺行漏掉。
    assert rows["bob"]["token_quota_used"] == 0
    assert rows["carol"]["token_quota_limit"] is None
    assert rows["carol"]["token_quota_used_percent"] is None


# --- 桥上的闸 ------------------------------------------------------------- #


def test_only_token_burning_methods_are_gated() -> None:
    """审批回包 / 中断 / 取上下文用量不该被额度拦住。"""
    assert set(_TOKEN_GATED_METHODS) == {"query/start", "query/send"}


@pytest.mark.skipif(
    not hasattr(asyncio, "open_unix_connection"),
    reason="cc-mgr 桥只跑在 unix socket 上；Windows 开发机没有这个 API",
)
def test_bridge_rejects_gated_request_and_passes_the_rest() -> None:
    from awb_node.session import ccmgr

    forwarded: list[bytes] = []
    sent_back: list[bytes] = []

    class _Writer:
        def write(self, data: bytes) -> None:
            forwarded.append(data)

        async def drain(self) -> None:
            return None

        def close(self) -> None:
            return None

        async def wait_closed(self) -> None:
            return None

    class _Reader:
        async def read(self, _n: int) -> bytes:
            return b""

    class _WebSocket:
        def __init__(self, lines: list[bytes]) -> None:
            self._lines = list(lines)

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            if self._lines:
                return {"type": "websocket.receive", "bytes": self._lines.pop(0)}
            return {"type": "websocket.disconnect"}

        async def send_bytes(self, data: bytes) -> None:
            sent_back.append(data)

        async def close(self) -> None:
            return None

    lines = [
        json.dumps({"type": "request", "id": 1, "method": "query/send", "params": {}}).encode()
        + b"\n",
        json.dumps({"type": "request", "id": 2, "method": "query/interrupt", "params": {}}).encode()
        + b"\n",
    ]
    host = ccmgr.CcMgrHost.__new__(ccmgr.CcMgrHost)
    host.ensure_daemon = lambda _op, **_kw: "/tmp/fake.sock"  # type: ignore[method-assign]

    async def fake_open_unix_connection(_path: str):
        return _Reader(), _Writer()

    async def gate() -> str:
        return "额度用完了"

    original = asyncio.open_unix_connection
    asyncio.open_unix_connection = fake_open_unix_connection  # type: ignore[assignment]
    try:
        asyncio.run(host.bridge_websocket(_WebSocket(lines), _op(), send_gate=gate))
    finally:
        asyncio.open_unix_connection = original  # type: ignore[assignment]

    # 被拦的那条没有转发给 daemon，客户端收到 protocol.ts 的 RpcResponse 形状。
    assert forwarded == [lines[1]]
    assert len(sent_back) == 1
    error = json.loads(sent_back[0])
    assert error["type"] == "response"
    assert error["id"] == 1
    assert error["error"]["code"] == "QUOTA_EXCEEDED"
    assert error["error"]["message"] == "额度用完了"


def test_error_code_matches_protocol_ts() -> None:
    """错误码是跨语言常量：桌面按 protocol.ts 的字符串枚举解析。"""
    from pathlib import Path

    from awb_node.session.ccmgr import _QUOTA_ERROR_CODE

    protocol = (
        Path(__file__).resolve().parents[2]
        / "client/packages/maker-cc-manager/src/protocol.ts"
    )
    assert f"| '{_QUOTA_ERROR_CODE}'" in protocol.read_text(encoding="utf-8")
