"""第 32 项控制面：目标接口、数字员工目标工具、任务挂目标。"""

from __future__ import annotations

import uuid
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from team_harness import TeamHarness


class FakeReviews:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, str, str]] = []

    def wake(self, session, goal, reason, *, actor_type, actor_id, note=""):  # noqa: ANN001
        self.calls.append((goal.id, reason, actor_type, note))


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.reviews = FakeReviews()
        h.ctx.services["goal_reviews"] = self.reviews
        self.events: list[tuple[str, dict]] = []
        for name in ("goal.created", "goal.updated", "goal.commented", "goal.reported", "goal.kr_changed"):
            h.ctx.bus.on(name, lambda session, _n=name, **kw: self.events.append((_n, kw)))
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = self.post("/spaces", {"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        for user, role in ((self.bob, "member"), (self.carol, "admin")):
            self.post(f"/spaces/{self.space}/members", {"user_id": user["id"], "role": role})
        self.emp = self.employee("Eve")
        self.emp2 = self.employee("Finn")

    def req(self, method: str, path: str, body: Any = None, user: dict | None = None) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", json=body,
                                     headers=(user or self.alice)["headers"])

    def post(self, path: str, body: Any = None, user: dict | None = None) -> Any:
        r = self.req("POST", path, body, user)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, name: str, *, access: str = "space", owner: dict | None = None) -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        self.h.store.assign_user(ai["id"], self.h.default_node["id"])
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, engine="claude", access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def goal(self, user: dict | None = None, **body: Any) -> dict:
        payload = {"title": "Ship A", "owner_type": "employee", "owner_id": self.emp,
                   "key_results": [{"name": "coverage", "comparator": "gte", "target_value": 95, "unit": "%"},
                                   {"name": "bugs", "comparator": "lte", "target_value": 0, "current_value": 4}],
                   **body}
        return self.post(f"/spaces/{self.space}/goals", payload, user)

    def token(self, *, employee: str | None = None, goal_id: str | None = None, kind: str = "issue",
              issue_id: str | None = None) -> tuple[str, str]:
        run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=employee or self.emp, kind=kind,
                             issue_id=issue_id, goal_id=goal_id, status="running", trigger_source="assign",
                             coalesced_comment_ids_json=[], delivered_comment_ids_json=[], context_json={},
                             issue_snapshot_json={}, engine="claude", originator_user_id=self.alice["id"],
                             created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=employee or self.emp,
                                  space_id=self.space, expires_at=iso_after(3600), created_at=iso()))
        return token, run_id

    def call(self, token: str, name: str, args: dict | None = None) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args or {}},
                                  headers=self.h.default_node["headers"])

    def tool(self, token: str, name: str, args: dict | None = None) -> Any:
        r = self.call(token, name, args)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def set_goal(self, goal_id: str, **values: Any) -> None:
        with self.h.ctx.session() as s:
            row = s.get(tm.TeamGoal, goal_id)
            for k, v in values.items():
                setattr(row, k, v)


def test_create_goal_detail_fields_and_outsiders_get_404() -> None:
    e = Env()
    g = e.goal(description="the A module", due_date="2026-12-31")
    assert g["status"] == "planning" and g["proposer_id"] == e.alice["id"] and g["proposer_name"] == "Alice"
    assert (g["owner_type"], g["owner_id"], g["owner_name"]) == ("employee", e.emp, "Eve")
    assert g["review_interval_seconds"] == 86400 and g["stall_threshold"] == 3 and g["require_plan_confirm"] is True
    assert [(k["name"], k["start_value"], k["met"]) for k in g["key_results"]] == [("coverage", 0, False),
                                                                                  ("bugs", 4, False)]
    assert g["progress"] == {"met": 0, "total": 2}
    for key in ("issues", "sub_goals", "updates", "usage", "stalled", "next_review_at", "plan"):
        assert key in g, key
    assert g["key_results"][0]["history"] == [] and g["usage"]["run_count"] == 0
    assert e.reviews.calls == [(g["id"], "created", "member", "")]
    assert [n for n, _ in e.events] == ["goal.created"]
    outsider = e.h.add_user("mallory")
    assert e.req("GET", f"/goals/{g['id']}", user=outsider).status_code == 404
    assert e.req("GET", f"/spaces/{e.space}/goals", user=outsider).status_code == 404
    assert e.req("POST", f"/goals/{g['id']}/comments", {"content": "x"}, user=outsider).status_code == 404
    assert e.req("GET", "/goals/tgoal_missing").status_code == 404
    listed = e.req("GET", f"/spaces/{e.space}/goals?status=planning", user=e.bob).json()["result"]
    assert [x["id"] for x in listed] == [g["id"]]
    assert e.req("GET", f"/spaces/{e.space}/goals?status=active").json()["result"] == []


