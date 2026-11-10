"""第 25 项控制面：数字员工额度接口、80% 提前告警与用尽通知（契约 9.6）。"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.quota import parse_resets_at
from awb_cp.team.runs import RESUME_UNSAFE
from team_harness import TeamHarness
from test_team_runs import enqueue, node, poll, setup

W1 = "2026-10-26T10:00:00+08:00"
R1 = "2026-10-26T15:00:00+08:00"
W2 = "2026-10-26T15:00:00+08:00"
R2 = "2026-10-26T20:00:00+08:00"


def harness(quota: dict[str, Any]) -> tuple[TeamHarness, SimpleNamespace]:
    """``quota`` 是节点 ``team_quota`` 的返回，测试里随时改；``quota["raise"]`` 模拟节点不通。"""

    def handler(node_id: str, method: str, params: dict[str, Any]) -> Any:
        if method != "team_quota":
            return {"ok": True}
        if quota.get("raise"):
            raise RuntimeError("node down")
        return {k: v for k, v in quota.items() if k != "raise"}

    h = TeamHarness(node_handler=handler)
    return h, setup(h, access="private")


def q(used: int, limit: int | None = 1000, window: str = W1, resets: str | None = R1) -> dict[str, Any]:
    return {"limit": limit, "used": used, "utilization": None, "window_start": window, "resets_at": resets}


def get(h: TeamHarness, x: SimpleNamespace, who: str = "alice") -> Any:
    return h.client.get(f"/team/v1/employees/{x.emp}/quota", headers=getattr(x, who)["headers"])


def inbox(h: TeamHarness, user_id: str, type_: str) -> list[tm.TeamInboxItem]:
    with h.ctx.session() as s:
        rows = s.query(tm.TeamInboxItem).filter(tm.TeamInboxItem.recipient_id == user_id,
                                                tm.TeamInboxItem.type == type_).all()
        s.expunge_all()
        return rows


def finish(h: TeamHarness, x: SimpleNamespace, *, fail: dict[str, str] | None = None) -> None:
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    if fail:
        node(h, f"runs/{run_id}/fail", fail)
    else:
        node(h, f"runs/{run_id}/complete", {"output": "ok"})
    h.run_jobs()


def test_quota_states() -> None:
    quota: dict[str, Any] = q(100)
    h, x = harness(quota)
    body = get(h, x).json()["result"]
    assert body == {"used_pct": 10.0, "used": 100, "limit": 1000, "window_start": W1, "resets_at": R1, "state": "ok", "unlimited": False}
    quota.update(q(850))
    assert get(h, x).json()["result"]["state"] == "warning"
    quota.update(q(1000))
    assert get(h, x).json()["result"] == {"used_pct": 100.0, "used": 1000, "limit": 1000, "window_start": W1, "resets_at": R1,
                                               "state": "exhausted", "unlimited": False}
    quota["raise"] = True
    assert get(h, x).json()["result"] == {"used_pct": None, "used": None, "limit": None, "window_start": None,
                                          "resets_at": None, "state": "unknown", "unlimited": False}


def test_quota_unknown_on_garbage_or_no_home_node_never_zero() -> None:
    h, x = harness(q(0))
    h.node_handler = lambda node_id, method, params: None  # 节点回了个不像样的结果
    body = get(h, x).json()["result"]
    assert body["state"] == "unknown" and body["used_pct"] is None
    h.store.get_user_assignment = lambda user_id: None  # 没有归属节点
    body = get(h, x).json()["result"]
    assert body["state"] == "unknown" and body["used_pct"] is None


def test_quota_unlimited_is_ok_without_pct() -> None:
    h, x = harness(q(0, limit=None))
    body = get(h, x).json()["result"]
    assert body["state"] == "ok" and body["used_pct"] is None and body["unlimited"] is True
    assert body["used"] is None and body["limit"] is None


def test_quota_hidden_from_members_who_cannot_see_employee() -> None:
    h, x = harness(q(100))
    assert get(h, x, "bob").status_code == 403  # private 员工，bob 看不见


def test_warning_once_per_window_then_again_next_window() -> None:
    quota = q(500)
    h, x = harness(quota)
    finish(h, x)
    assert inbox(h, x.alice["id"], "quota_warning") == []
    quota.update(q(820))
    finish(h, x)
    items = inbox(h, x.alice["id"], "quota_warning")
    assert len(items) == 1 and items[0].severity == "attention"
    assert "82%" in items[0].title and "15:00 恢复" in items[0].body
    assert items[0].details_json["resets_at"] == R1 and items[0].details_json["employee_id"] == x.emp
    quota.update(q(900))
    finish(h, x)
    assert len(inbox(h, x.alice["id"], "quota_warning")) == 1  # 同一窗口只一次
    quota.update(q(850, window=W2, resets=R2))
    finish(h, x)
    assert len(inbox(h, x.alice["id"], "quota_warning")) == 2  # 换窗口再提醒
    with h.ctx.session() as s:
        assert s.get(tm.TeamEmployee, x.emp).quota_alert_window == W2


def test_no_warning_when_quota_unknown() -> None:
    h, x = harness({"raise": True})
    finish(h, x)
    assert inbox(h, x.alice["id"], "quota_warning") == []


def test_window_exhausted_retried_at_reset_and_notifies_owner_once() -> None:
    assert "quota.window_exhausted" not in RESUME_UNSAFE  # 重跑接着原会话
    quota = q(1000)
    h, x = harness(quota)
    error = f"本档 token 额度已用完（1,000 / 1,000），15:00 重置 [quota.window_exhausted resets_at={R1}]"
    assert parse_resets_at(error) == R1
    finish(h, x, fail={"failure_reason": "quota.window_exhausted", "error": error})
    with h.ctx.session() as s:
        failed = s.query(tm.TeamRun).filter(tm.TeamRun.status == "failed").one()
        assert failed.failure_reason == "quota.window_exhausted"
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == failed.id).one()
        assert retry.status == "deferred" and retry.attempt == failed.attempt  # 到恢复时刻重跑，不占重试次数
        retry.status = "cancelled"  # 让下面再派的任务能直接开跑
    items = inbox(h, x.alice["id"], "quota_exhausted")
    assert len(items) == 1 and "15:00 恢复" in items[0].body and "自动重跑" in items[0].body
    assert "充值" not in items[0].body and "换模型" not in items[0].body
    finish(h, x, fail={"failure_reason": "quota.window_exhausted", "error": error})
    assert len(inbox(h, x.alice["id"], "quota_exhausted")) == 1  # 同一窗口一次
    # 已经发过用尽，同一窗口也不再补 80% 提醒
    assert inbox(h, x.alice["id"], "quota_warning") == []


def test_warning_then_exhausted_in_same_window_both_sent() -> None:
    quota = q(850)
    h, x = harness(quota)
    finish(h, x)
    quota.update(q(1000))
    finish(h, x, fail={"failure_reason": "quota.window_exhausted",
                       "error": f"x [quota.window_exhausted resets_at={R1}]"})
    assert len(inbox(h, x.alice["id"], "quota_warning")) == 1
    assert len(inbox(h, x.alice["id"], "quota_exhausted")) == 1


def test_exhausted_uses_error_resets_at_when_node_unreachable() -> None:
    h, x = harness({"raise": True})
    finish(h, x, fail={"failure_reason": "quota.window_exhausted",
                       "error": f"x [quota.window_exhausted resets_at={R1}]"})
    items = inbox(h, x.alice["id"], "quota_exhausted")
    assert len(items) == 1 and "15:00 恢复" in items[0].body
    with h.ctx.session() as s:
        assert s.get(tm.TeamEmployee, x.emp).quota_alert_window == f"{W1}|exhausted"


def test_provider_quota_limit_is_not_window_exhausted() -> None:
    h, x = harness(q(10))
    finish(h, x, fail={"failure_reason": "agent_error.provider_quota_limit", "error": "403 Insufficient account balance"})
    assert inbox(h, x.alice["id"], "quota_exhausted") == []


def test_cancelled_run_also_triggers_the_check() -> None:
    h, x = harness(q(900))
    run_id = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        x.runs.cancel(s, run_id, actor_type="member", actor_id=x.alice["id"])
    h.run_jobs()
    assert len(inbox(h, x.alice["id"], "quota_warning")) == 1
