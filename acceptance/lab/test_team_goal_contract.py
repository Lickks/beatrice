"""Team · 目标委托单：W-966 ~ W-974（第 32 项，ADR-0026）、W-983（开工类唤醒的汇报不算复盘）。
[双]的几条（W-972 ~ W-974、W-983）Claude、Codex 各跑。

只经控制面 /team/v1 对外接口。建目标、确认计划、继续都会唤醒负责人真起一轮运行：快档的几条只看接口结果，
每次动作后立刻取消空间里在跑的运行，收尾删团队空间时再兜一次；周档的几条说明写得很死，让模型每一步只做一件可核对的事。
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from lab import Cp, Node, acc_name, target_sh
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER
from test_team_goal_flow import goal, reports, wait_for, when
from test_team_goals import KEY_RESULTS
from test_team_project_runs import git_daemon
from test_team_tools import ENGINES, must, need_docker, new_issue, team, team_space, wait_run

TERMINAL = ("completed", "failed", "cancelled")
QUIET_RULES = ("This is an acceptance test. Do nothing on your own: write no progress report, create no issues "
               "and sub-goals, change no key results. Only do exactly what the newest human comment on the goal says.")


def today(days: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).strftime("%Y-%m-%d")


def quiet(node: Node, sid: str) -> None:
    """取消空间里还没结束的运行：建目标 / 确认计划 / 继续都会唤醒负责人。"""
    for run in must(team("GET", f"/spaces/{sid}/runs?limit=500", node), "列运行"):
        if run["status"] not in TERMINAL:
            team("POST", f"/runs/{run['id']}/cancel", node)


def new_contract_goal(node: Node, sid: str, emp: dict[str, Any], **body: Any) -> dict[str, Any]:
    """建一个目标（只给标题和负责人，其余按 body），然后让被唤醒的运行停下。"""
    g = must(team("POST", f"/spaces/{sid}/goals", node, {
        "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], **body}), "建目标")
    quiet(node, sid)
    return g


def inbox_items(node: Node, sid: str, kind: str, gid: str) -> list[dict[str, Any]]:
    return [i for i in must(team("GET", f"/spaces/{sid}/inbox", node), "列收件箱")
            if i["type"] == kind and (i.get("details") or {}).get("goal_id") == gid]


def events(g: dict[str, Any]) -> list[str]:
    return [u["event"] for u in g["updates"] if u["event"]]


def goal_runs_settled(node: Node, sid: str, gid: str) -> bool:
    """这个目标至少起过一轮运行，并且都结束了。"""
    mine = [r for r in must(team("GET", f"/spaces/{sid}/runs?limit=500", node), "列运行") if r.get("goal_id") == gid]
    return bool(mine) and all(r["status"] in TERMINAL for r in mine)


def need_error(resp: Any, status: int, code: str) -> None:
    assert (resp.status, resp.code) == (status, code), f"{resp.status} {resp.code} {resp.body!r:.300}"


# ---------------------------------------------------------------------------
# 快档：接口行为
# ---------------------------------------------------------------------------


@pytest.mark.case("W-966")
def test_light_goal_needs_a_done_condition_to_start(cp: Cp, me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with team_space(cp, me, "claude") as (sid, emp):
        g = new_contract_goal(me, sid, emp)
        gid = g["id"]
        assert g["status"] == "planning" and g["key_results"] == [] and g["checks"] == []
        assert (g["contract_version"], g["require_merge_approval"], g["fail_limit"], g["ssh_hosts"]) == (1, True, 3, None)
        # 没有完成条件：确认计划、直接开工都是 400
        need_error(team("POST", f"/goals/{gid}/confirm-plan", me), 400, "team_goal_done_condition_required")
        need_error(team("POST", f"/spaces/{sid}/goals", me, {
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "require_plan_confirm": False}),
            400, "team_goal_done_condition_required")
        # 加一条人工检查后确认计划 → active
        added = must(team("POST", f"/goals/{gid}/checks", me, {"kind": "manual", "name": "acc-signoff"}), "加检查")
        assert [c["name"] for c in added["checks"]] == ["acc-signoff"]
        assert must(team("POST", f"/goals/{gid}/confirm-plan", me), "确认计划")["status"] == "active"
        quiet(me, sid)
        # 团队空间外的人看不到委托单版本
        assert team("GET", f"/goals/{gid}/contract-versions", outsider).status == 404


@pytest.mark.case("W-967")
def test_contract_edits_make_versions(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        gid = new_contract_goal(me, sid, emp)["id"]
        edit = {"constraints": "acc-no-network", "token_budget": 500000, "protected_paths": ["acc-secret.cfg"],
                "ssh_hosts": ["acc-host"]}
        g = must(team("PATCH", f"/goals/{gid}", me, edit), "改委托单")
        assert g["contract_version"] == 2
        versions = must(team("GET", f"/goals/{gid}/contract-versions", me), "列版本")
        assert [v["version"] for v in versions] == [2, 1]
        assert set(versions[0]["changed"]) == set(edit)
        snap = versions[0]["snapshot"]
        assert all(snap[k] == v for k, v in edit.items()), snap
        assert versions[0]["author_id"] == me.login["user"]["id"]
        assert events(goal(me, gid)).count("contract_updated") == 1
        # 只改停滞阈值：不是委托单字段，不出新版本
        must(team("PATCH", f"/goals/{gid}", me, {"stall_threshold": 4}), "改停滞阈值")
        assert goal(me, gid)["contract_version"] == 2
        assert len(must(team("GET", f"/goals/{gid}/contract-versions", me), "列版本")) == 2
        # 不许改的文件必须是字符串列表
        assert team("PATCH", f"/goals/{gid}", me, {"protected_paths": "acc-secret.cfg"}).status == 400


@pytest.mark.case("W-968")
def test_goal_checks_add_confirm_delete(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        g = new_contract_goal(me, sid, emp, require_plan_confirm=False,
                              checks=[{"kind": "manual", "name": "acc-signoff"}])
        gid = g["id"]
        assert g["status"] == "active" and g["done_progress"] == {"met": 0, "total": 1}
        # 命令型检查没有项目 → 400
        need_error(team("POST", f"/goals/{gid}/checks", me, {"kind": "command", "name": "acc-cmd", "command": "ls"}),
                   400, "team_goal_check_invalid")
        # 没有命令型检查，请平台复核 → 400
        need_error(team("POST", f"/goals/{gid}/run-checks", me), 400, "team_goal_no_command_checks")
        # 人工检查：我确认 → 通过、记在我名下、达成数 +1
        cid = goal(me, gid)["checks"][0]["id"]
        done = must(team("PATCH", f"/goal-checks/{cid}", me, {"confirmed": True}), "确认检查")
        assert (done["state"], done["confirmed_by"]) == ("passed", me.login["user"]["id"])
        assert goal(me, gid)["done_progress"] == {"met": 1, "total": 1}
        # 进行中的目标不能删掉最后一条完成条件
        need_error(team("DELETE", f"/goal-checks/{cid}", me), 400, "team_goal_done_condition_required")
        assert len(goal(me, gid)["checks"]) == 1


@pytest.mark.case("W-969")
@pytest.mark.slow(300)
def test_overdue_goal_is_paused_until_due_date_moves(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        gid = new_contract_goal(me, sid, emp, require_plan_confirm=False, due_date=today(-2),
                                checks=[{"kind": "manual", "name": "acc-signoff"}])["id"]
        paused = wait_for("过了截止日期的目标被暂停", when(lambda: goal(me, gid), lambda g: g["paused"]), timeout=150)
        assert paused["pause_reason"] == "deadline" and paused["pause_detail"]["due_date"] == today(-2)
        wait_for("收件箱里的暂停通知", lambda: inbox_items(me, sid, "goal_paused", gid), timeout=60)
        # 截止日期还没改：继续被拒
        need_error(team("POST", f"/goals/{gid}/resume", me), 409, "team_goal_overdue")
        must(team("PATCH", f"/goals/{gid}", me, {"due_date": today(7)}), "改截止日期")
        resumed = must(team("POST", f"/goals/{gid}/resume", me), "继续")
        assert resumed["paused"] is False and resumed["pause_reason"] is None
        quiet(me, sid)
        assert [e for e in events(goal(me, gid)) if e in ("paused", "resumed")] == ["paused", "resumed"]


def check_of(node: Node, gid: str) -> dict[str, Any]:
    return goal(node, gid)["checks"][0]


def check_settled(c: dict[str, Any]) -> bool:
    return c["state"] not in ("pending", "running")


def run_command_check(node: Node, sid: str, emp: dict[str, Any], project: str, command: str, ref_ok: Any) -> None:
    """一条命令型检查：先跑 command 通过，再改成 exit 3 → 失败、退出码 3。"""
    gid = new_contract_goal(node, sid, emp, require_plan_confirm=False, checks=[{
        "kind": "command", "name": "acc-cmd", "project_id": project, "timeout_seconds": 60, "command": command}])["id"]
    must(team("POST", f"/goals/{gid}/run-checks", node), "请平台复核")
    passed = wait_for("命令型检查通过", when(lambda: check_of(node, gid), check_settled), timeout=180)
    assert passed["state"] == "passed" and passed["exit_code"] == 0, f"{passed!r:.600}"
    assert ref_ok(passed["ref"]), f"检查记下的版本不对: {passed['ref']!r}"
    must(team("PATCH", f"/goal-checks/{passed['id']}", node, {"command": "exit 3"}), "改命令")
    assert check_of(node, gid)["state"] == "pending"
    must(team("POST", f"/goals/{gid}/run-checks", node), "再次复核")
    failed = wait_for("命令型检查失败", when(lambda: check_of(node, gid), check_settled), timeout=180)
    assert (failed["state"], failed["exit_code"]) == ("failed", 3), f"{failed!r:.600}"
    quiet(node, sid)


@pytest.mark.case("W-970")
@pytest.mark.slow(500)
def test_platform_runs_command_check_on_git_project(cp: Cp, me: Node) -> None:
    need_docker()
    with git_daemon() as (url, _bare), team_space(cp, me, "claude") as (sid, emp):
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
        run_command_check(me, sid, emp, project, 'test -n "$(git rev-parse HEAD)"',
                          lambda ref: bool(re.fullmatch(r"[0-9a-f]{40}", ref)))


@pytest.mark.case("W-971")
@pytest.mark.slow(500)
def test_platform_runs_command_check_on_ssh_project(cp: Cp, me: Node) -> None:
    need_docker()
    host_id = acc_name("sshhost")
    remote_dir = f"/home/{TARGET_USER}/{acc_name('w971')}"
    assert target_sh(f"mkdir -p {remote_dir}")[0] == 0
    try:
        with team_space(cp, me, "claude") as (sid, emp):
            must(team("POST", f"/employees/{emp['id']}/ssh-hosts", me,
                      {"id": host_id, "host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password",
                       "secret": TARGET_PASSWORD}), "登记 SSH 主机")
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
            must(team("POST", f"/projects/{project}/resources", me,
                      {"kind": "ssh", "ref": {"host_id": host_id, "dir": remote_dir}}), "挂 SSH 资源")
            run_command_check(me, sid, emp, project, "ls", lambda ref: ref == f"ssh:{host_id}")
    finally:
        rc, out = target_sh(f"rm -rf {remote_dir}")
        assert rc == 0, f"清理靶机目录失败: {out}"


# ---------------------------------------------------------------------------
# 周档：真模型 [双]
# ---------------------------------------------------------------------------


@pytest.mark.case("W-972")
@pytest.mark.weekly
@pytest.mark.slow(1500)
@pytest.mark.parametrize("engine", ENGINES)
def test_budget_exhausted_pauses_goal_until_budget_raised(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        g = must(team("POST", f"/spaces/{sid}/goals", me, {
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "key_results": KEY_RESULTS,
            "token_budget": 1, "require_plan_confirm": True,
            "description": "This is an acceptance test. While the goal is `planning`, submit a one-paragraph plan with "
                           "`goal_plan_submit` and end the run. Do nothing else."}), "建目标")
        gid = g["id"]
        paused = wait_for("起草计划的运行结束后目标因额度暂停", when(lambda: goal(me, gid), lambda x: x["paused"]), timeout=900)
        assert paused["pause_reason"] == "budget" and paused["pause_detail"]["used"] >= 1, f"{paused!r:.500}"
        assert inbox_items(me, sid, "goal_paused", gid) or wait_for(
            "收件箱里的暂停通知", lambda: inbox_items(me, sid, "goal_paused", gid), timeout=60)
        need_error(team("POST", f"/goals/{gid}/resume", me), 409, "team_goal_budget_exceeded")
        must(team("PATCH", f"/goals/{gid}", me, {"token_budget": 1_000_000_000}), "调高额度")
        assert must(team("POST", f"/goals/{gid}/resume", me), "继续")["paused"] is False
        quiet(me, sid)


@pytest.mark.case("W-973")
@pytest.mark.weekly
@pytest.mark.slow(1500)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_question_pauses_goal_until_answered(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        gid = must(team("POST", f"/spaces/{sid}/goals", me, {
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "key_results": KEY_RESULTS,
            "require_plan_confirm": False, "description": QUIET_RULES}), "建目标")["id"]
        wait_for("开工那一轮运行结束", lambda: goal_runs_settled(me, sid, gid), timeout=600)
        must(team("POST", f"/goals/{gid}/comments", me, {"content": (
            f"Acceptance test: call `goal_question_ask` now with goal_id `{gid}` and the question "
            "`acc-scope: should I cover only the API or also the UI?`, then end your run. Do nothing else.")}), "留言")
        paused = wait_for("员工提问后目标暂停", when(lambda: goal(me, gid), lambda x: x["paused"]), timeout=900)
        assert paused["pause_reason"] == "question" and (paused["pause_detail"]["question"] or "").strip(), f"{paused!r:.500}"
        wait_for("收件箱里的提问", lambda: inbox_items(me, sid, "goal_question", gid), timeout=60)
        # 回答 = 一条留言，目标自动继续
        must(team("POST", f"/goals/{gid}/comments", me, {"content": "acc-answer: API only."}), "回答")
        assert goal(me, gid)["paused"] is False
        quiet(me, sid)


@pytest.mark.case("W-974")
@pytest.mark.weekly
@pytest.mark.slow(1500)
@pytest.mark.parametrize("engine", ENGINES)
def test_touching_protected_file_pauses_goal(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    locked = f"{acc_name('locked')}.cfg"
    with git_daemon() as (url, _bare), team_space(cp, me, engine) as (sid, emp):
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
        gid = must(team("POST", f"/spaces/{sid}/goals", me, {
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "key_results": KEY_RESULTS,
            "require_plan_confirm": False, "protected_paths": [locked], "description": QUIET_RULES}), "建目标")["id"]
        wait_for("开工那一轮运行结束", lambda: goal_runs_settled(me, sid, gid), timeout=600)
        issue = new_issue(me, sid, project_id=project, goal_id=gid, assignee_type="employee", assignee_id=emp["id"],
                          description=(f"In your working directory (the project's Git checkout), create a file named "
                                       f"`{locked}` whose only content is `acc`, commit it, and push the current "
                                       "branch to origin. Do nothing else."))
        run = wait_run(me, issue["id"], timeout=900)
        assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
        paused = wait_for("改了不许改的文件后目标暂停", when(lambda: goal(me, gid), lambda x: x["paused"]), timeout=120)
        detail = paused["pause_detail"]
        assert paused["pause_reason"] == "protected_paths" and detail["files"] == [locked], f"{paused!r:.500}"
        assert detail["issue_id"] == issue["id"], detail
        assert inbox_items(me, sid, "goal_paused", gid)
        assert must(team("POST", f"/goals/{gid}/resume", me), "继续")["paused"] is False
        quiet(me, sid)


REPORT_ONCE = ("This is an acceptance test. In every run on this goal do exactly one thing: write one progress report with "
               "`goal_report_create` (summary `acc-report`, no key result changes), then end the run. Create no issues "
               "or sub-goals and do not change any key result.")


def report_after(node: Node, sid: str, gid: str, before: int) -> dict[str, Any]:
    """等这个目标多出一份汇报、它的运行都结束。"""
    return wait_for("数字员工写完这一轮的汇报", when(
        lambda: goal(node, gid), lambda g: len(reports(g)) > before and goal_runs_settled(node, sid, gid)), timeout=900)


@pytest.mark.case("W-983")
@pytest.mark.weekly
@pytest.mark.slow(2700)
@pytest.mark.parametrize("engine", ENGINES)
def test_reports_from_start_wakes_do_not_count_towards_stall(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        gid = must(team("POST", f"/spaces/{sid}/goals", me, {
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "key_results": KEY_RESULTS,
            "require_plan_confirm": False, "stall_threshold": 1, "description": REPORT_ONCE}), "建目标")["id"]
        g = report_after(me, sid, gid, 0)  # 开工那一轮
        assert (g["stalled"], g["unchanged_reviews"]) == (False, 0), f"开工那轮的汇报算成了复盘: {g['unchanged_reviews']}"
        must(team("PATCH", f"/goals/{gid}", me, {"constraints": acc_name("constraint")}), "改委托单")
        g = report_after(me, sid, gid, len(reports(g)))
        assert (g["stalled"], g["unchanged_reviews"]) == (False, 0), f"改委托单那轮的汇报算成了复盘: {g['unchanged_reviews']}"
        must(team("POST", f"/goals/{gid}/comments", me, {"content": "acc: write one more progress report now."}), "留言")
        g = report_after(me, sid, gid, len(reports(g)))
        assert g["stalled"], f"留言叫醒的汇报没算复盘: unchanged={g['unchanged_reviews']}"
        quiet(me, sid)