def test_create_validation_and_access() -> None:
    e = Env()
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": e.emp,
                                                   "key_results": [], "require_plan_confirm": False})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_done_condition_required")
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "member", "owner_id": e.bob["id"],
                                                   "key_results": [{"name": "k", "target_value": 1}]})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_owner_invalid")
    private = e.employee("Priv", access="private")  # alice 私有
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": private,
                                                   "key_results": [{"name": "k", "target_value": 1}]}, e.bob)
    assert (r.status_code, r.json()["code"]) == (403, "team_invoke_forbidden")
    g = e.goal(require_plan_confirm=False, review_interval_seconds=None)
    assert g["status"] == "active" and g["review_interval_seconds"] is None
    assert e.reviews.calls[-1][1] == "created"
    # 改负责人同样按提出人校验 Access；不认识的字段拒
    goal_b = e.goal(e.bob)
    r = e.req("PATCH", f"/goals/{goal_b['id']}", {"owner_type": "employee", "owner_id": private}, e.bob)
    assert r.status_code == 403
    assert e.req("PATCH", f"/goals/{goal_b['id']}", {"status": "achieved"}, e.bob).status_code == 400


def test_status_flow_and_permissions() -> None:
    e = Env()
    g = e.goal()
    gid = g["id"]
    # 只有提出人能确认计划（admin 也不行）
    for user in (e.bob, e.carol):
        r = e.req("POST", f"/goals/{gid}/confirm-plan", user=user)
        assert (r.status_code, r.json()["code"]) == (403, "team_goal_forbidden")
    assert e.post(f"/goals/{gid}/confirm-plan")["status"] == "active"
    assert e.reviews.calls[-1][:2] == (gid, "plan_confirmed")
    assert e.req("POST", f"/goals/{gid}/confirm-plan").status_code == 409
    # 普通成员不能改、不能标达成；admin 可以改
    assert e.req("PATCH", f"/goals/{gid}", {"title": "hack"}, e.bob).status_code == 403
    assert e.req("POST", f"/goals/{gid}/achieve", user=e.bob).status_code == 403
    patched = e.req("PATCH", f"/goals/{gid}", {"stall_threshold": 5, "due_date": "2027-01-01"}, e.carol)
    assert patched.status_code == 200 and patched.json()["result"]["stall_threshold"] == 5
    assert e.req("POST", f"/goals/{gid}/reopen").status_code == 409  # 只有 in_review 能重开
    token, _ = e.token()
    assert e.tool(token, "goal_submit", {"goal_id": gid, "content": "all met"})["status"] == "in_review"
    reopened = e.post(f"/goals/{gid}/reopen", {"content": "coverage report is stale"})
    assert reopened["status"] == "active"
    assert e.reviews.calls[-1] == (gid, "reopened", "member", "coverage report is stale")
    e.tool(token, "goal_submit", {"goal_id": gid})
    assert e.post(f"/goals/{gid}/achieve", user=e.carol)["status"] == "achieved"
    assert e.req("POST", f"/goals/{gid}/cancel").status_code == 409
    detail = e.post(f"/goals/{gid}/comments", {"content": "thanks"})  # 关了也能留言，但不唤醒
    assert detail["kind"] == "comment" and e.reviews.calls[-1][1] != "comment"
    timeline = e.req("GET", f"/goals/{gid}").json()["result"]["updates"]
    assert [(u["kind"], u["event"]) for u in timeline] == [
        ("system", "plan_confirmed"), ("system", "contract_updated"), ("system", "submitted"), ("system", "reopened"),
        ("comment", ""), ("system", "submitted"), ("system", "achieved"), ("comment", "")]
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamGoal, gid)
        assert row.achieved_by == e.carol["id"] and row.plan_confirmed_by == e.alice["id"]
    updated = [kw["changes"] for n, kw in e.events if n == "goal.updated"]
    assert {"status", "plan_confirmed_at", "plan_confirmed_by"} <= updated[0]
    other = e.goal()
    assert e.post(f"/goals/{other['id']}/cancel")["status"] == "cancelled"


