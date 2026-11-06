"""Team · 追加（ADR-0026、ADR-0032）：W-110（运行结束没人推 → 纠偏一次 → 上报）、W-160（目标走一遍：起草判据、
拆任务、负责人验收、人验收，再把班子发布成团队模板装进另一个团队空间）。[双]：Claude、Codex 各跑。

只经控制面 /team/v1 对外接口；数字员工在节点上真跑。说明写得很死，让模型每一步只做一件可核对的事。
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

import pytest

from lab import Cp, Node, acc_name, delete_operator
from test_team_employees import lab_model, new_employee, space_with_employees
from test_team_templates import create_all
from test_team_tools import ENGINES, comments, must, new_issue, runs, team

TERMINAL = ("completed", "failed", "cancelled")
STEP_TIMEOUT = 900


def wait_for(what: str, probe: Callable[[], Any], timeout: float = STEP_TIMEOUT) -> Any:
    deadline, last = time.time() + timeout, None
    while time.time() < deadline:
        last = probe()
        if last:
            return last
        time.sleep(5)
    raise AssertionError(f"{timeout:.0f}s 内没等到：{what}")


def when(get: Callable[[], Any], ok: Callable[[Any], bool]) -> Callable[[], Any]:
    """wait_for 的探针：取一次值，满足条件就返回它。"""
    def probe() -> Any:
        value = get()
        return value if ok(value) else None
    return probe


def inbox_types(node: Node, sid: str) -> list[str]:
    return [i["type"] for i in must(team("GET", f"/spaces/{sid}/inbox", node), "列收件箱")]


# ---------------------------------------------------------------------------
# W-110：运行结束没人推
# ---------------------------------------------------------------------------


@pytest.mark.case("W-110")
@pytest.mark.weekly
@pytest.mark.slow(1200)
@pytest.mark.parametrize("engine", ENGINES)
def test_run_without_next_step_is_corrected_once_then_escalated(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=(
            "This is an acceptance test. On every run, including any later run on this issue, do exactly this and "
            "nothing else: post one comment on this issue saying `noted`. Never change this issue's status, never "
            "register a wakeup, never create issues — even if a later message asks you to."))

        def two_runs_done() -> list[dict[str, Any]] | None:
            seen = runs(me, issue["id"])
            return seen if len(seen) >= 2 and all(r["status"] in TERMINAL for r in seen) else None

        seen = wait_for("首轮运行和一次纠偏运行都结束", two_runs_done)
        first, correction = seen[-1], seen[-2]
        assert first["status"] == "completed", f"首轮没成功: {first!r:.400}"
        assert correction["trigger_source"] == "handoff" and correction["handoff_source_run_id"] == first["id"], \
            f"第二次运行不是对首轮的纠偏: {correction!r:.400}"
        time.sleep(20)  # 纠偏只有一次：不会再排第三次
        assert len(runs(me, issue["id"])) == 2
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["status"] == "todo"  # 从不改状态
        system = [c for c in comments(me, issue["id"]) if c["author_type"] == "system" and "stuck" in c["content"]]
        assert len(system) == 1, f"没有恰好一条上报评论: {comments(me, issue['id'])!r:.600}"
        items = [i for i in must(team("GET", f"/spaces/{sid}/inbox", me), "列收件箱")
                 if i["type"] == "handoff_stalled" and i["issue_id"] == issue["id"]]
        assert len(items) == 1 and items[0]["severity"] == "action_required", f"{items!r:.400}"


# ---------------------------------------------------------------------------
# W-160：目标走一遍长期推进 + 发布团队模板
# ---------------------------------------------------------------------------


def goal(node: Node, gid: str) -> dict[str, Any]:
    return must(team("GET", f"/goals/{gid}", node), "读目标")


def goal_runs_idle(node: Node, sid: str, gid: str) -> bool:
    active = must(team("GET", f"/spaces/{sid}/runs?status=active", node), "列运行")
    return not [r for r in active if r.get("goal_id") == gid]


@pytest.mark.case("W-160")
@pytest.mark.weekly
@pytest.mark.slow(5400)
@pytest.mark.parametrize("engine", ENGINES)
def test_goal_long_running_flow_then_publish_as_template(cp: Cp, me: Node, engine: str) -> None:
    tag = acc_name("w160")
    task_title = f"acc-task-{tag}"
    installed: list[str] = []
    with space_with_employees(cp, me) as (sid, made), space_with_employees(cp, me) as (sid2, _):
        leader = new_employee(me, sid, made, engine=engine, access="space")
        member = new_employee(me, sid, made, engine=engine, access="space")
        squad = must(team("POST", f"/spaces/{sid}/squads", me, {"name": acc_name("squad"), "leader_id": leader["id"]}),
                     "建小队")
        must(team("POST", f"/squads/{squad['id']}/members", me,
                  {"member_type": "employee", "member_id": member["id"], "role": "worker"}), "加小队成员")
        rules = (
            "This is an acceptance test with exact steps. Follow them literally and do nothing else.\n"
            "- While the goal is `drafting`: propose the verifier with `goal_verifier_propose`: exactly one manual "
            "check named `acc-signoff` and one milestone titled `acc-ship`. Do not create issues.\n"
            "- In the first iteration after the verifier is confirmed: create exactly one issue titled "
            f"`{task_title}` assigned to employee id `{member['id']}` with the description `Post one comment saying "
            "ok, then set this issue to in_review.`; then call `goal_ledger_update` once and end the run.\n"
            f"- In later iterations: if `{task_title}` is `in_review`, set it to `done`. When the issue is done, mark "
            "milestone `acc-ship` done and call `goal_submit`. Always end with one `goal_ledger_update`. Never create "
            "other issues.")
        g = must(team("POST", f"/spaces/{sid}/goals", me, {
            "title": f"acc-goal-{tag}", "description": rules, "owner_type": "squad", "owner_id": squad["id"],
            "token_budget": 50_000_000}), "建目标")
        gid = g["id"]
        assert g["status"] == "drafting" and g["proposer_id"] == me.login["user"]["id"]

        # 1. leader 起草判据 → 提出人收到确认请求 → 确认
        g = wait_for("leader 提交判据", when(lambda: goal(me, gid), lambda x: bool(x["checks"])))
        assert [c["name"] for c in g["checks"]] == ["acc-signoff"] and g["status"] == "drafting"
        wait_for("判据待确认的收件箱", lambda: "goal_verifier_proposed" in inbox_types(me, sid))
        must(team("POST", f"/goals/{gid}/confirm-verifier", me), "确认判据")

        # 2. 开工：拆出一个任务，任务树里看得到
        g = wait_for("leader 拆出任务", when(lambda: goal(me, gid), lambda x: any(
            i["title"] == task_title for i in x["issues"])))
        task = next(i for i in g["issues"] if i["title"] == task_title)
        assert (task["creator_type"], task["creator_id"]) == ("employee", leader["id"])
        assert task["assignee_id"] == member["id"] and task["goal"]["id"] == gid

        # 3. 成员交付 → leader 自己验收任务；人一次都不用点
        g = wait_for("leader 验收了任务、目标待验收",
                     when(lambda: goal(me, gid), lambda x: x["status"] == "verified" and goal_runs_idle(me, sid, gid)),
                     timeout=3600)
        task = next(i for i in g["issues"] if i["title"] == task_title)
        assert task["status"] == "done", f"任务没被 leader 验收: {task['status']}"
        assert [m["status"] for m in g["ledger"]["milestones"]] == ["done"], g["ledger"]["milestones"]
        assert g["iteration_count"] >= 2
        assert "goal_verified" in inbox_types(me, sid)
        g = must(team("POST", f"/goals/{gid}/achieve", me), "验收达成")
        assert g["status"] == "achieved"

        # 4. 把这套班子发布成团队模板，装进另一个团队空间
        tpl = must(team("POST", f"/spaces/{sid}/templates", me, {
            "name": acc_name("tpl"), "description": "W-160",
            "employee_ids": [leader["id"], member["id"]], "squad_ids": [squad["id"]],
            "goal_ids": [gid], "skill_ids": [], "project_ids": [], "autopilot_ids": [],
        }), "发布模板")
        template_id = tpl["id"]
        try:
            preview = must(team("POST", f"/templates/{template_id}/preview", me, {"space_id": sid2}), "预览")["items"]
            assert {i["kind"] for i in preview} >= {"employee", "squad", "goal"}
            result = must(team("POST", f"/templates/{template_id}/install", me, {
                "space_id": sid2, "items": create_all(preview, engine, lab_model(me, sid2, engine))}), "安装")
            created = result["created"]
            installed = [e["id"] for e in created["employees"]]
            assert len(installed) == 2 and len(created["squads"]) == 1 and len(created["goals"]) == 1
            for emp_id in installed:
                emp = must(team("GET", f"/employees/{emp_id}", me), "读装出来的员工")
                assert emp["owner_id"] == me.login["user"]["id"] and emp["engine"] == engine
            goals2 = must(team("GET", f"/spaces/{sid2}/goals", me), "列另一个空间的目标")
            assert [x["status"] for x in goals2] == ["drafting"]
            top = goals2[0]
            assert top["owner_type"] == "squad" and top["token_budget"] == 50_000_000
            assert [c["name"] for c in goal(me, top["id"])["checks"]] == ["acc-signoff"]
            assert goal(me, top["id"])["iteration_count"] == 0, "装出来的目标不该自己开工"
        finally:
            usernames = [must(team("GET", f"/employees/{e}", me), "读员工")["username"] for e in installed]
            must(team("POST", f"/templates/{template_id}/withdraw", me), "撤回模板")
            for name in usernames:
                delete_operator(cp, name)
