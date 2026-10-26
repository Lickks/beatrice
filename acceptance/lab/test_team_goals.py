"""Team · 目标：W-155 ~ W-158（第 32 项，ADR-0026）。只经控制面 /team/v1 对外接口。

建目标会唤醒负责人起草计划；这几条只看接口结果，不等运行，收尾删团队空间时一并取消。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, must, new_employee, space_with_employees, team

KEY_RESULTS = [{"name": "acc-coverage", "comparator": "gte", "target_value": 95, "unit": "%"},
               {"name": "acc-bugs", "comparator": "lte", "target_value": 0, "current_value": 4}]


def new_goal(node: Node, sid: str, owner_id: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/goals", node, {
        "title": acc_name("goal"), "owner_type": "employee", "owner_id": owner_id, "key_results": KEY_RESULTS,
        **body}), "建目标")


@pytest.mark.case("W-155")
def test_goal_detail_fields_and_outsider_404(cp: Cp, me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"], description="acc goal", due_date="2030-01-01")
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        assert detail["status"] == "planning" and detail["owner_name"] == emp["name"]
        assert detail["proposer_id"] == me.login["user"]["id"]
        assert [(k["name"], k["current_value"], k["met"]) for k in detail["key_results"]] == [
            ("acc-coverage", 0, False), ("acc-bugs", 4, False)]
        assert detail["progress"] == {"met": 0, "total": 2}
        assert (detail["review_interval_seconds"], detail["stall_threshold"], detail["stalled"]) == (86400, 3, False)
        for key in ("issues", "sub_goals", "updates", "usage", "plan", "next_review_at", "due_date"):
            assert key in detail, key
        assert all(k["history"] == [] for k in detail["key_results"])
        assert g["id"] in [x["id"] for x in must(team("GET", f"/spaces/{sid}/goals", me), "列目标")]
        # 团队空间外的人：读、列、留言都是 404
        for method, path, body in (("GET", f"/goals/{g['id']}", None), ("GET", f"/spaces/{sid}/goals", None),
                                   ("POST", f"/goals/{g['id']}/comments", {"content": "acc-x"})):
            r = team(method, path, outsider, body)
            assert r.status == 404, (path, r.status, r.body)


@pytest.mark.case("W-156")
def test_goal_status_flow_and_permissions(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"])
        gid = g["id"]
        # 非提出人：确认计划、改、标达成都 403
        r = team("POST", f"/goals/{gid}/confirm-plan", member)
        assert (r.status, r.code) == (403, "team_goal_forbidden"), r.body
        assert team("PATCH", f"/goals/{gid}", member, {"title": "acc-hack"}).status == 403
        assert team("POST", f"/goals/{gid}/achieve", member).status == 403
        # 提出人确认 → active；再确认 409；in_review 之外不能重开
        assert must(team("POST", f"/goals/{gid}/confirm-plan", me), "确认计划")["status"] == "active"
        assert team("POST", f"/goals/{gid}/confirm-plan", me).status == 409
        assert team("POST", f"/goals/{gid}/reopen", me).status == 409
        # 成员可以留言
        must(team("POST", f"/goals/{gid}/comments", member, {"content": "acc-note"}), "留言")
        assert must(team("POST", f"/goals/{gid}/achieve", me), "标达成")["status"] == "achieved"
        assert team("POST", f"/goals/{gid}/cancel", me).status == 409
        events = [(u["kind"], u["event"]) for u in must(team("GET", f"/goals/{gid}", me), "读目标")["updates"]]
        assert events == [("system", "plan_confirmed"), ("comment", ""), ("system", "achieved")]
        other = new_goal(me, sid, emp["id"], require_plan_confirm=False)
        assert other["status"] == "active"
        assert must(team("POST", f"/goals/{other['id']}/cancel", me), "取消")["status"] == "cancelled"


@pytest.mark.case("W-157")
def test_issues_attach_to_goal_and_tree(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"], require_plan_confirm=False)
        top = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-top", "goal_id": g["id"]}), "建任务")
        assert top["goal"] == {"id": g["id"], "title": g["title"], "status": "active"}
        child = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-child", "parent_id": top["id"]}),
                     "建子任务")
        assert child["goal_id"] == g["id"], "子任务没继承父任务的目标"
        plain = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-plain"}), "建任务")
        assert plain["goal"] is None
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        assert [(i["title"], i["parent_id"]) for i in detail["issues"]] == [("acc-top", None),
                                                                           ("acc-child", top["id"])]
        assert detail["issues"][0]["creator_type"] == "member" and detail["issue_count"] == 2
        listed = must(team("GET", f"/spaces/{sid}/issues?goal_id={g['id']}", me), "按目标筛")["issues"]
        assert sorted(i["title"] for i in listed) == ["acc-child", "acc-top"]
        assert must(team("PATCH", f"/issues/{top['id']}", me, {"goal_id": None}), "摘掉目标")["goal"] is None
        assert must(team("GET", f"/issues/{child['id']}", me), "读子任务")["goal_id"] == g["id"]


@pytest.mark.case("W-158")
def test_key_result_history_comment_and_delete(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"], require_plan_confirm=False)
        sub = new_goal(me, sid, emp["id"], parent_id=g["id"], require_plan_confirm=False)
        kr = g["key_results"][0]["id"]
        assert must(team("PATCH", f"/key-results/{kr}", me, {"current_value": 96, "note": "acc"}), "改当前值")["met"]
        r = team("PATCH", f"/key-results/{kr}", me, {"current_value": 97,
                                                    "evidence": [{"type": "ci", "url": "ftp://acc"}]})
        assert (r.status, r.code) == (400, "evidence_required"), r.body
        r = team("POST", f"/goals/{g['id']}/unstall", me)
        assert (r.status, r.code) == (409, "team_goal_not_stalled"), r.body
        must(team("POST", f"/goals/{g['id']}/comments", me, {"content": "acc-comment"}), "留言")
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        hist = detail["key_results"][0]["history"]
        assert [(h["prev_value"], h["value"], h["actor_type"]) for h in hist] == [(0, 96, "member")]
        assert detail["progress"]["met"] == 1
        assert [u["content"] for u in detail["updates"] if u["kind"] == "comment"] == ["acc-comment"]
        assert [s["id"] for s in detail["sub_goals"]] == [sub["id"]]
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-t", "goal_id": g["id"]}), "建任务")
        must(team("DELETE", f"/goals/{g['id']}", me), "删目标")
        assert team("GET", f"/goals/{g['id']}", me).status == 404
        assert must(team("GET", f"/goals/{sub['id']}", me), "读子目标")["parent_id"] is None
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["goal"] is None