def test_key_results_crud_and_human_value_change() -> None:
    e = Env()
    g = e.goal()
    kr = g["key_results"][0]["id"]
    added = e.post(f"/goals/{g['id']}/key-results", {"name": "docs", "target_value": 1, "comparator": "eq"})
    assert [k["name"] for k in added["key_results"]] == ["coverage", "bugs", "docs"]
    assert e.req("PATCH", f"/key-results/{kr}", {"target_value": 90}, e.bob).status_code == 403
    r = e.req("PATCH", f"/key-results/{kr}", {"target_value": 90, "current_value": 91, "note": "manual"})
    assert r.status_code == 200 and r.json()["result"]["met"] is True
    detail = e.req("GET", f"/goals/{g['id']}").json()["result"]
    hist = detail["key_results"][0]["history"]
    assert [(h["prev_value"], h["value"], h["actor_type"], h["evidence"]) for h in hist] == [(0, 91, "member", [])]
    assert detail["progress"] == {"met": 1, "total": 3}
    assert [n for n, _ in e.events].count("goal.kr_changed") == 1
    assert e.req("PATCH", f"/key-results/{kr}", {"current_value": 92,
                                                 "evidence": [{"type": "ci", "url": "ftp://x"}]}).status_code == 400
    for k in detail["key_results"][1:]:
        e.req("DELETE", f"/key-results/{k['id']}")
    # 起草中的目标可以先一条完成条件都没有；开工的至少留一条
    assert e.req("DELETE", f"/key-results/{kr}").status_code == 200
    active = e.goal(require_plan_confirm=False, key_results=[{"name": "only", "target_value": 1}])
    r = e.req("DELETE", f"/key-results/{active['key_results'][0]['id']}")
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_done_condition_required")


def test_comment_and_unstall_clear_stall_and_wake() -> None:
    e = Env()
    g = e.goal(require_plan_confirm=False)
    gid = g["id"]
    e.post(f"/goals/{gid}/comments", {"content": "focus on coverage"}, e.bob)
    assert e.reviews.calls[-1] == (gid, "comment", "member", "focus on coverage")
    assert [u["event"] for u in e.req("GET", f"/goals/{gid}").json()["result"]["updates"]] == [""]
    e.set_goal(gid, unchanged_reviews=2)  # 没停滞时留言不清复盘计数
    e.post(f"/goals/{gid}/comments", {"content": "keep going"}, e.bob)
    assert e.req("GET", f"/goals/{gid}").json()["result"]["unchanged_reviews"] == 2
    e.set_goal(gid, stalled_at=iso(), unchanged_reviews=3)
    assert e.req("GET", f"/goals/{gid}").json()["result"]["stalled"] is True
    e.post(f"/goals/{gid}/comments", {"content": "try a different approach"}, e.bob)
    got = e.req("GET", f"/goals/{gid}").json()["result"]
    assert got["stalled"] is False and got["unchanged_reviews"] == 0
    assert [(u["kind"], u["event"]) for u in got["updates"]][-2:] == [("comment", ""), ("system", "unstalled")]
    assert any(n == "goal.commented" for n, _ in e.events)
    e.set_goal(gid, stalled_at=iso(), unchanged_reviews=3)
    assert e.req("POST", f"/goals/{gid}/unstall", user=e.bob).status_code == 403
    assert e.post(f"/goals/{gid}/unstall")["stalled"] is False
    assert e.reviews.calls[-1][:2] == (gid, "unstalled")
    r = e.req("POST", f"/goals/{gid}/unstall")
    assert (r.status_code, r.json()["code"]) == (409, "team_goal_not_stalled")


def test_delete_goal_detaches_children_and_issues() -> None:
    e = Env()
    g = e.goal(require_plan_confirm=False)
    child = e.goal(parent_id=g["id"])
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "T", "goal_id": g["id"]})
    assert e.req("DELETE", f"/goals/{g['id']}", user=e.bob).status_code == 403
    assert e.req("DELETE", f"/goals/{g['id']}").status_code == 200
    assert e.req("GET", f"/goals/{g['id']}").status_code == 404
    assert e.req("GET", f"/goals/{child['id']}").json()["result"]["parent_id"] is None
    assert e.req("GET", f"/issues/{issue['id']}").json()["result"]["goal"] is None
    with e.h.ctx.session() as s:
        assert s.query(tm.TeamGoalKeyResult).filter_by(goal_id=g["id"]).count() == 0
    types = [ev["type"] for ev in e.h.delivered]
    assert "goal:deleted" in types and "goal:created" in types and "goal_update:created" not in types[:1]


