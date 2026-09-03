"""Unit tests for the per-operator 5h token quota (token_quota.py)."""

from __future__ import annotations

import asyncio
import json
import os
import time
from datetime import datetime, timedelta
from typing import Any

import pytest

from awb_server.admin import platform_settings as platset
from awb_server.quota import token as token_quota
from awb_server.session.ccmgr import _TOKEN_GATED_METHODS
from awb_server.core.store import Operator


@pytest.fixture(autouse=True)
def _clean_settings_state():
    """全局默认值走 DB/env，测试之间必须互不污染。"""
    env_bak = os.environ.get("AWB_TOKEN_QUOTA_5H")
    os.environ.pop("AWB_TOKEN_QUOTA_5H", None)
    platset.configure(store=None, settings=None)
    yield
    platset.configure(store=None, settings=None)
    if env_bak is None:
        os.environ.pop("AWB_TOKEN_QUOTA_5H", None)
    else:
        os.environ["AWB_TOKEN_QUOTA_5H"] = env_bak


def _op(
    *, op_id: str = "op_1", name: str = "alice", token_quota_5h: int | None = None
) -> Operator:
    return Operator(
        id=op_id,
        name=name,
        display_name=name.title(),
        personal_root=f"/tmp/{op_id}",
        created_at="2026-01-01T00:00:00+08:00",
        token_quota_5h=token_quota_5h,
    )


class _FakeStore:
    """只实现额度判定要用的那一个查询。"""

    def __init__(self, used: int) -> None:
        self.used = used
        self.calls: list[tuple[str, str]] = []

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        self.calls.append((operator_id, since_iso))
        return self.used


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


# --- 拦截 ----------------------------------------------------------------- #


def test_under_limit_passes() -> None:
    token_quota.ensure_can_send(_op(token_quota_5h=1000), _FakeStore(999))


def test_at_limit_is_rejected() -> None:
    with pytest.raises(token_quota.TokenQuotaError) as err:
        token_quota.ensure_can_send(_op(token_quota_5h=1000), _FakeStore(1000))
    assert err.value.code == "token_quota_exceeded"
    # 用户看得懂：带用量、上限，不是一个裸错误码。
    assert "1,000" in err.value.message


def test_unlimited_operator_never_queries_usage() -> None:
    store = _FakeStore(10**12)
    token_quota.ensure_can_send(_op(), store)
    assert store.calls == []


def test_status_reports_percent_and_window() -> None:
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
    from awb_server.admin.admin_service import AdminService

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
    from awb_server.session import ccmgr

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
    host.ensure_daemon = lambda _op: "/tmp/fake.sock"  # type: ignore[method-assign]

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

    from awb_server.session.ccmgr import _QUOTA_ERROR_CODE

    protocol = (
        Path(__file__).resolve().parents[2]
        / "client/packages/maker-cc-manager/src/protocol.ts"
    )
    assert f"| '{_QUOTA_ERROR_CODE}'" in protocol.read_text(encoding="utf-8")
