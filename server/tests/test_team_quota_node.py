"""第 25 项（节点侧）：Beatrice 5 小时额度用尽和供应商余额不足分开报；额度只读接口 ``team_quota``。"""

from __future__ import annotations

import re
from datetime import datetime
from types import SimpleNamespace

import pytest

from awb_common.quota import token as token_quota
from awb_node.team import employee_ops
from awb_node.team.engines import EngineError, classify_error
from awb_node.team.runner import TeamRunner

RESETS_AT = 1_790_000_000  # epoch 秒


def _runner() -> TeamRunner:
    return TeamRunner(settings=SimpleNamespace(), store=object(), ccmgr=None, codex=None, credential="")


def test_window_exhausted_is_its_own_reason_with_resets_at(monkeypatch) -> None:
    def deny(op, store):  # noqa: ANN001
        raise token_quota.TokenQuotaError("本档 token 额度已用完（120 / 100），15:00 重置，请等待额度重置或联系管理员调整上限")

    monkeypatch.setattr(token_quota, "ensure_can_send", deny)
    monkeypatch.setattr(token_quota, "current_window", lambda snapshot=None: ("2026-10-26T10:00:00+08:00", RESETS_AT))
    with pytest.raises(EngineError) as info:
        _runner().ensure_quota(SimpleNamespace(id="op_1"))
    assert info.value.reason == "quota.window_exhausted"
    m = re.search(r"\[quota\.window_exhausted resets_at=(\S+)\]$", str(info.value))
    assert m, str(info.value)
    assert datetime.fromisoformat(m.group(1)).timestamp() == RESETS_AT
    # 报错原文里虽有「额度」，但它不是供应商余额不足
    assert "provider_quota_limit" not in str(info.value)


def test_rolling_window_has_no_resets_at(monkeypatch) -> None:
    monkeypatch.setattr(token_quota, "ensure_can_send",
                        lambda op, store: (_ for _ in ()).throw(token_quota.TokenQuotaError("used up")))
    monkeypatch.setattr(token_quota, "current_window", lambda snapshot=None: ("2026-10-26T10:00:00+08:00", None))
    with pytest.raises(EngineError) as info:
        _runner().ensure_quota(SimpleNamespace(id="op_1"))
    assert info.value.reason == "quota.window_exhausted"
    assert str(info.value) == "used up [quota.window_exhausted]"


def test_quota_ok_is_noop(monkeypatch) -> None:
    monkeypatch.setattr(token_quota, "ensure_can_send", lambda op, store: None)
    _runner().ensure_quota(SimpleNamespace(id="op_1"))


def test_provider_balance_stays_provider_quota_limit() -> None:
    assert classify_error("API Error: 403 Insufficient account balance") == "agent_error.provider_quota_limit"
    assert classify_error("402 Payment Required") == "agent_error.provider_quota_limit"


def _node_ops(op):  # noqa: ANN001
    def resolve(params):  # noqa: ANN001
        assert params["user_id"] == "user_emp"
        return op

    return SimpleNamespace(store="store", ccmgr=None, codex=None, settings=None, _operator=resolve, extra_handlers={})


def test_team_quota_reads_same_status_as_solo(monkeypatch) -> None:
    op = SimpleNamespace(id="op_1")
    seen = []

    def status(o, store):  # noqa: ANN001
        seen.append((o, store))
        return {"limit": 1000, "used": 850, "windowStart": "2026-10-26T10:00:00+08:00", "resetsAt": RESETS_AT,
                "utilization": 85.0, "exceeded": False}

    monkeypatch.setattr(token_quota, "status", status)
    h = employee_ops.admin_handlers(_node_ops(op))
    got = h["team_quota"]({"user_id": "user_emp"})
    assert seen == [(op, "store")]
    assert got["limit"] == 1000 and got["used"] == 850 and got["utilization"] == 85.0
    assert got["window_start"] == "2026-10-26T10:00:00+08:00"
    assert datetime.fromisoformat(got["resets_at"]).timestamp() == RESETS_AT


def test_team_quota_unlimited_and_rolling(monkeypatch) -> None:
    monkeypatch.setattr(token_quota, "status", lambda o, store: {
        "limit": None, "used": 0, "windowStart": "2026-10-26T10:00:00+08:00", "resetsAt": None,
        "utilization": None, "exceeded": False})
    got = employee_ops.admin_handlers(_node_ops(SimpleNamespace(id="op_1")))["team_quota"]({"user_id": "user_emp"})
    assert got == {"limit": None, "used": 0, "utilization": None, "window_start": "2026-10-26T10:00:00+08:00",
                   "resets_at": None}