def test_tools_are_limited_and_need_evidence() -> None:
    e = Env()
    names = {t.name for t in e.h.ctx.tools.all() if t.category == "goal"}
    assert names == {"goal_list", "goal_get", "goal_plan_submit", "goal_report_create", "goal_key_result_update",
                     "goal_create", "goal_submit", "goal_question_ask", "goal_checks_run", "merge_request_create"}
    g = e.goal(require_plan_confirm=False)
    kr = g["key_results"][0]["id"]
    token, run_id = e.token()
    r = e.call(token, "goal_key_result_update", {"key_result_id": kr, "value": 50})
    assert (r.status_code, r.json()["code"]) == (400, "INVALID_ARGS")
    other = e.post("/spaces", {"name": "Other", "slug": "other", "issue_prefix": "OTH"})["id"]
    foreign_issue = e.post(f"/spaces/{other}/issues", {"title": "F"})
    foreign_comment = e.post(f"/issues/{foreign_issue['id']}/comments", {"content": "c"})["id"]
    for evidence in ([], [{"type": "comment", "id": foreign_comment}], [{"type": "ci", "url": "ftp://ci/1"}],
                     [{"type": "attachment", "id": "tblob_missing"}]):
        r = e.call(token, "goal_key_result_update", {"key_result_id": kr, "value": 50, "evidence": evidence})
        assert (r.status_code, r.json()["code"]) == (400, "evidence_required"), evidence
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "T"})
    comment = e.post(f"/issues/{issue['id']}/comments", {"content": "coverage 50%"})["id"]
    res = e.tool(token, "goal_key_result_update", {"key_result_id": kr, "value": 50, "note": "half", "evidence": [
        {"type": "ci", "url": "https://ci.example/run/1"}, {"type": "comment", "id": comment}]})
    assert res["change"]["run_id"] == run_id and res["change"]["actor_type"] == "employee"
    assert res["key_result"]["current_value"] == 50
    # 别人负责的目标：不能写；当前运行的目标：可以读、汇报、更新关键结果，但不能提交
    not_mine = e.goal(owner_id=e.emp2, require_plan_confirm=False)
    assert e.call(token, "goal_get", {"goal_id": not_mine["id"]}).status_code == 403
    assert e.call(token, "goal_report_create", {"goal_id": not_mine["id"], "achievements": "a", "next_steps": "n",
                                               "risks": "r", "decisions": []}).status_code == 403
    worker, _ = e.token(goal_id=not_mine["id"])
    assert e.tool(worker, "goal_get")["id"] == not_mine["id"]
    e.tool(worker, "goal_report_create", {"achievements": "a", "next_steps": "n", "risks": "none", "decisions": []})
    assert e.call(worker, "goal_submit", {"goal_id": not_mine["id"]}).status_code == 403
    assert {x["id"] for x in e.tool(worker, "goal_list")["goals"]} == {g["id"], not_mine["id"]}
    assert [x["id"] for x in e.tool(token, "goal_list")["goals"]] == [g["id"]]


