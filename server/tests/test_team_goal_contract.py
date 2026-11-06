"""目标（ADR-0032）的执行边界：命令检查怎么下发到节点、合并门 / 合并审批、主分支保护核对、SSH 主机名单。"""

from __future__ import annotations

from typing import Any

import pytest

from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import iso
from awb_cp.team.goal_checks import GoalCheckRunner
from awb_cp.team.goals import effective_ssh_hosts
from awb_cp.team.runs import RunService
from test_team_goals import MANUAL, Env


def connect(e: Env) -> None:
    with e.h.ctx.session() as s:  # 空间连过的 GitLab 随检查下发，节点据此把员工令牌发给它
        s.add(tm.TeamVcsConnection(id="tvc_1", space_id=e.space, instance_url="https://gitlab.example.com",
                                   access_token="tok", connected_by=e.alice["id"], created_at=iso(), updated_at=iso()))


def test_command_checks_go_to_the_owners_node() -> None:
    e = Env()
    pid = e.project()
    connect(e)
    g = e.goal(checks=[{"kind": "command", "name": "pytest", "command": "pytest -q", "project_id": pid,
                        "timeout_seconds": 120}])
    e.post(f"/goals/{g['id']}/run-checks")
    calls: list[tuple[str, dict]] = []
    GoalCheckRunner(e.h.ctx, node_call=lambda emp, method, params: (calls.append((emp, params)), {
        "exit_code": 1, "output": "2 failed", "timed_out": False, "ref": "abc"})[1]).run_goal(g["id"])
    emp, params = calls[0]
    assert emp == e.emp and params["kind"] == "git" and params["git_url"].endswith("acme/app.git")
    assert params["workspace"].startswith("tp-") and params["timeout_seconds"] == 120 and params["ref"] == ""
    assert params["gitlab_hosts"] == ["https://gitlab.example.com"]
    d = e.detail(g["id"])
    assert d["checks_running"] is False and d["status"] == "running"
    c = d["checks"][0]
    assert (c["state"], c["output"], c["ref"], c["history"][0]["purpose"]) == ("failed", "2 failed", "abc", "manual")
    assert [u["event"] for u in d["updates"]][-1] == "checks_failed"  # 人点的复核记时间线
    # 超时、节点调不通：检查记下来，不挂住
    e.post(f"/goals/{g['id']}/run-checks")
    GoalCheckRunner(e.h.ctx, node_call=lambda *_: {"exit_code": 0, "output": "slow", "timed_out": True,
                                                    "ref": "x"}).run_goal(g["id"])
    c = e.detail(g["id"])["checks"][0]
    assert c["state"] == "failed" and "timed out after 120s" in c["output"]
    e.post(f"/goals/{g['id']}/run-checks")
    GoalCheckRunner(e.h.ctx, node_call=lambda *_: (_ for _ in ()).throw(RuntimeError("node down"))).run_goal(g["id"])
    c = e.detail(g["id"])["checks"][0]
    assert (c["state"], c["output"]) == ("error", "node down")
    assert e.req("POST", f"/goals/{e.goal()['id']}/run-checks").json()["code"] == "team_goal_no_command_checks"


def test_metric_decides_pass() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[{"kind": "command", "name": "cov", "command": "make cov", "project_id": pid,
                        "metric": {"pattern": r"TOTAL\s+(\d+)%", "comparator": "gte", "target": 90}}])
    for output, state, value in (("TOTAL 85%", "failed", 85.0), ("TOTAL 91%", "passed", 91.0),
                                 ("no total", "failed", None)):
        e.post(f"/goals/{g['id']}/run-checks")
        GoalCheckRunner(e.h.ctx, node_call=lambda *_, o=output: {"exit_code": 0, "output": o, "timed_out": False,
                                                                  "ref": "r"}).run_goal(g["id"])
        c = e.detail(g["id"])["checks"][0]
        assert (c["state"], c["metric_value"]) == (state, value), output
    assert "[metric: no number matching" in c["output"]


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


def mr_setup(e: Env, gitlab: Any, **goal: Any) -> tuple[dict, str, str]:
    pid = e.project()
    connect(e)
    g = e.goal(checks=[{"kind": "command", "name": "unit", "command": "pytest", "project_id": pid}], **goal)
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "add tests", "project_id": pid, "goal_id": g["id"]})
    gitlab.answers[("GET", "/projects/acme%2Fapp")] = {"default_branch": "main"}
    gitlab.answers[("POST", "/projects/acme%2Fapp/merge_requests")] = {"iid": 7, "web_url": "https://gl/mr/7"}
    token, _ = e.token(goal_id=g["id"], issue_id=issue["id"])
    return g, pid, token


