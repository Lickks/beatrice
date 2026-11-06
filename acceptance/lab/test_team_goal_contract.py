"""Team · 目标委托单与闭环：W-966 ~ W-974、W-983（换路阶梯）、W-1086（每轮跑判据量进度）（ADR-0029、ADR-0032）。
[双]的几条（W-972 ~ W-974、W-983、W-1086）Claude、Codex 各跑。

只经控制面 /team/v1 对外接口。建目标、确认判据、继续都会让平台给负责人开一轮运行：快档的几条只看接口结果，
每次动作后立刻取消空间里在跑的运行，收尾删团队空间时再兜一次；周档的几条说明写得很死，让模型每一步只做一件可核对的事。
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from lab import Cp, Node, acc_name, delete_operator, target_sh
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER, lab_model
from test_team_goal_flow import goal, wait_for, when
from test_team_goals import BUDGET, MANUAL
from test_team_project_runs import git_daemon
from test_team_tools import ENGINES, must, need_docker, new_issue, team, team_space, wait_run

TERMINAL = ("completed", "failed", "cancelled")
QUIET_RULES = ("This is an acceptance test. Do nothing on your own: create no issues and sub-goals, change no files. In "
               "every iteration only do exactly what the newest human comment on the goal says, then call "
               "`goal_ledger_update` once with one attempt titled `acc-iteration` (result partial) and end the run.")


def today(days: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).strftime("%Y-%m-%d")


def quiet(node: Node, sid: str) -> None:
    """取消空间里还没结束的运行：建目标 / 确认计划 / 继续都会唤醒负责人。"""
    for run in must(team("GET", f"/spaces/{sid}/runs?limit=500", node), "列运行"):
        if run["status"] not in TERMINAL:
            team("POST", f"/runs/{run['id']}/cancel", node)


def new_contract_goal(node: Node, sid: str, emp: dict[str, Any], **body: Any) -> dict[str, Any]:
    """建一个目标（只给标题、负责人和额度，其余按 body），然后让平台开的运行停下。"""
    g = must(team("POST", f"/spaces/{sid}/goals", node, {
        "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": BUDGET,
        **body}), "建目标")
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
def test_light_goal_needs_a_verifier_to_start(cp: Cp, me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with team_space(cp, me, "claude") as (sid, emp):
        g = new_contract_goal(me, sid, emp)
        gid = g["id"]
        assert g["status"] == "drafting" and g["checks"] == []
        assert (g["contract_version"], g["merge_policy"], g["auto_achieve"], g["ssh_hosts"]) == (1, "gate", False, None)
        # 没有判据：确认判据是 400；根目标不给额度也是 400
        need_error(team("POST", f"/goals/{gid}/confirm-verifier", me), 400, "team_goal_verifier_required")
        need_error(team("POST", f"/spaces/{sid}/goals", me, {
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "checks": MANUAL}),
            400, "team_goal_budget_required")
        # 加一条人工检查后确认判据 → running
        added = must(team("POST", f"/goals/{gid}/checks", me, {"kind": "manual", "name": "acc-signoff"}), "加检查")
        assert [c["name"] for c in added["checks"]] == ["acc-signoff"]
        assert must(team("POST", f"/goals/{gid}/confirm-verifier", me), "确认判据")["status"] == "running"
        quiet(me, sid)
        # 团队空间外的人看不到委托单版本
        assert team("GET", f"/goals/{gid}/contract-versions", outsider).status == 404


@pytest.mark.case("W-967")
def test_contract_edits_make_versions(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        gid = new_contract_goal(me, sid, emp)["id"]
        edit = {"constraints": "acc-no-network", "token_budget": 500000, "protected_paths": ["acc-secret.cfg"],
                "ssh_hosts": ["acc-host"], "merge_policy": "approve"}
        g = must(team("PATCH", f"/goals/{gid}", me, edit), "改委托单")
        assert g["contract_version"] == 2
        versions = must(team("GET", f"/goals/{gid}/contract-versions", me), "列版本")
        assert [v["version"] for v in versions] == [2, 1]
        assert set(versions[0]["changed"]) == set(edit)
        snap = versions[0]["snapshot"]
        assert all(snap[k] == v for k, v in edit.items()), snap
        assert versions[0]["author_id"] == me.login["user"]["id"]
        assert events(goal(me, gid)).count("contract_updated") == 1
        # 只改阶梯每级几轮：不是委托单字段，不出新版本
        must(team("PATCH", f"/goals/{gid}", me, {"stall_threshold": 4}), "改阶梯轮数")
        assert goal(me, gid)["contract_version"] == 2
        assert len(must(team("GET", f"/goals/{gid}/contract-versions", me), "列版本")) == 2
        # 不许改的文件必须是字符串列表；额度不能清空
        assert team("PATCH", f"/goals/{gid}", me, {"protected_paths": "acc-secret.cfg"}).status == 400
        need_error(team("PATCH", f"/goals/{gid}", me, {"token_budget": None}), 400, "team_goal_budget_required")


@pytest.mark.case("W-968")
def test_goal_checks_add_confirm_delete(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        g = new_contract_goal(me, sid, emp, checks=MANUAL)
        gid = g["id"]
        assert g["status"] == "running" and g["verifier"]["manual_total"] == 1 and g["verifier"]["manual_passed"] == 0
        # 命令检查没有项目 → 400；指标正则没有捕获组 → 400
        need_error(team("POST", f"/goals/{gid}/checks", me, {"kind": "command", "name": "acc-cmd", "command": "ls"}),
                   400, "team_goal_check_invalid")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        need_error(team("POST", f"/goals/{gid}/checks", me, {
            "kind": "command", "name": "acc-cmd", "command": "ls", "project_id": project,
            "metric": {"pattern": "no group", "target": 1}}), 400, "team_goal_check_invalid")
        # 没有命令检查，请平台复核 → 400
        need_error(team("POST", f"/goals/{gid}/run-checks", me), 400, "team_goal_no_command_checks")
        # 人工检查：我确认 → 通过、记在我名下
        cid = goal(me, gid)["checks"][0]["id"]
        done = must(team("PATCH", f"/goal-checks/{cid}", me, {"confirmed": True}), "确认检查")
        assert (done["state"], done["confirmed_by"]) == ("passed", me.login["user"]["id"])
        assert goal(me, gid)["verifier"]["manual_passed"] == 1
        # 推进中的目标不能删掉最后一条检查
        need_error(team("DELETE", f"/goal-checks/{cid}", me), 400, "team_goal_verifier_required")
        assert len(goal(me, gid)["checks"]) == 1
        quiet(me, sid)


@pytest.mark.case("W-969")
@pytest.mark.slow(300)
def test_overdue_goal_is_paused_until_due_date_moves(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        gid = new_contract_goal(me, sid, emp, due_date=today(-2), checks=MANUAL)["id"]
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
    gid = new_contract_goal(node, sid, emp, checks=[{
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
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": 1,
            "description": "This is an acceptance test. While the goal is `drafting`, propose a verifier with exactly "
                           "one manual check named `acc-signoff` using `goal_verifier_propose`, and end the run. "
                           "Do nothing else."}), "建目标")
        gid = g["id"]
        assert g["status"] == "drafting"
        paused = wait_for("起草判据的运行结束后目标因额度暂停", when(lambda: goal(me, gid), lambda x: x["paused"]), timeout=900)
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
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": BUDGET,
            "checks": MANUAL, "description": QUIET_RULES}), "建目标")["id"]
        wait_for("开工那一轮运行结束", lambda: goal_runs_settled(me, sid, gid), timeout=600)
        must(team("POST", f"/goals/{gid}/comments", me, {"content": (
            f"Acceptance test: call `goal_question_ask` now with goal_id `{gid}` and the question "
            "`acc-scope: may I delete the production table?`, then end your run. Do nothing else.")}), "留言")
        paused = wait_for("员工提问后目标暂停", when(lambda: goal(me, gid), lambda x: x["paused"]), timeout=900)
        assert paused["pause_reason"] == "question" and (paused["pause_detail"]["question"] or "").strip(), f"{paused!r:.500}"
        items = wait_for("收件箱里的提问", lambda: inbox_items(me, sid, "goal_paused", gid), timeout=60)
        assert items[0]["details"]["reason"] == "question" and items[0]["severity"] == "action_required"
        # 回答 = 一条留言，目标自动继续
        must(team("POST", f"/goals/{gid}/comments", me, {"content": "acc-answer: no, keep it."}), "回答")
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
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": BUDGET,
            "checks": MANUAL, "protected_paths": [locked], "description": QUIET_RULES}), "建目标")["id"]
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


STAY_STILL = ("This is an acceptance test. In every iteration do exactly one thing: call `goal_ledger_update` with one "
              "attempt titled `acc-still` (result failed, detail `acc`), then end the run. Never change files, never "
              "create issues or sub-goals. When you are told you are at escalation level 3, call `goal_escalate` "
              "with summary `acc-stuck`, tried `acc`, options [`acc-a`, `acc-b`], recommendation `acc-a`, then end "
              "the run. When you are asked for a second opinion, write `acc-advice` as the consult and end the run.")


def ladder_events(g: dict[str, Any]) -> int:
    return sum(1 for u in g["updates"] if u["event"] == "ladder")


@pytest.mark.case("W-983")
@pytest.mark.weekly
@pytest.mark.slow(3600)
@pytest.mark.parametrize("engine", ENGINES)
def test_no_progress_climbs_the_ladder_then_hands_to_a_human(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    other = "codex" if engine == "claude" else "claude"
    consultant: dict[str, Any] | None = None
    try:
        with git_daemon() as (url, _bare), team_space(cp, me, engine) as (sid, emp):
            consultant = must(team("POST", f"/spaces/{sid}/employees", me, {
                "name": acc_name("consult"), "engine": other, "access": "space", "model": lab_model(me, sid, other)}),
                "建顾问（引擎和负责人不同）")
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
            must(team("POST", f"/projects/{project}/resources", me,
                      {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
            gid = must(team("POST", f"/spaces/{sid}/goals", me, {
                "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": BUDGET,
                "stall_threshold": 1, "consultant_id": consultant["id"], "description": STAY_STILL,
                "checks": [{"kind": "command", "name": "acc-never", "command": "exit 1", "project_id": project}]}),
                "建目标")["id"]
            # 每轮判据都不过：1 反思 → 2 顾问给第二意见 → 3 收窄，员工交决策包后暂停找人
            paused = wait_for("阶梯走完后目标暂停找人", when(lambda: goal(me, gid), lambda g: g["paused"]), timeout=3000)
            assert paused["pause_reason"] == "escalated", f"{paused['pause_reason']} {paused['pause_detail']!r:.400}"
            assert ladder_events(paused) == 3, [u["event"] for u in paused["updates"]]
            roles = [i["role"] for i in reversed(paused["iterations"])]
            assert "consult" in roles and roles[-1] == "escalate", roles
            assert paused["ledger"]["consults"] and paused["ledger"]["consults"][0]["author_id"] == consultant["id"]
            assert any(a["title"] == "acc-still" for a in paused["ledger"]["attempts"])
            assert inbox_items(me, sid, "goal_paused", gid)
            # 人回一句话：暂停解除、阶梯回到 0 级
            must(team("POST", f"/goals/{gid}/comments", me, {"content": "acc: go with acc-a"}), "回答")
            g = goal(me, gid)
            assert (g["paused"], g["ladder_level"]) == (False, 0), f"{g['paused']} {g['ladder_level']}"
            quiet(me, sid)
    finally:
        if consultant is not None:
            delete_operator(cp, consultant["username"])


@pytest.mark.case("W-1086")
@pytest.mark.weekly
@pytest.mark.slow(2700)
@pytest.mark.parametrize("engine", ENGINES)
def test_platform_measures_progress_every_iteration_until_verified(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    host_id = acc_name("sshhost")
    remote_dir = f"/home/{TARGET_USER}/{acc_name('w1086')}"
    assert target_sh(f"mkdir -p {remote_dir}")[0] == 0
    try:
        with team_space(cp, me, engine) as (sid, emp):
            must(team("POST", f"/employees/{emp['id']}/ssh-hosts", me,
                      {"id": host_id, "host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password",
                       "secret": TARGET_PASSWORD}), "登记 SSH 主机")
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
            must(team("POST", f"/projects/{project}/resources", me,
                      {"kind": "ssh", "ref": {"host_id": host_id, "dir": remote_dir}}), "挂 SSH 资源")
            rules = (f"This is an acceptance test. In every iteration do exactly one thing: with beatrice_ssh on host "
                     f"`{host_id}`, create ONE new empty file in `{remote_dir}` named `acc-step-<n>` where <n> is the "
                     "number of acc-step files already there plus one. Then call `goal_ledger_update` with one attempt "
                     "titled `acc-step-<n>` (result worked) and end the run. Never create more than one file per "
                     "iteration, never create issues or sub-goals.")
            gid = must(team("POST", f"/spaces/{sid}/goals", me, {
                "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": BUDGET,
                "description": rules, "checks": [{
                    "kind": "command", "name": "acc-steps", "project_id": project,
                    "command": "echo steps: $(ls acc-step-* 2>/dev/null | wc -l)",
                    "metric": {"pattern": r"steps: (\d+)", "comparator": "gte", "target": 2}}]}), "建目标")["id"]
            done = wait_for("判据全过、目标待验收", when(lambda: goal(me, gid), lambda g: g["status"] == "verified"),
                            timeout=2400)
            check = done["checks"][0]
            assert (check["state"], check["metric_value"]) == ("passed", 2), f"{check!r:.400}"
            values = [r["metric_value"] for r in check["history"] if r["purpose"] == "iteration"]
            assert values == sorted(values) and values[-1] == 2 and len(values) >= 2, values
            assert len(done["iterations"]) >= 2 and done["ledger"]["attempts"], f"{done['iterations']!r:.400}"
            assert inbox_items(me, sid, "goal_verified", gid), "提出人没收到待验收"
            assert must(team("POST", f"/goals/{gid}/achieve", me), "验收")["status"] == "achieved"
    finally:
        rc, out = target_sh(f"rm -rf {remote_dir}")
        assert rc == 0, f"清理靶机目录失败: {out}"