def test_plan_submit_and_report_compute_kr_changes() -> None:
    e = Env()
    g = e.goal()
    token, run_id = e.token(kind="goal", goal_id=g["id"])
    planned = e.tool(token, "goal_plan_submit", {"plan": "1. write tests", "key_results": [
        {"name": "tests", "target_value": 100, "current_value": 10}]})
    assert planned["plan"] == "1. write tests" and planned["plan_submitted_at"]
    assert [k["name"] for k in planned["key_results"]] == ["tests"] and planned["status"] == "planning"
    e.post(f"/goals/{g['id']}/confirm-plan")
    assert e.call(token, "goal_plan_submit", {"plan": "again"}).status_code == 409
    kr = planned["key_results"][0]["id"]
    for value in (20, 30):
        e.tool(token, "goal_key_result_update", {"key_result_id": kr, "value": value,
                                                 "evidence": [{"type": "ci", "url": f"https://ci/{value}"}]})
    report = e.tool(token, "goal_report_create", {"summary": "good", "achievements": "tests", "next_steps": "more",
                                                  "risks": "none", "decisions": ["ship beta?", " "]})
    assert report["kind"] == "report" and report["decisions"] == ["ship beta?"] and report["run_id"] == run_id
    assert report["kr_changes"] == [{"key_result_id": kr, "name": "tests", "prev_value": 10, "value": 30,
                                     "evidence": [{"type": "ci", "url": "https://ci/20"},
                                                  {"type": "ci", "url": "https://ci/30"}]}]
    reported = [kw for n, kw in e.events if n == "goal.reported"]
    assert reported[-1]["run_id"] == run_id and reported[-1]["update"].id == report["id"]
    again = e.tool(token, "goal_report_create", {"achievements": "-", "next_steps": "-", "risks": "-",
                                                 "decisions": []})
    assert again["kr_changes"] == []
    # 数字员工不能确认、标达成、改阈值：没有这样的工具，HTTP 也进不来
    assert e.call(token, "goal_achieve", {"goal_id": g["id"]}).status_code == 404


def test_sub_goal_inherits_proposer_and_checks_access() -> None:
    e = Env()
    g = e.goal(require_plan_confirm=False, stall_threshold=4)
    token, _ = e.token()
    sub = e.tool(token, "goal_create", {"parent_id": g["id"], "title": "Sub", "owner": "Finn",
                                        "key_results": [{"name": "k", "target_value": 1}]})
    assert (sub["parent_id"], sub["proposer_id"], sub["status"], sub["owner_id"]) == (
        g["id"], e.alice["id"], "active", e.emp2)
    assert sub["stall_threshold"] == 4 and sub["require_plan_confirm"] is False
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamGoal, sub["id"])
        assert (row.created_by_type, row.created_by_id) == ("employee", e.emp)
    assert e.reviews.calls[-1][:2] == (sub["id"], "created")
    assert [x["id"] for x in e.req("GET", f"/goals/{g['id']}").json()["result"]["sub_goals"]] == [sub["id"]]
    # 子目标的负责人（Finn）不能再往上级目标下拆；提出人调不动的员工不能当负责人
    finn, _ = e.token(employee=e.emp2)
    assert e.call(finn, "goal_create", {"parent_id": g["id"], "title": "x", "owner": "Eve",
                                        "key_results": [{"name": "k", "target_value": 1}]}).status_code == 403
    e.employee("BobsPrivate", access="private", owner=e.bob)
    r = e.call(token, "goal_create", {"parent_id": g["id"], "title": "x", "owner": "BobsPrivate",
                                      "key_results": [{"name": "k", "target_value": 1}]})
    assert (r.status_code, r.json()["code"]) == (403, "team_invoke_forbidden")


def test_squad_owner_side_includes_leader_and_members() -> None:
    e = Env()
    squad = e.post(f"/spaces/{e.space}/squads", {"name": "Core", "leader_id": e.emp})
    e.post(f"/squads/{squad['id']}/members", {"member_type": "employee", "member_id": e.emp2, "role": "dev"})
    g = e.goal(owner_type="squad", owner_id=squad["id"])
    assert g["owner_name"] == "Core"
    member, _ = e.token(employee=e.emp2)
    assert e.tool(member, "goal_plan_submit", {"goal_id": g["id"], "plan": "p"})["plan"] == "p"
    outsider = e.employee("Gil")
    other, _ = e.token(employee=outsider)
    assert e.call(other, "goal_plan_submit", {"goal_id": g["id"], "plan": "p"}).status_code == 403


