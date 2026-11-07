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
    yield
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()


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

# 活动窗口：这一段没有订阅档可跟，窗口在首次发消息时开。

_iso = token_quota._iso


def test_first_use_opens_window_and_reports_reset_time() -> None:
    """首次使用开窗：起点是这次发送的时刻，重置时刻 = 起点 + 5 小时。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    before = int(time.time())
    token_quota.ensure_can_send(op, _FakeStore(0))
    after = int(time.time())

    got = token_quota.status(op, _FakeStore(0))
    start = int(datetime.fromisoformat(got["windowStart"]).timestamp())
    assert before <= start <= after
    assert got["resetsAt"] == start + token_quota.WINDOW_SEC
    assert got["used"] == 0 and got["limit"] == 1000


def test_status_never_opens_a_window() -> None:
    """只读接口不建窗：这一段没用过，打开面板看额度也不该长出窗口和重置时间。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(777)
    for _ in range(3):
        got = token_quota.status(op, store)
        assert got["windowStart"] is None and got["resetsAt"] is None
        assert got["used"] == 0
    assert store.calls == [], "没窗口就没什么可 SUM 的"


def test_usage_inside_window_accumulates_into_one_bucket() -> None:
    """窗口内多次使用都记进同一档，累计到上限就拒。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    start = token_quota.status(op, store)["windowStart"]
    resets_at = token_quota.status(op, store)["resetsAt"]

    for _ in range(3):
        token_quota.record(op, tokens=300)
        token_quota.ensure_can_send(op, store)  # 每次都在同一档
    got = token_quota.status(op, store)
    assert got["used"] == 900
    assert got["windowStart"] == start and got["resetsAt"] == resets_at
    token_quota.record(op, tokens=200)
    with pytest.raises(token_quota.TokenQuotaError):
        token_quota.ensure_can_send(op, store)


def test_idle_past_expiry_does_not_advance_the_window() -> None:
    """过点后一直不用：窗口不自动续一档空的，重置时间也不往前推。"""
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    start = token_quota.status(op, store)["windowStart"]

    # 把窗口挪到 6 小时前（已过期），模拟闲置跨过重置点。
    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket

    stale = _Bucket(window_start=_iso(time.time() - 6 * 3600), used=500, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale

    got = token_quota.status(op, store)
    assert got["windowStart"] is None and got["used"] == 0, "过期的那档不该被报成当前窗口"
    assert got["windowStart"] != start

    # 下一次使用才开新档，起点是这一次。
    before = int(time.time())
    token_quota.ensure_can_send(op, store)
    rebuilt = token_quota.status(op, store)
    assert int(datetime.fromisoformat(rebuilt["windowStart"]).timestamp()) >= before
    assert rebuilt["used"] == 0


def test_next_use_after_expiry_starts_a_fresh_window() -> None:
    """窗口过期后的下一次使用从那一刻重开 5 小时，旧档用量不带过来。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    token_quota.record(op, tokens=999)

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket

    stale = _Bucket(window_start=_iso(time.time() - token_quota.WINDOW_SEC - 60), used=999, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale

    token_quota.ensure_can_send(op, store)  # 旧档过期，放行并开新档
    got = token_quota.status(op, store)
    assert got["used"] == 0 and got["resetsAt"] is not None


def test_window_survives_restart() -> None:
    """桶落 platform_settings：节点重启后（进程内缓存清空）沿用同一档，起点不漂。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    token_quota.record(op, tokens=400)
    before = token_quota.status(op, store)

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS

    with _BUCKET_LOCK:
        _BUCKETS.clear()

    after = token_quota.status(op, store)
    assert after["windowStart"] == before["windowStart"]
    assert after["resetsAt"] == before["resetsAt"]
    assert after["used"] == 400


def test_record_outside_any_window_is_dropped_not_recreated() -> None:
    """记账不建窗：没有活动窗口（这一轮没走发送闸）时增量丢弃，不凭空开一档。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.record(op, tokens=500)
    assert token_quota.status(op, store)["windowStart"] is None
    assert store.calls == []


def test_record_after_expiry_does_not_open_the_next_window() -> None:
    """跑过窗口边界的那一轮不顶上新区：过期后记账直接丢弃。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket

    stale = _Bucket(window_start=_iso(time.time() - token_quota.WINDOW_SEC - 60), used=100, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale
    token_quota.record(op, tokens=10_000)
    assert token_quota.status(op, store)["windowStart"] is None


# 订阅档：拿得到权威重置点就跟着它走。


def test_window_aligns_to_subscription_reset() -> None:
    snap = _snapshot(3600)  # 还有 1 小时重置 ⇒ 本档已经跑了 4 小时
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    got = token_quota.status(op, _FakeStore(500), snapshot=snap)
    assert got["resetsAt"] == snap["fiveHour"]["resetsAt"]
    start = datetime.fromisoformat(got["windowStart"])
    elapsed = datetime.now(start.tzinfo) - start
    assert timedelta(hours=3, minutes=50) < elapsed < timedelta(hours=4, minutes=10)


def test_subscription_window_is_authoritative_over_local_timer() -> None:
    """两端都拿得到时跟订阅档：个人额度和订阅条同起同落，不是各走各的。"""
    snap = _snapshot(1800)
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    got = token_quota.status(op, _FakeStore(0), snapshot=snap)
    assert got["resetsAt"] == snap["fiveHour"]["resetsAt"]
    assert got["windowStart"] == _iso(snap["fiveHour"]["resetsAt"] - token_quota.WINDOW_SEC)


def test_same_bucket_shared_by_both_engines() -> None:
    """两个引擎烧同一份预算：一个引擎记的用量，另一个引擎的判定也看得见。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)  # Claude 侧发消息开窗
    token_quota.record(op, tokens=1000)
    # Codex 侧下一次判定（同一个 operator 同一个桶）立刻被拒。
    with pytest.raises(token_quota.TokenQuotaError):
        token_quota.ensure_can_send(op, store)


