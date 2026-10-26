"""Team · 追加 · 额度（第 25 项）：W-115 ~ W-117。只经控制面对外接口（/team/v1 与管理端 RPC）。

压额度只压用例临时建的数字员工（它自己的 AI 账号），不碰 marcus 和全局默认值：改账号级额度会挡住同时在跑的别的用例。
W-116、W-117 要数字员工先真跑完一个任务、记下用量（[双]，周档）。
"""

from __future__ import annotations

import re
import time
from datetime import datetime
from typing import Any, Callable

import pytest

from lab import Cp, Node
from test_team_employees import add_member, must, new_employee, space_with_employees, team
from test_team_squads import runs, stop_all
from test_team_usage import finished_run, wait_ended

STATES = {"ok", "warning", "exhausted", "unknown"}
RESETS_RE = re.compile(r"\[quota\.window_exhausted(?: resets_at=([^\]\s]+))?\]")


def quota(node: Node, emp_id: str) -> dict[str, Any]:
    return must(team("GET", f"/employees/{emp_id}/quota", node), "读数字员工额度")


def set_limit(cp: Cp, emp_id: str, limit: int | None) -> None:
    """只改这个数字员工自己的 5 小时额度；None = 跟随全局默认。"""
    cp.must("admin_operator_node_quota_set", {"user_id": emp_id, "token_quota_5h": limit})


def inbox_of(node: Node, sid: str, kind: str) -> list[dict[str, Any]]:
    return [i for i in must(team("GET", f"/spaces/{sid}/inbox", node), "列收件箱") if i["type"] == kind]


def until(pred: Callable[[], Any], what: str, timeout: float = 45) -> Any:
    deadline = time.time() + timeout
    while time.time() < deadline:
        got = pred()
        if got:
            return got
        time.sleep(2)
    raise AssertionError(what)


def used_tokens(node: Node, emp_id: str) -> int:
    t = must(team("GET", f"/employees/{emp_id}/usage", node), "读数字员工用量")["totals"]
    return int(t["input_tokens"] + t["output_tokens"] + t["cache_read_tokens"] + t["cache_creation_tokens"])


def assign(node: Node, sid: str, emp_id: str, title: str) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": title, "assignee_type": "employee",
                                                            "assignee_id": emp_id}), "建任务")


@pytest.mark.case("W-115")
def test_quota_endpoint_reports_state_and_pct(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="private")
        try:
            q = quota(me, emp["id"])
            assert q["state"] in STATES, q
            if q["state"] == "unknown":
                assert q["used_pct"] is None, f"取不到额度时不能报数字：{q}"
            set_limit(cp, emp["id"], 1_000_000)
            q = quota(me, emp["id"])
            assert q["state"] == "ok" and q["used_pct"] == 0.0 and q["unlimited"] is False, q
            assert datetime.fromisoformat(q["window_start"]), q
            if q["resets_at"]:
                assert datetime.fromisoformat(q["resets_at"]) > datetime.fromisoformat(q["window_start"]), q
            set_limit(cp, emp["id"], 0)  # 0 = 不限
            q = quota(me, emp["id"])
            assert q["state"] == "ok" and q["used_pct"] is None and q["unlimited"] is True, q
            assert team("GET", f"/employees/{emp['id']}/quota", member).status == 404  # 看不见这个员工就看不见额度
        finally:
            set_limit(cp, emp["id"], None)


@pytest.mark.case("W-116")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_window_exhausted_fails_with_reset_time_and_tells_owner_once(cp: Cp, me: Node, engine: str) -> None:
    with finished_run(cp, me, engine) as (sid, emp, _issue_id, _run):
        set_limit(cp, emp["id"], 1)
        try:
            q = until(lambda: (x := quota(me, emp["id"]))["state"] == "exhausted" and x, "压到 1 之后额度接口不是 exhausted")
            assert q["used_pct"] >= 100, q
            issue = assign(me, sid, emp["id"], "acc-quota-exhausted")
            try:
                run = wait_ended(me, issue["id"], timeout=120)
            finally:
                stop_all(me, issue["id"])
            assert run["status"] == "failed" and run["failure_reason"] == "quota.window_exhausted", f"{run!r:.400}"
            m = RESETS_RE.search(run["error"] or "")
            assert m, f"报错里没有 [quota.window_exhausted …]：{run['error']!r:.300}"
            if q["resets_at"]:
                assert m.group(1) and datetime.fromisoformat(m.group(1)) == datetime.fromisoformat(q["resets_at"]), (
                    f"报错里的恢复时间和额度接口不一致：{m.group(1)} vs {q['resets_at']}")
            time.sleep(5)
            assert len(runs(me, issue["id"])) == 1, "额度用完不该自动重试"
            items = until(lambda: inbox_of(me, sid, "quota_exhausted"), "所有者收件箱没收到额度用完的通知")
            assert len(items) == 1 and items[0]["severity"] == "attention", items
            assert "恢复" in items[0]["body"] and "充值" not in items[0]["body"] and "换模型" not in items[0]["body"], items[0]
            again = assign(me, sid, emp["id"], "acc-quota-exhausted-2")
            try:
                assert wait_ended(me, again["id"], timeout=120)["failure_reason"] == "quota.window_exhausted"
            finally:
                stop_all(me, again["id"])
            time.sleep(12)  # 等后台检查跑过
            assert len(inbox_of(me, sid, "quota_exhausted")) == 1, "同一窗口额度用完只该通知一次"
        finally:
            set_limit(cp, emp["id"], None)


@pytest.mark.case("W-117")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_warning_at_80_percent_once_per_window(cp: Cp, me: Node, engine: str) -> None:
    with finished_run(cp, me, engine) as (sid, emp, _issue_id, _run):
        used = used_tokens(me, emp["id"])
        assert used > 0, "真跑完的运行没有记下用量"
        set_limit(cp, emp["id"], int(used / 0.85) + 1)  # 约 85%
        try:
            q = quota(me, emp["id"])
            assert q["state"] == "warning" and 80 <= q["used_pct"] < 100, q
            for n in (1, 2):
                issue = assign(me, sid, emp["id"], f"acc-quota-warning-{n}")
                stop_all(me, issue["id"])  # 马上停掉：运行结束就会查一次额度
                wait_ended(me, issue["id"], timeout=60)
                items = until(lambda: inbox_of(me, sid, "quota_warning"), "用到 80% 所有者收件箱没收到提醒")
                if n == 2:
                    time.sleep(12)
                    items = inbox_of(me, sid, "quota_warning")
                assert len(items) == 1 and items[0]["severity"] == "attention", items
        finally:
            set_limit(cp, emp["id"], None)