def test_issues_attach_to_goals() -> None:
    e = Env()
    g = e.goal(require_plan_confirm=False)
    # 显式挂上；子任务继承父任务的目标
    top = e.post(f"/spaces/{e.space}/issues", {"title": "top", "goal_id": g["id"]})
    assert top["goal"] == {"id": g["id"], "title": "Ship A", "status": "active"}
    child = e.post(f"/spaces/{e.space}/issues", {"title": "child", "parent_id": top["id"]})
    assert child["goal_id"] == g["id"]
    grandchild = e.post(f"/spaces/{e.space}/issues", {"title": "gc", "parent_id": child["id"], "goal_id": None})
    assert grandchild["goal"] is None
    # 数字员工在带目标的运行里建的任务自动挂上；人建的不挂
    token, _ = e.token(kind="goal", goal_id=g["id"])
    made = e.tool(token, "issue_create", {"title": "by employee"})
    assert made["goal_id"] == g["id"]
    assert e.post(f"/spaces/{e.space}/issues", {"title": "plain"})["goal"] is None
    # 详情任务树：挂着的任务及其各级子任务（gc 没挂目标也在树里）
    tree = e.req("GET", f"/goals/{g['id']}").json()["result"]["issues"]
    assert [i["title"] for i in tree] == ["top", "child", "gc", "by employee"]
    assert tree[3]["creator_type"] == "employee" and tree[3]["creator_name"] == "Eve"
    assert e.req("GET", f"/goals/{g['id']}").json()["result"]["issue_count"] == 3
    # 列表按目标筛
    listed = e.req("GET", f"/spaces/{e.space}/issues?goal_id={g['id']}").json()["result"]["issues"]
    assert sorted(i["title"] for i in listed) == ["by employee", "child", "top"]
    none = e.req("GET", f"/spaces/{e.space}/issues?goal_id=none").json()["result"]["issues"]
    assert sorted(i["title"] for i in none) == ["gc", "plain"]
    # 手动摘掉 → 记动态
    r = e.req("PATCH", f"/issues/{top['id']}", {"goal_id": None})
    assert r.status_code == 200 and r.json()["result"]["goal"] is None
    with e.h.ctx.session() as s:
        act = s.query(tm.TeamActivity).filter_by(issue_id=top["id"], action="goal_changed").one()
        assert act.details_json == {"from": g["id"], "to": None}
    assert e.req("PATCH", f"/issues/{top['id']}", {"goal_id": "tgoal_nope"}).status_code == 404
    # 已达成的目标不自动挂
    e.set_goal(g["id"], status="achieved")
    assert e.post(f"/spaces/{e.space}/issues", {"title": "late", "parent_id": child["id"]})["goal"] is None
    assert e.tool(token, "issue_create", {"title": "late2"})["goal_id"] is None


def test_stalled_goal_blocks_employee_issue_creation() -> None:
    e = Env()
    g = e.goal(require_plan_confirm=False)
    e.set_goal(g["id"], stalled_at=iso(), unchanged_reviews=3)
    token, _ = e.token(kind="goal", goal_id=g["id"])
    r = e.call(token, "issue_create", {"title": "more work"})
    assert (r.status_code, r.json()["code"]) == (409, "goal_stalled")
    with e.h.ctx.session() as s:
        assert s.query(tm.TeamIssue).count() == 0
    assert e.post(f"/spaces/{e.space}/issues", {"title": "human", "goal_id": g["id"]})["goal_id"] == g["id"]


def test_usage_sums_goal_subgoal_and_legacy_issue_runs() -> None:
    e = Env()
    g = e.goal(require_plan_confirm=False)
    sub = e.goal(parent_id=g["id"])
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "T", "goal_id": g["id"]})
    for goal_id, issue_id in ((g["id"], None), (sub["id"], None), (None, issue["id"])):
        _, run_id = e.token(goal_id=goal_id, issue_id=issue_id)
        with e.h.ctx.session() as s:
            run = s.get(tm.TeamRun, run_id)
            run.status, run.model, run.input_tokens, run.output_tokens = "completed", "claude-sonnet-4-5", 1000, 100
    _, stray = e.token()  # 不相关的运行
    usage = e.req("GET", f"/goals/{g['id']}").json()["result"]["usage"]
    assert usage["run_count"] == 3 and usage["input_tokens"] == 3000 and usage["cost_usd"] > 0
    assert e.req("GET", f"/goals/{sub['id']}").json()["result"]["usage"]["run_count"] == 1


def test_review_interval_and_stall_threshold_upper_bounds() -> None:
    e = Env()
    gid = e.goal()["id"]
    for body in ({"review_interval_seconds": 366 * 86400 + 1}, {"review_interval_seconds": 10**12},
                 {"stall_threshold": 10001}):
        r = e.req("PATCH", f"/goals/{gid}", body)
        assert r.status_code == 400, (body, r.text)
    ok = e.req("PATCH", f"/goals/{gid}", {"review_interval_seconds": 366 * 86400, "stall_threshold": 10000})
    assert ok.status_code == 200, ok.text