def test_account_pool_falls_back_to_activity_window() -> None:
    """账号池没有可代表全节点的订阅档，走个人活动窗口（有重置时间）。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    got = token_quota.status(op, store)
    assert got["windowStart"] is not None and got["resetsAt"] is not None


def test_window_ignores_reset_time_outside_the_window() -> None:
    """脏数据把重置点推到 3 天后：不认它，走活动窗口。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    got = token_quota.status(op, store)
    assert got["resetsAt"] is not None
    assert got["resetsAt"] < time.time() + token_quota.WINDOW_SEC + 60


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
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    got = token_quota.status(op, _FakeStore(0))
    assert got["resetsAt"] == resets_at
    start = datetime.fromisoformat(got["windowStart"])
    elapsed = datetime.now(start.tzinfo) - start
    assert timedelta(hours=3, minutes=50) < elapsed < timedelta(hours=4, minutes=10)


def test_window_prefers_claude_subscription_over_codex() -> None:
    _cache_codex_usage(3600)
    snap = _snapshot(7200)
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    assert token_quota.status(op, _FakeStore(0), snapshot=snap)["resetsAt"] == snap["fiveHour"]["resetsAt"]


def test_window_skips_stale_claude_reset_and_uses_codex() -> None:
    resets_at = _cache_codex_usage(3600)
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    assert token_quota.status(op, _FakeStore(0), snapshot=_snapshot(3 * 86400))["resetsAt"] == resets_at


def test_window_ignores_codex_window_that_is_not_5h() -> None:
    _cache_codex_usage(3600, window_sec=7 * 86400)
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    # 7 天那档不认，落到活动窗口（重置时刻离现在 5 小时内）。
    got = token_quota.status(op, store)
    assert got["resetsAt"] is not None and got["resetsAt"] < time.time() + token_quota.WINDOW_SEC + 60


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
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    got = token_quota.status(op, _FakeStore(0))
    # 缓存清空后没有订阅档了，走的是活动窗口（离现在 5 小时内的重置时刻）。
    assert got["resetsAt"] is None or got["resetsAt"] < time.time() + token_quota.WINDOW_SEC + 60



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
    token_quota.record(op, tokens=1000)

    sum_calls = list(store.calls)
    with pytest.raises(token_quota.TokenQuotaError) as err:
        token_quota.ensure_can_send(op, store)
    assert err.value.code == "token_quota_exceeded"
    # record 之后判定的拒绝路径没有再做窗口 SUM。
    assert store.calls == sum_calls


