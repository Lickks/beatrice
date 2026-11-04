"""Team · 追加（ADR-0026）：W-110（运行结束没人推 → 纠偏一次 → 上报）、W-160（目标走一遍长期推进，再把班子发布成
团队模板装进另一个团队空间）。[双]：Claude、Codex 各跑。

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


def reports(g: dict[str, Any]) -> list[dict[str, Any]]:
    return [u for u in g["updates"] if u["kind"] == "report"]


def goal_runs_idle(node: Node, sid: str, gid: str) -> bool:
    active = must(team("GET", f"/spaces/{sid}/runs?status=active", node), "列运行")
    return not [r for r in active if r.get("goal_id") == gid]


def comment_and_wait_report(node: Node, sid: str, gid: str, text: str) -> dict[str, Any]:
    before = len(reports(goal(node, gid)))
    must(team("POST", f"/goals/{gid}/comments", node, {"content": text}), "在目标上留言")
    return wait_for(f"留言「{text[:30]}」后的进展汇报",
                    when(lambda: goal(node, gid),
                         lambda g: len(reports(g)) > before and goal_runs_idle(node, sid, gid)))


def kr(g: dict[str, Any], name: str) -> dict[str, Any]:
    return next(k for k in g["key_results"] if k["name"] == name)


@pytest.mark.case("W-160")
@pytest.mark.weekly
@pytest.mark.slow(5400)
@pytest.mark.parametrize("engine", ENGINES)
def test_goal_long_running_flow_then_publish_as_template(cp: Cp, me: Node, engine: str) -> None:
    tag = acc_name("w160")
    task_title, sub_title = f"acc-task-{tag}", f"acc-sub-{tag}"
    installed: list[str] = []
    with space_with_employees(cp, me) as (sid, made), space_with_employees(cp, me) as (sid2, _):
        leader = new_employee(me, sid, made, engine=engine, access="space")
        member = new_employee(me, sid, made, engine=engine, access="space")
        sub_owner = new_employee(me, sid, made, engine=engine, access="space")
        squad = must(team("POST", f"/spaces/{sid}/squads", me, {"name": acc_name("squad"), "leader_id": leader["id"]}),
                     "建小队")
        must(team("POST", f"/squads/{squad['id']}/members", me,
                  {"member_type": "employee", "member_id": member["id"], "role": "worker"}), "加小队成员")
        rules = (
            "This is an acceptance test with exact steps. Follow them literally and do nothing else.\n"
            "- While the goal is `planning`: submit a one-paragraph plan with `goal_plan_submit`. Do not change the "
            "key results. Do not create issues.\n"
            "- In the first review after the plan is confirmed: create exactly one issue titled "
            f"`{task_title}` assigned to employee id `{member['id']}` with the description `Post one comment saying "
            "ok, then set this issue to in_review.`; create exactly one sub-goal titled "
            f"`{sub_title}` owned by employee id `{sub_owner['id']}` with one key result named `acc-sub-kr` "
            "(gte, target 1, current 0) and the description `Acceptance test: in every review only write one "
            "progress report; never create issues.`; then write one progress report. Do not change key results.\n"
            "- In every later review: do exactly what the newest human message on the goal says, then write exactly "
            "one progress report with `goal_report_create`. Never create other issues or sub-goals.")
        g = must(team("POST", f"/spaces/{sid}/goals", me, {
            "title": f"acc-goal-{tag}", "description": rules, "owner_type": "squad", "owner_id": squad["id"],
            "review_interval_seconds": None, "stall_threshold": 3, "require_plan_confirm": True,
            "key_results": [{"name": "acc-coverage", "comparator": "gte", "target_value": 2, "current_value": 0},
                            {"name": "acc-signoff", "comparator": "gte", "target_value": 1, "current_value": 0}],
        }), "建目标")
        gid = g["id"]
        assert g["status"] == "planning" and g["proposer_id"] == me.login["user"]["id"]

        # 1. leader 起草计划 → 提出人收到确认请求 → 确认
        g = wait_for("leader 提交计划", when(lambda: goal(me, gid), lambda x: bool(x.get("plan_submitted_at"))))
        assert g["plan"].strip() and g["status"] == "planning"
        wait_for("计划待确认的收件箱", lambda: "goal_plan_submitted" in inbox_types(me, sid))
        # 规划阶段 leader 可能已经写过汇报：开工那一轮要多出一份才算跑完
        drafted = len(reports(goal(me, gid)))
        must(team("POST", f"/goals/{gid}/confirm-plan", me), "确认计划")

        # 2. 开工：拆出一个任务和一个子目标，任务树里看得到
        g = wait_for("开工后的第一份进展汇报",
                     when(lambda: goal(me, gid), lambda x: len(reports(x)) > drafted and goal_runs_idle(me, sid, gid)))
        made_tasks = [i for i in g["issues"] if i["title"] == task_title]
        assert made_tasks, f"任务树里没有 leader 拆出的任务: {g['issues']!r:.800}"
        task = made_tasks[0]
        assert (task["creator_type"], task["creator_id"]) == ("employee", leader["id"])
        assert task["assignee_id"] == member["id"] and task["goal"]["id"] == gid
        subs = [s for s in g["sub_goals"] if s["title"] == sub_title]
        assert subs and subs[0]["owner_id"] == sub_owner["id"] and subs[0]["proposer_id"] == g["proposer_id"]
        assert g["status"] == "active" and not g["stalled"]

        # 3. 复盘：覆盖率带证据推进；签核项一直不动 → 连续 3 次复盘没动时停滞并上报。
        #    除了人留言，子目标、任务的变化也会叫醒负责人复盘，停滞落在第几轮不固定：不动地复盘到停滞为止
        g = comment_and_wait_report(me, sid, gid, (
            "Set key result `acc-coverage` to 1 with `goal_key_result_update`, evidence: CI link "
            "`https://ci.example.invalid/acc/1`. Leave `acc-signoff` unchanged."))
        assert kr(g, "acc-coverage")["current_value"] == 1
        evidence = kr(g, "acc-coverage")["history"][-1]["evidence"]
        assert evidence and evidence[0].get("url") == "https://ci.example.invalid/acc/1", f"{evidence!r}"
        for _ in range(4):
            if g["stalled"]:
                break
            g = comment_and_wait_report(me, sid, gid, (
                "Do not change any key result this time. Just write your progress report."))
        assert g["stalled"], f"签核项连续多次复盘没动却没停滞: unchanged={g['unchanged_reviews']}"
        assert kr(g, "acc-signoff")["current_value"] == 0
        stalled = [u for u in g["updates"] if u["kind"] == "system" and u["event"] == "stalled"]
        assert stalled and "acc-signoff" in stalled[-1]["content"], f"{stalled!r:.400}"
        assert "goal_stalled" in inbox_types(me, sid)

        # 4. 留言解除停滞、补齐两条关键结果 → leader 提交 → 提出人确认达成
        g = comment_and_wait_report(me, sid, gid, (
            "Set key result `acc-coverage` to 2 (evidence: CI link `https://ci.example.invalid/acc/2`) and key result "
            "`acc-signoff` to 1 (evidence: CI link `https://ci.example.invalid/acc/3`) with "
            "`goal_key_result_update`. Then call `goal_submit`."))
        assert not g["stalled"] and all(k["met"] for k in g["key_results"]), f"{g['key_results']!r:.600}"
        assert g["status"] == "in_review", f"全部达标后 leader 没提交: {g['status']}"
        g = must(team("POST", f"/goals/{gid}/achieve", me), "确认达成")
        assert g["status"] == "achieved"

        # 5. 把这套班子发布成团队模板，装进另一个团队空间
        sub_goal_id = subs[0]["id"]
        tpl = must(team("POST", f"/spaces/{sid}/templates", me, {
            "name": acc_name("tpl"), "description": "W-160",
            "employee_ids": [leader["id"], member["id"], sub_owner["id"]], "squad_ids": [squad["id"]],
            "goal_ids": [gid, sub_goal_id], "skill_ids": [], "project_ids": [], "autopilot_ids": [],
        }), "发布模板")
        template_id = tpl["id"]
        try:
            preview = must(team("POST", f"/templates/{template_id}/preview", me, {"space_id": sid2}), "预览")["items"]
            assert {i["kind"] for i in preview} >= {"employee", "squad", "goal"}
            result = must(team("POST", f"/templates/{template_id}/install", me, {
                "space_id": sid2, "items": create_all(preview, engine, lab_model(me, sid2, engine))}), "安装")
            created = result["created"]
            installed = [e["id"] for e in created["employees"]]
            assert len(installed) == 3 and len(created["squads"]) == 1 and len(created["goals"]) == 2
            for emp_id in installed:
                emp = must(team("GET", f"/employees/{emp_id}", me), "读装出来的员工")
                assert emp["owner_id"] == me.login["user"]["id"] and emp["engine"] == engine
            goals2 = must(team("GET", f"/spaces/{sid2}/goals", me), "列另一个空间的目标")
            assert {x["status"] for x in goals2} == {"planning"} and len(goals2) == 2
            top = next(x for x in goals2 if not x["parent_id"])
            assert top["owner_type"] == "squad" and [k["current_value"] for k in top["key_results"]] == [0, 0]
        finally:
            usernames = [must(team("GET", f"/employees/{e}", me), "读员工")["username"] for e in installed]
            must(team("POST", f"/templates/{template_id}/withdraw", me), "撤回模板")
            for name in usernames:
                delete_operator(cp, name)
