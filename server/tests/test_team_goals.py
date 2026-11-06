"""目标（ADR-0032）控制面：接口、委托单、判据、账本、数字员工目标工具、任务挂目标。闭环本身见 test_team_goal_engine.py。"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from awb_cp.team.goals import enforce_after_run, metric_better, metric_met, protected_hits, read_metric
from team_harness import TeamHarness

MANUAL = [{"kind": "manual", "name": "signed off"}]


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.engine = h.ctx.services["goal_engine"]
        self.events: list[tuple[str, dict]] = []
        for name in ("goal.created", "goal.updated", "goal.commented"):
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

    def employee(self, name: str, *, access: str = "space", owner: dict | None = None, engine: str = "claude") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        self.h.store.assign_user(ai["id"], self.h.default_node["id"])
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, engine=engine, access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def project(self, *, git_url: str = "https://gitlab.example.com/acme/app.git", source: str = "git") -> str:
        pid = f"tprj_{uuid.uuid4().hex}"
        with self.h.ctx.session() as s:
            s.add(tm.TeamProject(id=pid, space_id=self.space, title="App", created_by=self.alice["id"],
                                 created_at=iso(), updated_at=iso()))
            s.add(tm.TeamProjectResource(id=f"tprs_{uuid.uuid4().hex}", project_id=pid, space_id=self.space,
                                         kind="awb", ref_json={"source": source, "git_url": git_url}
                                         if source == "git" else {"source": source},
                                         created_by=self.alice["id"], created_at=iso()))
        return pid

    def goal(self, user: dict | None = None, **body: Any) -> dict:
        payload = {"title": "Ship A", "owner_type": "employee", "owner_id": self.emp, "token_budget": 100000,
                   "checks": MANUAL, **body}
        return self.post(f"/spaces/{self.space}/goals", payload, user)

    def detail(self, goal_id: str) -> dict:
        return self.req("GET", f"/goals/{goal_id}").json()["result"]

    def token(self, *, employee: str | None = None, goal_id: str | None = None, kind: str = "issue",
              issue_id: str | None = None, context: dict | None = None) -> tuple[str, str]:
        run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=employee or self.emp, kind=kind,
                             issue_id=issue_id, goal_id=goal_id, status="running", trigger_source="assign",
                             coalesced_comment_ids_json=[], delivered_comment_ids_json=[], context_json=context or {},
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

    def get(self, goal_id: str) -> tm.TeamGoal:
        with self.h.ctx.session() as s:
            row = s.get(tm.TeamGoal, goal_id)
            s.expunge(row)
            return row

    def inbox(self, user: dict) -> list[tuple[str, str]]:
        with self.h.ctx.session() as s:
            return [(r.type, r.severity) for r in s.query(tm.TeamInboxItem).filter_by(recipient_id=user["id"])
                    .order_by(tm.TeamInboxItem.created_at).all()]


# ---------------------------------------------------------------------------
# 新建、视图、权限
# ---------------------------------------------------------------------------


def test_goal_with_checks_starts_running_and_without_starts_drafting() -> None:
    e = Env()
    g = e.goal(description="the A module", due_date="2026-12-31")
    assert g["status"] == "running" and g["verifier_confirmed_at"] and g["proposer_name"] == "Alice"
    assert (g["owner_type"], g["owner_id"], g["owner_name"]) == ("employee", e.emp, "Eve")
    assert g["merge_policy"] == "gate" and g["auto_achieve"] is False and g["stall_threshold"] == 3
    assert g["verifier"] == {"passed": 0, "total": 0, "manual_passed": 0, "manual_total": 1}
    for key in ("checks", "iterations", "ledger", "wait", "usage", "issues", "sub_goals", "updates", "merge_requests"):
        assert key in g, key
    assert g["ledger"] == {"milestones": [], "attempts": [], "facts": [], "decisions": [], "consults": []}
    assert g["wait"]["kind"] == "starting" and g["pending_reasons"] == ["created"]
    assert g["usage"]["budget"] == {"goal_id": g["id"], "limit": 100000, "used": 0}
    draft = e.goal(checks=[])
    assert draft["status"] == "drafting" and draft["verifier_confirmed_at"] is None
    assert draft["wait"]["kind"] == "confirm" and draft["pending_reasons"] == ["created"]
    outsider = e.h.add_user("mallory")
    assert e.req("GET", f"/goals/{g['id']}", user=outsider).status_code == 404
    assert e.req("GET", f"/spaces/{e.space}/goals", user=outsider).status_code == 404
    listed = e.req("GET", f"/spaces/{e.space}/goals?status=drafting", user=e.bob).json()["result"]
    assert [x["id"] for x in listed] == [draft["id"]]


def test_create_validation() -> None:
    e = Env()
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": e.emp})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_budget_required")
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": e.emp,
                                                   "token_budget": 0})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_budget_required")
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "member", "owner_id": e.bob["id"],
                                                   "token_budget": 10})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_owner_invalid")
    private = e.employee("Priv", access="private")  # alice 私有
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": private,
                                                   "token_budget": 10}, e.bob)
    assert (r.status_code, r.json()["code"]) == (403, "team_invoke_forbidden")
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": e.emp,
                                                   "token_budget": 10, "merge_policy": "yolo"})
    assert r.status_code == 400
    pid = e.project()
    for bad in ({"pattern": "no group", "target": 1}, {"pattern": "(", "target": 1},
                {"pattern": r"cov (\d+)", "target": "x"}):
        r = e.req("POST", f"/spaces/{e.space}/goals", {
            "title": "x", "owner_type": "employee", "owner_id": e.emp, "token_budget": 10,
            "checks": [{"kind": "command", "name": "c", "command": "true", "project_id": pid, "metric": bad}]})
        assert (r.status_code, r.json()["code"]) == (400, "team_goal_check_invalid"), bad
    g = e.goal(e.bob)
    assert e.req("PATCH", f"/goals/{g['id']}", {"owner_type": "employee", "owner_id": private}, e.bob).status_code == 403
    assert e.req("PATCH", f"/goals/{g['id']}", {"status": "achieved"}, e.bob).status_code == 400
    assert e.req("PATCH", f"/goals/{g['id']}", {"token_budget": None}, e.bob).json()["code"] == \
        "team_goal_budget_required"


def test_confirm_verifier_flow_and_permissions() -> None:
    e = Env()
    g = e.goal(checks=[])
    gid = g["id"]
    r = e.req("POST", f"/goals/{gid}/confirm-verifier")
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_verifier_required")
    e.post(f"/goals/{gid}/checks", {"kind": "manual", "name": "demo works"})
    assert e.req("POST", f"/goals/{gid}/confirm-verifier", user=e.carol).status_code == 403  # 只有提出人
    out = e.post(f"/goals/{gid}/confirm-verifier")
    assert out["status"] == "running" and out["verifier_confirmed_at"]
    assert e.req("POST", f"/goals/{gid}/confirm-verifier").status_code == 409
    assert e.get(gid).pending_reasons_json == ["created", "verifier_confirmed"]
    assert e.req("POST", f"/goals/{gid}/reopen").status_code == 409  # 只有待验收能退回
    assert e.req("POST", f"/goals/{gid}/achieve", user=e.bob).status_code == 403
    e.set_goal(gid, status="verified")
    back = e.post(f"/goals/{gid}/reopen", {"content": "not yet: the demo crashes"})
    assert back["status"] == "running" and "reopened" in e.get(gid).pending_reasons_json
    e.set_goal(gid, status="verified")
    assert e.post(f"/goals/{gid}/achieve", user=e.carol)["status"] == "achieved"
    assert e.req("POST", f"/goals/{gid}/cancel").status_code == 409
    events = [u["event"] or u["kind"] for u in e.detail(gid)["updates"]]
    assert events == ["contract_updated", "verifier_confirmed", "reopened", "comment", "achieved"]


def test_contract_versions_and_events() -> None:
    e = Env()
    g = e.goal()
    e.req("PATCH", f"/goals/{g['id']}", {"constraints": "no new deps", "token_budget": 5000,
                                         "protected_paths": ["./tests/"], "merge_policy": "approve"})
    versions = e.req("GET", f"/goals/{g['id']}/contract-versions").json()["result"]
    assert [v["version"] for v in versions] == [2, 1]
    assert versions[0]["changed"] == ["constraints", "merge_policy", "protected_paths", "token_budget"]
    assert versions[0]["snapshot"]["protected_paths"] == ["tests/"]
    assert versions[0]["snapshot"]["checks"][0]["name"] == "signed off"
    assert "contract_changed" in e.get(g["id"]).pending_reasons_json
    e.req("PATCH", f"/goals/{g['id']}", {"stall_threshold": 5})  # 不是委托单字段
    assert len(e.req("GET", f"/goals/{g['id']}/contract-versions").json()["result"]) == 2
    assert e.req("PATCH", f"/goals/{g['id']}", {"protected_paths": "tests/"}).status_code == 400


def test_human_events_reset_the_ladder() -> None:
    e = Env()
    g = e.goal()
    e.set_goal(g["id"], ladder_level=2, no_progress=1, idle_level=4, next_iteration_at=iso_after(3600),
               pending_reasons_json=[])
    e.post(f"/goals/{g['id']}/comments", {"content": "try the cache"}, e.bob)
    row = e.get(g["id"])
    assert (row.ladder_level, row.no_progress, row.idle_level, row.next_iteration_at) == (0, 0, 0, None)
    assert row.pending_reasons_json == ["comment"]
    e.set_goal(g["id"], ladder_level=2, pending_reasons_json=[])
    with e.h.ctx.session() as s:
        e.engine.mark_event(s, s.get(tm.TeamGoal, g["id"]), "issue_done")  # 不是人发起的：不清阶梯
    assert e.get(g["id"]).ladder_level == 2


# ---------------------------------------------------------------------------
# 暂停与继续
# ---------------------------------------------------------------------------


def finished_run(e: Env, goal_id: str, *, tokens: int = 0, files: list | None = None) -> str:
    run_id = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=run_id, space_id=e.space, employee_id=e.emp, kind="issue", goal_id=goal_id,
                         status="completed", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         originator_user_id=e.alice["id"], input_tokens=tokens, changed_files_json=files,
                         created_at=iso(), completed_at=iso()))
    with e.h.ctx.session() as s:
        enforce_after_run(s, e.h.ctx, s.get(tm.TeamRun, run_id))
    return run_id


def test_budget_pause_and_resume() -> None:
    e = Env()
    g = e.goal(token_budget=100)
    finished_run(e, g["id"], tokens=60)
    assert e.detail(g["id"])["paused"] is False
    finished_run(e, g["id"], tokens=50)
    d = e.detail(g["id"])
    assert (d["paused"], d["pause_reason"], d["pause_detail"]) == (True, "budget", {"used": 110, "budget": 100})
    assert d["wait"] == {"kind": "paused", "reason": "budget"}
    assert ("goal_paused", "action_required") in e.inbox(e.alice)
    r = e.req("POST", f"/goals/{g['id']}/resume")
    assert (r.status_code, r.json()["code"]) == (409, "team_goal_budget_exceeded")
    e.req("PATCH", f"/goals/{g['id']}", {"token_budget": 1000})
    assert e.post(f"/goals/{g['id']}/resume", {"content": "more"})["paused"] is False
    assert "resumed" in e.get(g["id"]).pending_reasons_json


def test_sub_goal_shares_the_parent_budget() -> None:
    e = Env()
    parent = e.goal(token_budget=100)
    child = e.goal(parent_id=parent["id"], token_budget=None)
    assert child["usage"]["budget"]["goal_id"] == parent["id"]
    finished_run(e, child["id"], tokens=120)
    assert e.detail(parent["id"])["pause_reason"] == "budget"
    token, _ = e.token(goal_id=child["id"])
    r = e.call(token, "issue_create", {"title": "more work"})
    assert r.json()["code"] == "goal_paused"


def test_deadline_pause() -> None:
    e = Env()
    g = e.goal(due_date=(date.today() - timedelta(days=2)).isoformat())
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    assert e.detail(g["id"])["pause_reason"] == "deadline"
    assert e.req("POST", f"/goals/{g['id']}/resume").json()["code"] == "team_goal_overdue"
    e.req("PATCH", f"/goals/{g['id']}", {"due_date": (date.today() + timedelta(days=7)).isoformat()})
    assert e.post(f"/goals/{g['id']}/resume")["paused"] is False


def test_protected_files_include_what_checks_read() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(protected_paths=["infra/"], checks=[{"kind": "command", "name": "tests", "command": "pytest",
                                                    "project_id": pid, "protects": ["tests/**", "./pytest.ini"]}])
    assert protected_hits(["tests/**"], ["tests/unit/test_a.py", "src/a.py"]) == ["tests/unit/test_a.py"]
    finished_run(e, g["id"], files=["src/a.py"])
    assert e.detail(g["id"])["paused"] is False
    finished_run(e, g["id"], files=["src/a.py", "pytest.ini"])
    d = e.detail(g["id"])
    assert d["pause_reason"] == "protected_paths" and d["pause_detail"]["files"] == ["pytest.ini"]
    e.post(f"/goals/{g['id']}/resume")
    child = e.goal(parent_id=g["id"], token_budget=None)
    finished_run(e, child["id"], files=["infra/main.tf"])  # 上级的不许改的文件管到子目标
    assert e.detail(child["id"])["pause_reason"] == "protected_paths"


# ---------------------------------------------------------------------------
# 指标
# ---------------------------------------------------------------------------


def test_metric_helpers() -> None:
    gte = {"pattern": r"coverage: ([\d.]+)%", "comparator": "gte", "target": 95}
    assert read_metric("coverage: 80.5%\ncoverage: 91%", gte) == 91.0
    assert read_metric("nothing", gte) is None
    assert metric_met(95, gte) and not metric_met(94.9, gte) and not metric_met(None, gte)
    assert metric_better(91, 80, gte) and not metric_better(80, 91, gte) and metric_better(1, None, gte)
    assert not metric_better(99, 96, gte)  # 已经达标：不算更好
    lte = {"pattern": r"(\d+) bugs", "comparator": "lte", "target": 0}
    assert metric_better(2, 4, lte) and not metric_better(4, 2, lte)
    eq = {"pattern": r"(\d+)", "comparator": "eq", "target": 10}
    assert metric_better(11, 13, eq) and not metric_better(14, 13, eq) and metric_met(10, eq)


# ---------------------------------------------------------------------------
# 员工工具
# ---------------------------------------------------------------------------


def test_owner_proposes_the_verifier_and_the_proposer_confirms() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[], token_budget=5000)
    token, _ = e.token(goal_id=g["id"], kind="goal")
    other, _ = e.token(employee=e.emp2, goal_id=g["id"], kind="goal")
    args = {"checks": [{"kind": "command", "name": "coverage", "command": "make cov", "project_id": pid,
                        "metric": {"pattern": r"TOTAL.* (\d+)%", "target": 95, "unit": "%"},
                        "protects": ["tests/"]}],
            "milestones": [{"title": "measure"}, {"title": "fill gaps"}], "scope": "auth only",
            "protected_paths": ["migrations/"], "token_budget": 1}
    assert e.call(other, "goal_verifier_propose", {k: v for k, v in args.items() if k != "token_budget"}
                  ).status_code == 403
    assert e.call(token, "goal_verifier_propose", args).status_code == 400  # 额度不归员工起草
    del args["token_budget"]
    assert e.call(token, "goal_verifier_propose", {**args, "checks": []}).json()["code"] == \
        "team_goal_verifier_required"
    out = e.tool(token, "goal_verifier_propose", args)
    assert out["status"] == "drafting" and out["contract_version"] == 2 and out["scope"] == "auth only"
    d = e.detail(g["id"])
    assert [c["name"] for c in d["checks"]] == ["coverage"] and d["checks"][0]["metric"]["comparator"] == "gte"
    assert d["checks"][0]["protects"] == ["tests/"] and d["token_budget"] == 5000
    assert [m["title"] for m in d["ledger"]["milestones"]] == ["measure", "fill gaps"]
    assert ("goal_verifier_proposed", "action_required") in e.inbox(e.alice)
    e.post(f"/goals/{g['id']}/confirm-verifier")
    assert e.call(token, "goal_verifier_propose", args).status_code == 409


def test_ledger_update_and_decisions() -> None:
    e = Env()
    g = e.goal()
    token, _ = e.token(goal_id=g["id"], kind="goal")
    out = e.tool(token, "goal_ledger_update", {
        "milestones": [{"title": "A"}, {"title": "B", "status": "doing"}],
        "attempts": [{"title": "cache the login", "result": "failed", "detail": "stale tokens"}],
        "facts": ["CI runs on node 3"],
        "decisions": [{"title": "drop IE11?", "options": ["drop", "keep"], "default": "drop"}]})
    by_kind = {e_["kind"]: e_ for e_ in out["entries"]}
    assert set(by_kind) == {"milestone", "attempt", "fact", "decision"}
    a = next(x for x in out["entries"] if x["title"] == "A")
    e.tool(token, "goal_ledger_update", {"milestones": [{"id": a["id"], "status": "done"},
                                                         {"title": "A.1", "parent_id": a["id"]}],
                                         "remove_fact_ids": [by_kind["fact"]["id"]]})
    ledger = e.detail(g["id"])["ledger"]
    assert [(m["title"], m["status"], m["parent_id"]) for m in ledger["milestones"]] == [
        ("A", "done", None), ("B", "doing", None), ("A.1", "todo", a["id"])]
    assert ledger["facts"] == [] and ledger["attempts"][0]["status"] == "failed"
    assert ("goal_decision", "info") in e.inbox(e.alice)  # 不阻塞：只是通知
    for bad in ({"attempts": [{"title": "x", "result": "meh"}]}, {"decisions": [{"title": "x"}]},
                {"milestones": [{"id": "tgl_missing", "status": "done"}]}, {"milestones": [{"status": "todo"}]}):
        assert e.call(token, "goal_ledger_update", bad).status_code in (400, 404), bad
    decision = ledger["decisions"][0]
    e.set_goal(g["id"], pending_reasons_json=[], ladder_level=1)
    answered = e.post(f"/goal-ledger/{decision['id']}/answer", {"answer": "keep"}, e.bob)
    assert (answered["status"], answered["answer"], answered["answered_by_name"]) == ("resolved", "keep", "Bob")
    row = e.get(g["id"])
    assert row.pending_reasons_json == ["decision_answered"] and row.ladder_level == 0
    assert e.req("POST", f"/goal-ledger/{a['id']}/answer", {"answer": "x"}).status_code == 400


def test_question_and_escalate_pause_until_a_human_answers() -> None:
    e = Env()
    g = e.goal()
    token, _ = e.token(goal_id=g["id"], kind="goal")
    out = e.tool(token, "goal_question_ask", {"question": "delete the prod table?"})
    assert out["paused"] is True and e.detail(g["id"])["pause_reason"] == "question"
    e.post(f"/goals/{g['id']}/comments", {"content": "no"})
    assert e.detail(g["id"])["paused"] is False
    out = e.tool(token, "goal_escalate", {"summary": "stuck on flaky CI", "tried": "retries, pinning",
                                          "options": ["drop the test", "fix CI first"], "recommendation": "fix CI"})
    d = e.detail(g["id"])
    assert d["pause_reason"] == "escalated" and d["pause_detail"]["options"] == ["drop the test", "fix CI first"]
    assert d["ledger"]["decisions"][0]["default"] == "fix CI"
    assert [u["event"] for u in d["updates"]][-1] == "escalated"
    e.post(f"/goals/{g['id']}/comments", {"content": "fix CI first"})
    assert e.detail(g["id"])["paused"] is False


def test_submit_only_without_command_checks() -> None:
    e = Env()
    pid = e.project()
    g = e.goal()
    token, _ = e.token(goal_id=g["id"], kind="goal")
    assert e.tool(token, "goal_submit", {"content": "done"})["status"] == "verified"
    with_cmd = e.goal(checks=[{"kind": "command", "name": "t", "command": "true", "project_id": pid}])
    token2, _ = e.token(goal_id=with_cmd["id"], kind="goal")
    assert e.call(token2, "goal_submit", {}).json()["code"] == "team_goal_verified_by_checks"


def test_sub_goals_are_accepted_by_the_parent_owner() -> None:
    e = Env()
    parent = e.goal(token_budget=1000)
    token, _ = e.token(goal_id=parent["id"], kind="goal")
    assert e.call(token, "goal_create", {"parent_id": parent["id"], "title": "docs", "owner": "Finn",
                                         "checks": []}).json()["code"] == "team_goal_verifier_required"
    assert e.call(token, "goal_create", {"parent_id": parent["id"], "title": "docs", "owner": "Finn",
                                         "checks": MANUAL, "token_budget": 5000}).json()["code"] == \
        "team_goal_budget_exceeded"
    sub = e.tool(token, "goal_create", {"parent_id": parent["id"], "title": "docs", "owner": "Finn",
                                        "checks": MANUAL, "token_budget": 300})
    assert (sub["status"], sub["proposer_id"], sub["owner_id"], sub["merge_policy"]) == \
        ("running", e.alice["id"], e.emp2, "gate")
    assert sub["verifier_confirmed_at"] is None  # 员工定的判据，没人确认过
    e.set_goal(parent["id"], pending_reasons_json=[])
    e.set_goal(sub["id"], status="verified")
    with e.h.ctx.session() as s:  # 子目标进待验收 → 上级负责人有事件，不推人
        sg = s.get(tm.TeamGoal, sub["id"])
        e.engine.on_goal_updated(s, sg, {}, {"status"})
    assert e.get(parent["id"]).pending_reasons_json == ["sub_goal"]
    assert ("goal_verified", "action_required") not in e.inbox(e.alice)
    stranger, _ = e.token(employee=e.emp2, goal_id=sub["id"], kind="goal")
    assert e.call(stranger, "goal_accept_sub", {"goal_id": sub["id"], "accept": True}).status_code == 403
    assert e.call(token, "goal_accept_sub", {"goal_id": sub["id"], "accept": False}).status_code == 400
    back = e.tool(token, "goal_accept_sub", {"goal_id": sub["id"], "accept": False, "content": "add examples"})
    assert back["status"] == "running" and "reopened" in e.get(sub["id"]).pending_reasons_json
    e.set_goal(sub["id"], status="verified")
    assert e.tool(token, "goal_accept_sub", {"goal_id": sub["id"], "accept": True})["status"] == "achieved"


def test_tools_scope_to_owner_side() -> None:
    e = Env()
    g = e.goal()
    other = e.goal(owner_id=e.emp2)
    token, _ = e.token(goal_id=g["id"], kind="goal")
    listed = e.tool(token, "goal_list", {})["goals"]
    assert [x["id"] for x in listed] == [g["id"]]
    assert e.call(token, "goal_get", {"goal_id": other["id"]}).status_code == 403
    assert e.tool(token, "goal_get", {})["id"] == g["id"]
    # 在目标运行里建的任务自动挂上目标；子任务跟父任务
    issue = e.tool(token, "issue_create", {"title": "write tests"})
    assert issue["goal_id"] == g["id"]
    child = e.tool(token, "issue_create", {"title": "sub", "parent": issue["id"]})
    assert child["goal_id"] == g["id"]
    assert [i["title"] for i in e.detail(g["id"])["issues"]] == ["write tests", "sub"]


def test_delete_goal_cleans_everything() -> None:
    e = Env()
    g = e.goal()
    child = e.goal(parent_id=g["id"], token_budget=None)
    token, _ = e.token(goal_id=g["id"], kind="goal")
    issue = e.tool(token, "issue_create", {"title": "x"})
    e.tool(token, "goal_ledger_update", {"facts": ["f"]})
    assert e.req("DELETE", f"/goals/{g['id']}").status_code == 200
    assert e.req("GET", f"/goals/{g['id']}").status_code == 404
    assert e.detail(child["id"])["parent_id"] is None
    assert e.req("GET", f"/issues/{issue['id']}").json()["result"]["goal_id"] is None
    with e.h.ctx.session() as s:
        for model in (tm.TeamGoalLedgerEntry, tm.TeamGoalCheck, tm.TeamGoalUpdate, tm.TeamGoalIteration):
            assert s.query(model).filter_by(goal_id=g["id"]).count() == 0, model
