"""Team · 追加 · 额度（第 25 项）：W-115 ~ W-117、W-732、W-995。只经控制面对外接口（/team/v1 与管理端 RPC）。

压额度只压用例临时建的数字员工（它自己的 AI 账号），不碰 marcus 和全局默认值：改账号级额度会挡住同时在跑的别的用例。
W-995 要改「数字员工默认额度」这个全局值，只设成远大于任何用例用量的数，收尾恢复原值。
W-116、W-117 要数字员工先真跑完一个任务、记下用量；W-732 让数字员工跑到一半额度用完（[双]，周档）。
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


def first_ended(node: Node, issue_id: str, timeout: float = 120) -> dict[str, Any]:
    """这个任务第一次运行的终态。额度用完会紧跟着排一条重跑，列表最前面是那条还没跑的重跑。"""
    return until(lambda: next((r for r in runs(node, issue_id)
                               if not r.get("retry_of_run_id") and r["status"] in ("completed", "failed", "cancelled")),
                              None), f"运行 {timeout:.0f}s 内没结束", timeout=timeout)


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
            assert (q["used"], q["limit"]) == (0, 1_000_000), f"额度接口没带已用和上限：{q}"
            assert datetime.fromisoformat(q["window_start"]), q
            if q["resets_at"]:
                assert datetime.fromisoformat(q["resets_at"]) > datetime.fromisoformat(q["window_start"]), q
            set_limit(cp, emp["id"], 0)  # 0 = 不限
            q = quota(me, emp["id"])
            assert q["state"] == "ok" and q["used_pct"] is None and q["unlimited"] is True, q
            assert q["used"] is None and q["limit"] is None, q
            r = team("GET", f"/employees/{emp['id']}/quota", member)  # 看不见这个员工就看不见额度
            assert (r.status, r.code) == (403, "team_employee_access_forbidden"), r.body
        finally:
            set_limit(cp, emp["id"], None)


@pytest.mark.case("W-116")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_window_exhausted_fails_and_reruns_at_reset_and_tells_owner_once(cp: Cp, me: Node, engine: str) -> None:
    with finished_run(cp, me, engine) as (sid, emp, _issue_id, _run):
        set_limit(cp, emp["id"], 1)
        issue: dict[str, Any] | None = None
        again: dict[str, Any] | None = None
        try:
            q = until(lambda: (x := quota(me, emp["id"]))["state"] == "exhausted" and x, "压到 1 之后额度接口不是 exhausted")
            assert q["used_pct"] >= 100 and q["limit"] == 1 and q["used"] >= 1, q
            issue = assign(me, sid, emp["id"], "acc-quota-exhausted")
            run = first_ended(me, issue["id"])
            assert run["status"] == "failed" and run["failure_reason"] == "quota.window_exhausted", f"{run!r:.400}"
            m = RESETS_RE.search(run["error"] or "")
            assert m, f"报错里没有 [quota.window_exhausted …]：{run['error']!r:.300}"
            if q["resets_at"]:
                assert m.group(1) and datetime.fromisoformat(m.group(1)) == datetime.fromisoformat(q["resets_at"]), (
                    f"报错里的恢复时间和额度接口不一致：{m.group(1)} vs {q['resets_at']}")
            # 额度用完照样排一条重跑，等到恢复时刻（没有恢复时刻就 15 分钟后），不占重试次数
            retry = until(lambda: [r for r in runs(me, issue["id"]) if r.get("retry_of_run_id") == run["id"]],
                          "额度用完后没有排上重跑")[0]
            assert retry["status"] == "deferred" and retry["attempt"] == run["attempt"], f"{retry!r:.400}"
            fire = datetime.fromisoformat(retry["fire_at"])
            if m.group(1):
                assert abs((fire - datetime.fromisoformat(m.group(1))).total_seconds()) < 5, (
                    f"重跑时刻和恢复时间不一致：{retry['fire_at']} vs {m.group(1)}")
            else:
                wait = (fire - datetime.now(fire.tzinfo)).total_seconds()
                assert 13 * 60 < wait <= 15 * 60, f"没有恢复时间时应约 15 分钟后重跑：{retry['fire_at']}"
            items = until(lambda: inbox_of(me, sid, "quota_exhausted"), "所有者收件箱没收到额度用完的通知")
            assert len(items) == 1 and items[0]["severity"] == "attention", items
            assert "恢复" in items[0]["body"] and "自动重跑" in items[0]["body"], items[0]
            assert "充值" not in items[0]["body"] and "换模型" not in items[0]["body"], items[0]
            again = assign(me, sid, emp["id"], "acc-quota-exhausted-2")
            assert first_ended(me, again["id"])["failure_reason"] == "quota.window_exhausted"
            time.sleep(12)  # 等后台检查跑过
            assert len(inbox_of(me, sid, "quota_exhausted")) == 1, "同一窗口额度用完只该通知一次"
        finally:
            for made_issue in (issue, again):
                if made_issue:
                    stop_all(me, made_issue["id"])  # 收掉排着的重跑
            set_limit(cp, emp["id"], None)


@pytest.mark.case("W-732")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_run_stopped_mid_way_when_quota_runs_out_and_reruns_at_reset(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", engine=engine)
        set_limit(cp, emp["id"], 1_000)  # 开跑时没超，第一次模型调用就超
        issue: dict[str, Any] | None = None
        try:
            issue = must(team("POST", f"/spaces/{sid}/issues", me, {
                "title": "acc-quota-mid-run", "assignee_type": "employee", "assignee_id": emp["id"],
                "description": "Run the shell command `sleep 20` six times, each as a separate command, one after "
                               "another. Then comment DONE on this issue."}), "建任务")
            run = first_ended(me, issue["id"], timeout=300)
            assert run["status"] == "failed" and run["failure_reason"] == "quota.window_exhausted", f"{run!r:.400}"
            assert RESETS_RE.search(run["error"] or ""), f"报错里没有 [quota.window_exhausted …]：{run['error']!r:.300}"
            retry = until(lambda: [r for r in runs(me, issue["id"]) if r.get("retry_of_run_id") == run["id"]],
                          "跑到一半被额度叫停后没有排上重跑")[0]
            assert retry["status"] == "deferred" and retry["attempt"] == run["attempt"], f"{retry!r:.400}"
        finally:
            if issue:
                stop_all(me, issue["id"])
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


HUGE = 9_876_000_000_000  # 远大于任何用例的用量：改全局的数字员工默认值不能挡住同时在跑的用例


def quota_rows(cp: Cp) -> dict[str, dict[str, Any]]:
    return {r["user_id"]: r for r in cp.must("admin_token_quota_list")["operators"]}


def until_limit(cp: Cp, user_id: str, limit: int | None, what: str) -> dict[str, dict[str, Any]]:
    """平台设置随心跳下发给节点，等节点用上新值。"""
    return until(lambda: (rows := quota_rows(cp)).get(user_id, {}).get("token_quota_limit") == limit and rows,
                 what, timeout=120)


@pytest.mark.case("W-995")
def test_employee_default_quota_applies_to_employees_only(cp: Cp, me: Node) -> None:
    before = cp.must("admin_platform_settings_get")["token_quota"]["employee_quota_5h"]
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="private")
        me_id = me.login["user"]["id"]
        try:
            human_limit = quota_rows(cp)[me_id]["token_quota_limit"]
            cp.must("admin_platform_settings_set", {"employee_token_quota_5h": HUGE})
            rows = until_limit(cp, emp["id"], HUGE, "数字员工默认额度没生效")
            assert rows[emp["id"]]["kind"] == "ai" and rows[emp["id"]]["token_quota_5h"] is None, rows[emp["id"]]
            assert rows[me_id]["kind"] == "human", rows[me_id]
            assert rows[me_id]["token_quota_limit"] == human_limit, "真人的上限不该跟着数字员工默认额度变"

            set_limit(cp, emp["id"], 1_000_000)
            until_limit(cp, emp["id"], 1_000_000, "单独设的额度没有优先于数字员工默认额度")

            set_limit(cp, emp["id"], None)
            cp.must("admin_platform_settings_set", {"employee_token_quota_5h": None})
            until_limit(cp, emp["id"], human_limit, "清空数字员工默认额度后员工没回到跟随成员默认")
        finally:
            set_limit(cp, emp["id"], None)
            cp.must("admin_platform_settings_set", {"employee_token_quota_5h": before})