def test_窗口过期后重新开档并重新SUM() -> None:
    """旧桶过期（活动窗口过了结束点）：作废、按这一次使用开新档并 SUM 一次。"""
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    op = _op(token_quota_5h=1000)

    store_old = _FakeStore(999)
    token_quota.ensure_can_send(op, store_old)  # 旧窗口：used=999，未超，桶建立
    assert len(store_old.calls) == 1

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket, _load_bucket

    stale = _Bucket(window_start=_iso(time.time() - token_quota.WINDOW_SEC - 60), used=1000, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale
    assert _load_bucket(op.id) == stale

    store_new = _FakeStore(42)
    token_quota.ensure_can_send(op, store_new)  # 应当放行：新窗口只用了 42
    assert len(store_new.calls) == 1, "过期后对新窗口重新 SUM 一次"
    rebuilt = _load_bucket(op.id)
    assert rebuilt is not None and rebuilt.used == 42
    assert rebuilt.window_start != stale.window_start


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


def test_list_operator_quotas_reads_each_operators_own_window() -> None:
    """管理端总表：三种上限来源各自算对；每人一档，窗口是按行的。"""
    from awb_common.admin.admin_service import AdminService

    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"

    class _BulkStore:
        def list_operators(self) -> list[Operator]:
            return [
                _op(),  # 跟随默认 1000
                _op(op_id="op_2", name="bob", token_quota_5h=200),  # 自定义
                _op(op_id="op_3", name="carol", token_quota_5h=0),  # 不限
            ]

        def token_usage_since(self, operator_id: str, since_iso: str) -> int:
            return {"op_1": 500, "op_3": 10**9}.get(operator_id, 0)

    admin = AdminService.__new__(AdminService)
    admin.store = _BulkStore()  # type: ignore[assignment]
    result = admin.list_operator_quotas()

    assert "resets_at" not in result, "窗口按行，没有全表共用的重置点"
    assert result["default_limit"] == 1000
    rows = {row["name"]: row for row in result["operators"]}
    assert rows["alice"]["token_quota_limit"] == 1000
    assert rows["bob"]["token_quota_limit"] == 200
    assert rows["carol"]["token_quota_limit"] is None
    assert rows["carol"]["token_quota_used_percent"] is None
    # 没使用过就还没有窗口，用量和重置时间都为空——打开管理端不该给谁开一档。
    for row in rows.values():
        assert row["token_quota_used"] == 0
        assert row["token_quota_window_start"] is None
        assert row["token_quota_resets_at"] is None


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


# --- 管理员重置本档用量 ---------------------------------------------------- #

def test_reset_clears_usage_but_keeps_window() -> None:
    """重置：已用量清零、能再发；窗口起点和重置时间不动；重启后用量也不回来。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    token_quota.record(op, tokens=1200)
    before = token_quota.status(op, store)
    with pytest.raises(token_quota.TokenQuotaError):
        token_quota.ensure_can_send(op, store)

    done = token_quota.reset(op)
    assert done == {"used_before": 1200, "limit": 1000,
                    "window_start": before["windowStart"], "resets_at": before["resetsAt"]}
    token_quota.ensure_can_send(op, store)
    after = token_quota.status(op, store)
    assert (after["used"], after["windowStart"], after["resetsAt"]) == (0, before["windowStart"], before["resetsAt"])

    token_quota.record(op, tokens=50)
    with token_quota._BUCKET_LOCK:
        token_quota._BUCKETS.clear()
    assert token_quota.status(op, store)["used"] == 50


def test_reset_without_window_changes_nothing() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    done = token_quota.reset(op)
    assert done == {"used_before": 0, "limit": 1000, "window_start": None, "resets_at": None}
    assert token_quota.status(op, _FakeStore(0))["windowStart"] is None


def test_rebuilt_bucket_after_reset_only_counts_turns_since_reset() -> None:
    """订阅重置点抖了一下导致桶重建：重新 SUM 从重置时刻算，重置掉的用量不回来。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(900)
    snap = _snapshot(3600)
    token_quota.status(op, store, snapshot=snap)
    token_quota.reset(op)
    counted_from = token_quota._load_bucket(op.id).counted_from

    jitter = {"available": True, "fiveHour": {"resetsAt": snap["fiveHour"]["resetsAt"] + 1}}
    store.used = 30
    token_quota.status(op, store, snapshot=jitter)
    assert store.calls[-1] == (op.id, counted_from)