def test_merge_gate_merges_when_nothing_got_worse(gitlab: Any) -> None:
    e = Env()
    g, _pid, token = mr_setup(e, gitlab)
    with e.h.ctx.session() as s:  # 默认分支上 unit 已经过了
        s.query(tm.TeamGoalCheck).filter_by(goal_id=g["id"]).update({"state": "passed"})
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-1"})
    assert (out["state"], out["target_branch"], out["mr_iid"]) == ("verifying", "main", 7)
    assert "merge_approval" not in [t for t, _ in e.inbox(e.alice)]
    calls: list[dict] = []
    replies = [{"exit_code": 1, "output": "broke it", "timed_out": False, "ref": "b1"}]
    GoalCheckRunner(e.h.ctx, node_call=lambda emp, method, params: (calls.append(params), replies.pop(0))[1]
                    ).run_merge_gate(out["id"])
    assert calls[0]["ref"] == "agent/eve/acm-1"
    mr = e.detail(g["id"])["merge_requests"][0]
    assert mr["state"] == "rejected" and "merge gate" in mr["reason"] and "broke it" in mr["reason"]
    assert not [c for c in gitlab if c[0] == "PUT"]
    assert "merge_gate_failed" in e.get(g["id"]).pending_reasons_json
    d = e.detail(g["id"])
    assert d["checks"][0]["state"] == "passed"  # 合并门不动默认分支上的结果
    assert d["checks"][0]["history"][-1]["purpose"] == "merge"
    second = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-2"})
    GoalCheckRunner(e.h.ctx, node_call=lambda *_: {"exit_code": 0, "output": "ok", "timed_out": False,
                                                    "ref": "b2"}).run_merge_gate(second["id"])
    assert e.detail(g["id"])["merge_requests"][0]["state"] == "merged"
    assert gitlab[-1][:2] == ("PUT", "/projects/acme%2Fapp/merge_requests/7/merge")
    assert "merged" in e.get(g["id"]).pending_reasons_json
    events = [u["event"] for u in e.detail(g["id"])["updates"]]
    assert events[-2:] == ["merge_requested", "merged"] and "merge_gate_failed" in events


def test_merge_gate_without_checks_for_the_project_merges(gitlab: Any) -> None:
    e = Env()
    g, _pid, token = mr_setup(e, gitlab)
    with e.h.ctx.session() as s:
        s.query(tm.TeamGoalCheck).filter_by(goal_id=g["id"]).update({"project_id": None, "kind": "manual"})
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-1"})
    GoalCheckRunner(e.h.ctx, node_call=lambda *_: pytest.fail("no checks to run")).run_merge_gate(out["id"])
    assert e.detail(g["id"])["merge_requests"][0]["state"] == "merged"


def test_merge_approval_when_the_goal_asks_for_it(gitlab: Any) -> None:
    e = Env()
    g, _pid, token = mr_setup(e, gitlab, merge_policy="approve")
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-1"})
    assert out["state"] == "pending" and ("merge_approval", "action_required") in e.inbox(e.alice)
    assert e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-1"})["id"] == out["id"]
    assert e.req("POST", f"/merge-requests/{out['id']}/approve", user=e.bob).status_code == 403
    merged = e.post(f"/merge-requests/{out['id']}/approve")
    assert merged["state"] == "merged" and merged["decided_by_name"] == "Alice"
    assert "merged" in e.get(g["id"]).pending_reasons_json
    second = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-2"})
    e.set_goal(g["id"], pending_reasons_json=[])
    assert e.post(f"/merge-requests/{second['id']}/reject", {"reason": "too big"})["state"] == "rejected"
    assert e.get(g["id"]).pending_reasons_json == ["merge_rejected"]
    gitlab.answers[("PUT", "/projects/acme%2Fapp/merge_requests")] = vcs.GitLabHTTPError("conflict", 406)
    third = e.tool(token, "merge_request_create", {"source_branch": "agent/eve/acm-3"})
    failed = e.post(f"/merge-requests/{third['id']}/approve")
    assert failed["state"] == "failed" and "conflict" in failed["error"]
    assert "merge_failed" in e.get(g["id"]).pending_reasons_json


def test_merge_protection_reports_what_gitlab_enforces(gitlab: Any) -> None:
    e = Env()
    pid, plain = e.project(), e.project(source="empty")
    with e.h.ctx.session() as s:
        s.add(tm.TeamVcsConnection(id="tvc_1", space_id=e.space, instance_url="https://gitlab.example.com",
                                   access_token="tok", connected_by=e.alice["id"], created_at=iso(), updated_at=iso()))
        s.get(tm.TeamEmployee, e.emp).custom_env_json = {"GITLAB_TOKEN": "emp-token"}
    g = e.goal(scope_project_ids=[pid, plain])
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
    parent = e.goal(ssh_hosts=["build-01"])
    child = e.goal(parent_id=parent["id"], token_budget=None, checks=MANUAL)
    free = e.goal()
    with e.h.ctx.session() as s:
        assert effective_ssh_hosts(s, child["id"]) == ["build-01"]
        assert effective_ssh_hosts(s, free["id"]) is None and effective_ssh_hosts(s, None) is None
    run = tm.TeamRun()
    RunService._apply_report(run, {"changed_files": ["a", "b"], "usage": {"input_tokens": 3}})  # noqa: SLF001
    assert (run.changed_files_json, run.input_tokens) == (["a", "b"], 3)
