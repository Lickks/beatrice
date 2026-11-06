"""Team · 目标：W-155 ~ W-158（ADR-0032）。只经控制面 /team/v1 对外接口。

带检查建的目标直接推进中，平台很快会给负责人开第一轮运行；这几条只看接口结果，不等运行，收尾删团队空间时一并取消。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, must, new_employee, space_with_employees, team

MANUAL = [{"kind": "manual", "name": "acc-signoff"}]
BUDGET = 1_000_000


def new_goal(node: Node, sid: str, owner_id: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/goals", node, {
        "title": acc_name("goal"), "owner_type": "employee", "owner_id": owner_id, "token_budget": BUDGET,
        "checks": MANUAL, **body}), "建目标")


@pytest.mark.case("W-155")
def test_goal_detail_fields_and_outsider_404(cp: Cp, me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        r = team("POST", f"/spaces/{sid}/goals", me, {"title": acc_name("goal"), "owner_type": "employee",
                                                       "owner_id": emp["id"]})
        assert (r.status, r.code) == (400, "team_goal_budget_required"), r.body
        g = new_goal(me, sid, emp["id"], description="acc goal", due_date="2030-01-01")
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        assert detail["status"] == "running" and detail["owner_name"] == emp["name"]
        assert detail["proposer_id"] == me.login["user"]["id"] and detail["verifier_confirmed_at"]
        assert detail["verifier"] == {"passed": 0, "total": 0, "manual_passed": 0, "manual_total": 1}
        assert (detail["merge_policy"], detail["auto_achieve"], detail["stall_threshold"], detail["ladder_level"]) == (
            "gate", False, 3, 0)
        assert detail["usage"]["budget"]["limit"] == BUDGET
        assert detail["wait"]["kind"] in ("starting", "iterating"), detail["wait"]
        assert set(detail["ledger"]) == {"milestones", "attempts", "facts", "decisions", "consults"}
        for key in ("issues", "sub_goals", "updates", "iterations", "checks", "merge_requests", "due_date"):
            assert key in detail, key
        draft = new_goal(me, sid, emp["id"], checks=[])
        # 没给检查：起草判据，平台给负责人开一轮起草（还没开就显示等人确认）
        assert draft["status"] == "drafting" and draft["wait"]["kind"] in ("confirm", "iterating"), draft["wait"]
        listed = [x["id"] for x in must(team("GET", f"/spaces/{sid}/goals?status=drafting", me), "列目标")]
        assert listed == [draft["id"]]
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
        g = new_goal(me, sid, emp["id"], checks=[])
        gid = g["id"]
        # 没有判据不能确认；加一条人工检查
        r = team("POST", f"/goals/{gid}/confirm-verifier", me)
        assert (r.status, r.code) == (400, "team_goal_verifier_required"), r.body
        must(team("POST", f"/goals/{gid}/checks", me, {"kind": "manual", "name": "acc-signoff"}), "加检查")
        # 非提出人：确认判据、改、标达成都 403
        r = team("POST", f"/goals/{gid}/confirm-verifier", member)
        assert (r.status, r.code) == (403, "team_goal_forbidden"), r.body
        assert team("PATCH", f"/goals/{gid}", member, {"title": "acc-hack"}).status == 403
        assert team("POST", f"/goals/{gid}/achieve", member).status == 403
        # 提出人确认 → running；再确认 409；只有待验收能退回
        assert must(team("POST", f"/goals/{gid}/confirm-verifier", me), "确认判据")["status"] == "running"
        assert team("POST", f"/goals/{gid}/confirm-verifier", me).status == 409
        assert team("POST", f"/goals/{gid}/reopen", me).status == 409
        # 成员可以留言
        must(team("POST", f"/goals/{gid}/comments", member, {"content": "acc-note"}), "留言")
        assert must(team("POST", f"/goals/{gid}/achieve", me), "标达成")["status"] == "achieved"
        assert team("POST", f"/goals/{gid}/cancel", me).status == 409
        events = [(u["kind"], u["event"]) for u in must(team("GET", f"/goals/{gid}", me), "读目标")["updates"]
                  if u["event"] != "contract_updated"]
        assert events == [("system", "verifier_confirmed"), ("comment", ""), ("system", "achieved")], events
        other = new_goal(me, sid, emp["id"])
        assert other["status"] == "running"
        assert must(team("POST", f"/goals/{other['id']}/cancel", me), "取消")["status"] == "cancelled"


@pytest.mark.case("W-157")
def test_issues_attach_to_goal_and_tree(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"])
        top = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-top", "goal_id": g["id"]}), "建任务")
        assert top["goal"] == {"id": g["id"], "title": g["title"], "status": "running"}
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
def test_goal_comment_sub_goal_and_delete(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"])
        sub = new_goal(me, sid, emp["id"], parent_id=g["id"], token_budget=None)
        assert sub["usage"]["budget"]["goal_id"] == g["id"], "子目标没吃上级的额度"
        must(team("POST", f"/goals/{g['id']}/comments", me, {"content": "acc-comment"}), "留言")
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        assert [u["content"] for u in detail["updates"] if u["kind"] == "comment"] == ["acc-comment"]
        assert "comment" in detail["pending_reasons"] or detail["iteration_count"] >= 1
        assert [s["id"] for s in detail["sub_goals"]] == [sub["id"]]
        # 旧接口都没了
        for path in (f"/goals/{g['id']}/confirm-plan", f"/goals/{g['id']}/unstall", f"/goals/{g['id']}/key-results"):
            assert team("POST", path, me, {}).status in (404, 405), path
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-t", "goal_id": g["id"]}), "建任务")
        must(team("DELETE", f"/goals/{g['id']}", me), "删目标")
        assert team("GET", f"/goals/{g['id']}", me).status == 404
        assert must(team("GET", f"/goals/{sub['id']}", me), "读子目标")["parent_id"] is None
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["goal"] is None
