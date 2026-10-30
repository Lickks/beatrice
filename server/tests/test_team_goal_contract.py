"""目标委托单：轻量新建、起草、版本、检查、平台叫停与继续、员工提问、命令型检查、合并审批、SSH 主机名单。"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any

import pytest

from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import iso
from awb_cp.team.goal_checks import GoalCheckRunner
from awb_cp.team.goal_reviews import GoalReviewService
from awb_cp.team.goals import effective_ssh_hosts, enforce_after_run, protected_hits
from awb_cp.team.runs import RunService
from test_team_goals import Env


def project(e: Env, *, git_url: str = "https://gitlab.example.com/acme/app.git", source: str = "git") -> str:
    pid = f"tprj_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamProject(id=pid, space_id=e.space, title="App", created_by=e.alice["id"], created_at=iso(),
                             updated_at=iso()))
        s.add(tm.TeamProjectResource(id=f"tprs_{uuid.uuid4().hex}", project_id=pid, space_id=e.space, kind="awb",
                                     ref_json={"source": source, "git_url": git_url} if source == "git" else
                                     {"source": source}, created_by=e.alice["id"], created_at=iso()))
    return pid


def active_goal(e: Env, **body: Any) -> dict:
    return e.goal(require_plan_confirm=False, key_results=[{"name": "coverage", "target_value": 95}], **body)


def finished_run(e: Env, goal_id: str, *, status: str = "completed", tokens: int = 0, files: list | None = None,
                 failure: str | None = None, issue_id: str | None = None) -> str:
    run_id = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=run_id, space_id=e.space, employee_id=e.emp, kind="issue", goal_id=goal_id,
                         issue_id=issue_id, status=status, trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         originator_user_id=e.alice["id"], input_tokens=tokens, failure_reason=failure,
                         attempt=2, max_attempts=2, changed_files_json=files, created_at=iso(), completed_at=iso()))
    with e.h.ctx.session() as s:
        enforce_after_run(s, e.h.ctx, s.get(tm.TeamRun, run_id))
    return run_id


def detail(e: Env, goal_id: str) -> dict:
    return e.req("GET", f"/goals/{goal_id}").json()["result"]


def inbox_types(e: Env, user: dict) -> list[str]:
    with e.h.ctx.session() as s:
        return [r.type for r in s.query(tm.TeamInboxItem).filter_by(recipient_id=user["id"]).all()]


# ---------------------------------------------------------------------------


def test_light_goal_drafted_by_owner_then_confirmed() -> None:
    e = Env()
    pid = project(e)
    g = e.post(f"/spaces/{e.space}/goals", {"title": "Coverage to 95%", "owner_type": "employee", "owner_id": e.emp,
                                            "key_results": [], "checks": []})
    assert g["status"] == "planning" and g["key_results"] == [] and g["checks"] == []
    assert g["contract_version"] == 1 and g["fail_limit"] == 3 and g["require_merge_approval"] is True
    assert g["ssh_hosts"] is None and g["done_progress"] == {"met": 0, "total": 0}
    r = e.req("POST", f"/goals/{g['id']}/confirm-plan")
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_done_condition_required")
    token, _ = e.token(goal_id=g["id"], kind="goal")
    bad = e.call(token, "goal_plan_submit", {"plan": "do it"})
    assert bad.json()["code"] == "team_goal_done_condition_required"
    view = e.tool(token, "goal_plan_submit", {
        "plan": "1. tests", "scope": "auth only", "scope_project_ids": [pid], "protected_paths": ["./tests/fixtures/"],
        "constraints": "keep the login API", "stop_when": "the login API must change",
        "checks": [{"kind": "command", "name": "pytest", "command": "pytest -q", "project_id": pid},
                   {"kind": "manual", "name": "real assertions"}],
        "key_results": [{"name": "coverage", "target_value": 95}]})
    assert view["contract_version"] == 2 and view["protected_paths"] == ["tests/fixtures/"]
    assert view["scope_projects"] == [{"id": pid, "name": "App"}] and view["stop_when"] == "the login API must change"
    # 人给的边界员工改不了：不在工具参数里
    assert e.call(token, "goal_plan_submit", {"plan": "x", "token_budget": 1}).status_code != 200
    versions = e.req("GET", f"/goals/{g['id']}/contract-versions").json()["result"]
    assert [(v["version"], v["author_type"]) for v in versions] == [(2, "employee"), (1, "member")]
    assert set(versions[0]["changed"]) >= {"checks", "key_results", "scope", "protected_paths"}
    assert [c["name"] for c in versions[0]["snapshot"]["checks"]] == ["pytest", "real assertions"]
    assert e.post(f"/goals/{g['id']}/confirm-plan")["status"] == "active"


def test_direct_start_needs_a_done_condition_and_checks_count() -> None:
    e = Env()
    r = e.req("POST", f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": e.emp,
                                                   "require_plan_confirm": False})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_done_condition_required")
    g = e.post(f"/spaces/{e.space}/goals", {"title": "x", "owner_type": "employee", "owner_id": e.emp,
                                            "require_plan_confirm": False,
                                            "checks": [{"kind": "manual", "name": "looks right"}]})
    assert g["status"] == "active" and g["done_progress"] == {"met": 0, "total": 1}
    check = g["checks"][0]
    bad = e.req("PATCH", f"/goal-checks/{check['id']}", {"confirmed": True}, e.bob)
    assert bad.status_code == 403
    confirmed = e.req("PATCH", f"/goal-checks/{check['id']}", {"confirmed": True}).json()["result"]
    assert confirmed["state"] == "passed" and confirmed["confirmed_by_name"] == "Alice"
    assert detail(e, g["id"])["done_progress"] == {"met": 1, "total": 1}
    r = e.req("DELETE", f"/goal-checks/{check['id']}")
    assert r.json()["code"] == "team_goal_done_condition_required"
    r = e.req("POST", f"/goals/{g['id']}/checks", {"kind": "command", "name": "no project", "command": "true"})
    assert r.json()["code"] == "team_goal_check_invalid"


def test_contract_edit_makes_a_version_and_wakes_the_owner() -> None:
    e = Env()
    g = active_goal(e)
    e.reviews.calls.clear()
    view = e.req("PATCH", f"/goals/{g['id']}", {"constraints": "no new deps", "token_budget": 1000,
                                                 "ssh_hosts": ["build-01"], "require_merge_approval": False}).json()
    view = view["result"]
    assert (view["contract_version"], view["token_budget"], view["ssh_hosts"]) == (2, 1000, ["build-01"])
    assert view["require_merge_approval"] is False
    assert e.reviews.calls[-1][:2] == (g["id"], "contract_changed")
    events = [(u["event"], u["content"]) for u in detail(e, g["id"])["updates"]]
    assert ("contract_updated", "v2: constraints, require_merge_approval, ssh_hosts, token_budget") in events
    # 非委托单字段不出版本
    e.req("PATCH", f"/goals/{g['id']}", {"stall_threshold": 4})
    assert detail(e, g["id"])["contract_version"] == 2
    assert e.req("PATCH", f"/goals/{g['id']}", {"protected_paths": "x"}).status_code == 400


def test_protected_files_failures_and_budget_pause_the_goal() -> None:
    e = Env()
    assert protected_hits(["tests/fixtures/", "*.lock", ".coveragerc"],
                          ["src/a.py", "tests/fixtures/u.json", "web/yarn.lock", ".coveragerc"]) == [
        "tests/fixtures/u.json", "web/yarn.lock", ".coveragerc"]
    g = active_goal(e, protected_paths=[".coveragerc"])
    finished_run(e, g["id"], files=["src/a.py"])
    assert detail(e, g["id"])["paused"] is False
    finished_run(e, g["id"], files=[".coveragerc"])
    d = detail(e, g["id"])
    assert (d["paused"], d["pause_reason"], d["pause_detail"]["files"]) == (True, "protected_paths", [".coveragerc"])
    assert "goal_paused" in inbox_types(e, e.alice)
    # 暂停期间目标下的运行不派发
    token, run_id = e.token(goal_id=g["id"])
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        assert RunService._claimable(e.h.ctx.services["runs"], s, run, None) == "goal_paused"  # noqa: SLF001
    e.reviews.calls.clear()
    assert e.post(f"/goals/{g['id']}/resume", {"content": "reverted"})["paused"] is False
    assert e.reviews.calls[-1][:2] == (g["id"], "resumed")

    f = active_goal(e, fail_limit=2)
    finished_run(e, f["id"], status="failed", failure="agent_error.unknown")
    assert detail(e, f["id"])["consecutive_failures"] == 1
    finished_run(e, f["id"])
    assert detail(e, f["id"])["consecutive_failures"] == 0
    finished_run(e, f["id"], status="failed", failure="agent_error.unknown")
    finished_run(e, f["id"], status="failed", failure="agent_error.unknown")
    d = detail(e, f["id"])
    assert (d["pause_reason"], d["pause_detail"]["count"]) == ("failures", 2)
    assert e.post(f"/goals/{f['id']}/resume")["consecutive_failures"] == 0

    parent = active_goal(e, token_budget=100)
    child = active_goal(e, parent_id=parent["id"])
    finished_run(e, child["id"], tokens=150)
    assert detail(e, parent["id"])["pause_reason"] == "budget"
    with e.h.ctx.session() as s:  # 上级暂停，子目标的运行也不派发
        token, run_id = e.token(goal_id=child["id"])
        run = s.get(tm.TeamRun, run_id)
        assert RunService._claimable(e.h.ctx.services["runs"], s, run, None) == "goal_paused"  # noqa: SLF001
    r = e.req("POST", f"/goals/{parent['id']}/resume")
    assert r.json()["code"] == "team_goal_budget_exceeded"
    e.req("PATCH", f"/goals/{parent['id']}", {"token_budget": 1000})
    assert e.post(f"/goals/{parent['id']}/resume")["paused"] is False


def test_deadline_pauses_and_needs_a_new_due_date() -> None:
    e = Env()
    yesterday = (date.today() - timedelta(days=2)).isoformat()
    g = active_goal(e, due_date=yesterday)
    GoalReviewService(e.h.ctx).tick()
    assert detail(e, g["id"])["pause_reason"] == "deadline"
    assert e.req("POST", f"/goals/{g['id']}/resume").json()["code"] == "team_goal_overdue"
    e.req("PATCH", f"/goals/{g['id']}", {"due_date": (date.today() + timedelta(days=5)).isoformat()})
    assert e.post(f"/goals/{g['id']}/resume")["paused"] is False


def test_question_pauses_and_a_reply_resumes() -> None:
    e = Env()
    g = active_goal(e)
    token, _ = e.token(goal_id=g["id"])
    out = e.tool(token, "goal_question_ask", {"question": "Cover SDK timeouts too?"})
    assert out["paused"] is True
    d = detail(e, g["id"])
    assert (d["pause_reason"], d["pause_detail"]["question"]) == ("question", "Cover SDK timeouts too?")
    assert "goal_question" in inbox_types(e, e.alice)
    assert e.tool(token, "goal_question_ask", {"question": "again"})["paused"] is True  # 已暂停不重复推
    e.reviews.calls.clear()
    e.post(f"/goals/{g['id']}/comments", {"content": "yes, through the wrapper"})
    assert detail(e, g["id"])["paused"] is False
    assert e.reviews.calls == [(g["id"], "resumed", "member", "yes, through the wrapper")]


def test_submit_runs_command_checks_before_review() -> None:
    e = Env()
    pid = project(e)
    with e.h.ctx.session() as s:  # 空间连过的 GitLab 随检查下发，节点据此把员工令牌发给它
        s.add(tm.TeamVcsConnection(id="tvc_1", space_id=e.space, instance_url="https://gitlab.example.com",
                                   access_token="tok", connected_by=e.alice["id"], created_at=iso(), updated_at=iso()))
    g = active_goal(e, checks=[{"kind": "command", "name": "pytest", "command": "pytest -q", "project_id": pid,
                                "timeout_seconds": 120}])
    token, _ = e.token(goal_id=g["id"], kind="goal")
    out = e.tool(token, "goal_submit", {"content": "done"})
    assert out["status"] == "active" and out["checks_running"] is True
    calls: list[tuple[str, dict]] = []
    replies = [{"exit_code": 1, "output": "2 failed", "timed_out": False, "ref": "abc"}]
    runner = GoalCheckRunner(e.h.ctx, node_call=lambda emp, method, params: (calls.append((emp, params)),
                                                                               replies.pop(0))[1])
    e.reviews.calls.clear()
    runner.run_goal(g["id"])
    emp, params = calls[0]
    assert emp == e.emp and params["kind"] == "git" and params["git_url"].endswith("acme/app.git")
    assert params["workspace"].startswith("tp-") and params["timeout_seconds"] == 120
    assert params["gitlab_hosts"] == ["https://gitlab.example.com"]
    d = detail(e, g["id"])
    assert d["status"] == "active" and d["checks_running"] is False
    assert (d["checks"][0]["state"], d["checks"][0]["output"], d["checks"][0]["ref"]) == ("failed", "2 failed", "abc")
    assert e.reviews.calls[-1][:2] == (g["id"], "checks_failed") and "2 failed" in e.reviews.calls[-1][3]
    assert "goal_checks_failed" in inbox_types(e, e.alice)
    e.tool(token, "goal_submit", {})
    replies.append({"exit_code": 0, "output": "ok", "timed_out": False, "ref": "def"})
    runner.run_goal(g["id"])
    d = detail(e, g["id"])
    assert d["status"] == "in_review" and d["checks"][0]["state"] == "passed"
    assert [u["event"] for u in d["updates"]][-2:] == ["submitted", "checks_passed"]
    # 节点调不通：检查记 error，不挂住
    e.post(f"/goals/{g['id']}/reopen")
    e.post(f"/goals/{g['id']}/run-checks")
    GoalCheckRunner(e.h.ctx, node_call=lambda *_: (_ for _ in ()).throw(RuntimeError("node down"))).run_goal(g["id"])
    d = detail(e, g["id"])
    assert (d["checks"][0]["state"], d["checks"][0]["output"], d["status"]) == ("error", "node down", "active")


class Calls(list):
    answers: dict[tuple[str, str], Any]


@pytest.fixture()
def gitlab(monkeypatch: pytest.MonkeyPatch) -> Calls:
    calls = Calls()
    answers: dict[tuple[str, str], Any] = {}

    def fake(instance_url: str, token: str, method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path, body))
        for (m, prefix), answer in answers.items():
            if m == method and path.startswith(prefix):
                if isinstance(answer, Exception):
                    raise answer
                return answer
        return {}

    monkeypatch.setattr(vcs, "gitlab_request", fake)
    calls.answers = answers
    return calls


def test_merge_request_waits_for_approval_then_merges(gitlab: Any) -> None:
    e = Env()
    pid = project(e)
    with e.h.ctx.session() as s:
        s.add(tm.TeamVcsConnection(id="tvc_1", space_id=e.space, instance_url="https://gitlab.example.com",
                                   access_token="tok", connected_by=e.alice["id"], created_at=iso(), updated_at=iso()))
    g = active_goal(e)
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "add tests", "project_id": pid, "goal_id": g["id"]})
    gitlab.answers[("GET", "/projects/acme%2Fapp")] = {"default_branch": "main"}
    gitlab.answers[("POST", "/projects/acme%2Fapp/merge_requests")] = {"iid": 7, "web_url": "https://gl/mr/7"}
    token, _ = e.token(goal_id=g["id"], issue_id=issue["id"])
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-1"})
    assert (out["state"], out["target_branch"], out["mr_iid"]) == ("pending", "main", 7)
    assert "merge_approval" in inbox_types(e, e.alice)
    assert e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-1"})["id"] == out["id"]
    assert e.req("POST", f"/merge-requests/{out['id']}/approve", user=e.bob).status_code == 403
    e.reviews.calls.clear()
    merged = e.post(f"/merge-requests/{out['id']}/approve")
    assert merged["state"] == "merged" and merged["decided_by_name"] == "Alice"
    assert gitlab[-1][:2] == ("PUT", "/projects/acme%2Fapp/merge_requests/7/merge")
    assert [c[:2] for c in e.reviews.calls] == [(g["id"], "merged")]  # 合进去了：叫醒负责人接着推进
    events = [u["event"] for u in detail(e, g["id"])["updates"]]
    assert events[-3:] == ["merge_requested", "merge_approved", "merged"]
    assert detail(e, g["id"])["merge_requests"][0]["state"] == "merged"

    second = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-2"})
    e.reviews.calls.clear()
    rejected = e.post(f"/merge-requests/{second['id']}/reject", {"reason": "too big"})
    assert rejected["state"] == "rejected" and e.reviews.calls[-1][1] == "merge_rejected"

    auto = active_goal(e, require_merge_approval=False)
    issue2 = e.post(f"/spaces/{e.space}/issues", {"title": "b", "project_id": pid, "goal_id": auto["id"]})
    token2, _ = e.token(goal_id=auto["id"], issue_id=issue2["id"])
    gitlab.answers[("PUT", "/projects/acme%2Fapp/merge_requests")] = vcs.GitLabHTTPError("conflict", 406)
    failed = e.tool(token2, "merge_request_create", {"source_branch": "agent/eve/acm-3"})
    assert failed["state"] == "failed" and "conflict" in failed["error"]
    assert e.reviews.calls[-1][1] == "merge_failed"


def test_merge_protection_reports_what_gitlab_enforces(gitlab: Any) -> None:
    e = Env()
    pid, plain = project(e), project(e, source="empty")
    with e.h.ctx.session() as s:
        s.add(tm.TeamVcsConnection(id="tvc_1", space_id=e.space, instance_url="https://gitlab.example.com",
                                   access_token="tok", connected_by=e.alice["id"], created_at=iso(), updated_at=iso()))
        s.get(tm.TeamEmployee, e.emp).custom_env_json = {"GITLAB_TOKEN": "emp-token"}
    g = active_goal(e, scope_project_ids=[pid, plain])
    gitlab.answers[("GET", "/projects/acme%2Fapp/protected_branches/main")] = {
        "push_access_levels": [{"access_level": 40}], "merge_access_levels": [{"access_level": 40}]}
    gitlab.answers[("GET", "/projects/acme%2Fapp/members/all/")] = {"access_level": 30}
    gitlab.answers[("GET", "/projects/acme%2Fapp")] = {"default_branch": "main"}
    gitlab.answers[("GET", "/user")] = {"id": 9}
    items = e.req("GET", f"/goals/{g['id']}/merge-protection").json()["result"]
    states = {i["project_id"]: i["state"] for i in items}
    assert states == {pid: "protected", plain: "not_git"}
    gitlab.answers[("GET", "/projects/acme%2Fapp/members/all/")] = {"access_level": 40}
    items = e.req("GET", f"/goals/{g['id']}/merge-protection").json()["result"]
    assert items[0]["state"] == "unprotected"


def test_ssh_host_allowlist_and_changed_files() -> None:
    e = Env()
    parent = active_goal(e, ssh_hosts=["build-01"])
    child = active_goal(e, parent_id=parent["id"])
    free = active_goal(e)
    with e.h.ctx.session() as s:
        assert effective_ssh_hosts(s, child["id"]) == ["build-01"]
        assert effective_ssh_hosts(s, free["id"]) is None and effective_ssh_hosts(s, None) is None
    run = tm.TeamRun()
    RunService._apply_report(run, {"changed_files": ["a", "b"], "usage": {"input_tokens": 3}})  # noqa: SLF001
    assert (run.changed_files_json, run.input_tokens) == (["a", "b"], 3)
