"""第 31 项：团队模板（发布 / 模板库 / 撤回权限、快照不含凭据、预览撞名、安装、安装权限）。"""

from __future__ import annotations

import json
from typing import Any

import pytest
from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, new_id
from team_harness import TeamHarness

SECRETS = ("glpat-ENV-SECRET", "mcp-SECRET-value", "whsec-SECRET-0123456789", "oauth2-RES-SECRET")


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol, self.dave = (h.add_user(n) for n in ("alice", "bob", "carol", "dave"))
        self.src = self.req("POST", "/spaces", json={"name": "Src", "slug": "src", "issue_prefix": "SRC"})["id"]
        self.dst = self.req("POST", "/spaces", json={"name": "Dst", "slug": "dst", "issue_prefix": "DST"})["id"]
        self.req("POST", f"/spaces/{self.src}/members", json={"user_id": self.bob["id"], "role": "member"})
        self.req("POST", f"/spaces/{self.dst}/members", json={"user_id": self.bob["id"], "role": "member"})
        self.req("POST", f"/spaces/{self.dst}/members", json={"user_id": self.carol["id"], "role": "admin"})

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.call(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def build(self) -> dict[str, str]:
        """来源空间里一整套：skill、两名数字员工（带密钥环境变量和 MCP）、小队、带工作流的项目、自动化、目标。"""
        sid = self.src
        skill = self.req("POST", f"/spaces/{sid}/skills", json={
            "name": "review", "description": "Review code", "content": "# Review\nbe strict",
            "files": [{"path": "notes/check.md", "content": "checklist"}]})["id"]
        lead = self.req("POST", f"/spaces/{sid}/employees", json={
            "name": "Lead", "engine": "claude", "model": "claude-x", "effort": "high", "instructions": "Lead it",
            "access": "members", "access_members": [self.bob["id"]], "skill_ids": [skill],
            "custom_env": {"GITLAB_TOKEN": SECRETS[0]},
            "mcp_config": {"srv": {"command": "x", "env": {"API_KEY": SECRETS[1]}}}})["id"]
        dev = self.req("POST", f"/spaces/{sid}/employees", json={"name": "Dev", "engine": "claude",
                                                                 "model": "m1", "access": "space"})["id"]
        squad = self.req("POST", f"/spaces/{sid}/squads", json={"name": "Core", "leader_id": lead})["id"]
        self.req("POST", f"/squads/{squad}/members", json={"member_type": "employee", "member_id": dev,
                                                           "role": "builder"})
        self.req("POST", f"/squads/{squad}/members", json={"member_type": "member", "member_id": self.bob["id"]})
        wf = self.req("POST", f"/spaces/{sid}/workflows", json={"name": "Ship", "steps": [
            {"status_key": "in_progress", "handler": {"type": "employee", "id": dev}, "instructions": "build"},
            {"new_status": {"name": "QA", "category": "started"}, "handler": {"type": "member", "id": self.bob["id"]}},
        ]})
        project = self.req("POST", f"/spaces/{sid}/projects", json={"title": "Site", "description": "the site",
                                                                    "lead_type": "employee", "lead_id": lead})["id"]
        self.req("POST", f"/projects/{project}/workflow", json={"workflow_id": wf["id"]})
        with self.h.ctx.session() as s:
            s.add(tm.TeamProjectResource(id=new_id("tpr"), project_id=project, space_id=sid, kind="awb",
                                         ref_json={"source": "git", "git_url": f"https://{SECRETS[3]}@git/x.git"},
                                         label="repo", created_by=self.alice["id"], created_at=iso()))
        ap = self.req("POST", f"/spaces/{sid}/autopilots", json={
            "title": "Nightly", "description": "runbook", "execution_mode": "create_issue",
            "assignee_type": "squad", "assignee_id": squad, "project_id": project, "subscriber_ids": [self.bob["id"]],
            "triggers": [{"kind": "schedule", "cron_expression": "0 9 * * 1", "timezone": "UTC"},
                         {"kind": "webhook", "signing_secret": SECRETS[2]}]})["id"]
        goal = new_id("tgoal")
        with self.h.ctx.session() as s:
            s.add(tm.TeamGoal(id=goal, space_id=sid, title="Ship v2", description="d", status="active",
                              owner_type="squad", owner_id=squad, proposer_id=self.alice["id"],
                              created_by_id=self.alice["id"], review_interval_seconds=3600, stall_threshold=5,
                              created_at=iso(), updated_at=iso()))
            s.add(tm.TeamGoalKeyResult(id=new_id("tgkr"), goal_id=goal, space_id=sid, name="coverage",
                                       comparator="gte", target_value=80, current_value=55, start_value=40,
                                       unit="%", created_at=iso(), updated_at=iso()))
        return {"skill": skill, "lead": lead, "dev": dev, "squad": squad, "project": project, "autopilot": ap,
                "goal": goal, "workflow": wf["id"]}

    def publish(self, ids: dict[str, str], user: dict | None = None, **extra: Any) -> Any:
        body = {"name": "Starter team", "description": "all of it", "skill_ids": [ids["skill"]],
                "employee_ids": [ids["lead"], ids["dev"]], "squad_ids": [ids["squad"]],
                "project_ids": [ids["project"]], "autopilot_ids": [ids["autopilot"]], "goal_ids": [ids["goal"]],
                **extra}
        return self.call("POST", f"/spaces/{self.src}/templates", user, json=body)


@pytest.fixture
def env() -> Any:
    e = Env()
    yield e
    e.h.close()


def test_publish_list_withdraw_permissions(env: Env) -> None:
    ids = env.build()
    assert env.publish(ids, env.bob).status_code == 403  # 来源空间的普通成员
    assert env.publish(ids, env.dave).status_code == 404  # 团队空间外
    tpl = env.publish(ids).json()["result"]
    assert tpl["summary"] == {"skills": 1, "employees": 2, "squads": 1, "projects": 1, "autopilots": 1, "goals": 1}
    types = [e["type"] for e in env.h.delivered if e["space_id"] == env.src]
    assert "template:published" in types
    # 任何登录的真人都看得见（dave 不在任何团队空间）
    assert [t["id"] for t in env.req("GET", "/templates", env.dave)] == [tpl["id"]]
    assert env.req("GET", f"/templates/{tpl['id']}", env.dave)["content"]["employees"]
    assert env.call("POST", f"/templates/{tpl['id']}/withdraw", user=env.dave).status_code == 403
    assert env.call("POST", f"/templates/{tpl['id']}/withdraw", user=env.bob).status_code == 403
    assert env.req("POST", f"/templates/{tpl['id']}/withdraw")["status"] == "withdrawn"
    assert env.req("GET", "/templates", env.dave) == []
    assert env.call("GET", f"/templates/{tpl['id']}", user=env.dave).status_code == 404
    assert [t["id"] for t in env.req("GET", "/templates?mine=1")] == [tpl["id"]]
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol,
                    json={"space_id": env.dst, "engine": "claude", "model": "m1"}).status_code == 404


def test_snapshot_never_carries_credentials(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    with env.h.ctx.session() as s:
        raw = json.dumps(s.get(tm.TeamTemplate, tpl["id"]).content_json)
    for secret in (*SECRETS, "--token", env.bob["id"], "mcp", "access_members", "webhook", "signing", "resources"):
        assert secret not in raw, secret
    lead = tpl["content"]["employees"][0]
    assert lead["env_keys"] == ["GITLAB_TOKEN"] and lead["access"] == "members"
    assert [t["cron_expression"] for t in tpl["content"]["autopilots"][0]["triggers"]] == ["0 9 * * 1"]
    # 真人小队成员不进；工作流的真人处理人退成无人接手
    assert [m["role"] for m in tpl["content"]["squads"][0]["members"]] == ["builder"]
    qa = [st for st in tpl["content"]["workflows"][0]["steps"] if st.get("status")]
    assert qa[0]["status"]["name"] == "QA" and qa[0]["handler"] == {"type": "none"}


def test_incomplete_references(env: Env) -> None:
    ids = env.build()
    r = env.publish(ids, employee_ids=[ids["lead"]])  # 小队成员 Dev 没选
    assert (r.status_code, r.json()["code"]) == (400, "template_incomplete")
    assert [(m["kind"], m["name"], m["required_by"]["kind"]) for m in r.json()["data"]["missing"]] == [
        ("employee", "Dev", "squad")]
    r = env.call("POST", f"/spaces/{env.src}/templates", json={"name": "g", "goal_ids": [ids["goal"]]})
    assert r.json()["code"] == "template_incomplete" and r.json()["data"]["missing"][0]["kind"] == "squad"
    # 员工挂的 Skill 没选 → 不带，照样能发布
    tpl = env.req("POST", f"/spaces/{env.src}/templates", json={"name": "solo", "employee_ids": [ids["lead"]]})
    assert tpl["content"]["employees"][0]["skill_keys"] == []


def test_preview_suggests_names_on_conflict(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    env.req("POST", f"/spaces/{env.dst}/employees", json={"name": "Lead", "engine": "claude", "model": "m1"})
    env.req("POST", f"/spaces/{env.dst}/skills", json={"name": "review"})
    assert env.call("POST", f"/templates/{tpl['id']}/preview", user=env.dave,
                    json={"space_id": env.dst}).status_code == 404
    items = {i["key"]: i for i in env.req("POST", f"/templates/{tpl['id']}/preview", env.bob,
                                          json={"space_id": env.dst})["items"]}
    assert (items["e1"]["conflict"], items["e1"]["new_name"]) == (True, "Lead (2)")
    assert (items["s1"]["conflict"], items["s1"]["new_name"]) == (True, "review (2)")
    assert (items["e2"]["conflict"], items["e2"]["new_name"]) == (False, "Dev")
    assert {i["kind"] for i in items.values()} == {"skill", "employee", "squad", "project", "autopilot", "goal"}
    # 删掉的员工把名字让出来
    with env.h.ctx.session() as s:
        for emp in s.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == env.dst)):
            emp.deleted_at = iso()
    items = {i["key"]: i for i in env.req("POST", f"/templates/{tpl['id']}/preview", env.bob,
                                          json={"space_id": env.dst})["items"]}
    assert (items["e1"]["conflict"], items["e1"]["new_name"]) == (False, "Lead")


def test_install_creates_everything_owned_by_installer(env: Env) -> None:
    ids = env.build()
    tpl = env.publish(ids).json()["result"]
    body = {"space_id": env.dst, "engine": "codex", "model": "gpt-x", "effort": "low", "renames": {"q1": "Core team"}}
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.bob, json=body).status_code == 403
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.dave, json=body).status_code == 404
    bad = env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol, json={**body, "engine": "gpt"})
    assert bad.status_code == 400
    no_model = {k: v for k, v in body.items() if k != "model"}
    assert env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol, json=no_model).status_code == 400
    out = env.req("POST", f"/templates/{tpl['id']}/install", env.carol, json=body)
    made = {kind: {c["key"]: c["id"] for c in rows} for kind, rows in out["created"].items()}
    lead_id, dev_id = made["employees"]["e1"], made["employees"]["e2"]
    lead = env.req("GET", f"/employees/{lead_id}", env.carol)
    assert (lead["owner_id"], lead["engine"], lead["model"], lead["effort"]) == (env.carol["id"], "codex", "gpt-x", "low")
    assert lead["access_members"] == [] and lead["mcp_config"] == {} and "custom_args" not in lead
    assert [sk["id"] for sk in lead["skills"]] == [made["skills"]["s1"]]
    assert env.req("GET", f"/employees/{lead_id}/env", env.carol)["env"] == {"GITLAB_TOKEN": ""}
    skill = env.req("GET", f"/skills/{made['skills']['s1']}", env.carol)
    assert skill["content"].startswith("# Review") and skill["space_id"] == env.dst
    squad = env.req("GET", f"/squads/{made['squads']['q1']}", env.carol)
    assert (squad["name"], squad["leader_id"]) == ("Core team", lead_id)
    members = env.req("GET", f"/squads/{made['squads']['q1']}/members", env.carol)
    assert [(m["member_id"], m["role"]) for m in members] == [(lead_id, "leader"), (dev_id, "builder")]
    project = env.req("GET", f"/projects/{made['projects']['p1']}", env.carol)
    assert project["lead_id"] == lead_id and project["workflow_id"]
    flow = env.req("GET", f"/workflows/{project['workflow_id']}", env.carol)
    assert flow["space_id"] == env.dst and any(st["handler"].get("id") == dev_id for st in flow["steps"])
    ap = env.req("GET", f"/autopilots/{made['autopilots']['a1']}", env.carol)
    assert (ap["status"], ap["assignee_id"], ap["project_id"]) == ("paused", made["squads"]["q1"], project["id"])
    assert [t["kind"] for t in ap["triggers"]] == ["schedule"] and ap["subscribers"] == []
    with env.h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, made["goals"]["g1"])
        assert (goal.status, goal.proposer_id, goal.owner_id, goal.space_id) == (
            "planning", env.carol["id"], made["squads"]["q1"], env.dst)
        kr = s.scalars(select(tm.TeamGoalKeyResult).where(tm.TeamGoalKeyResult.goal_id == goal.id)).one()
        assert (kr.name, kr.target_value, kr.current_value) == ("coverage", 80, 40)
        assert s.get(tm.TeamTemplate, tpl["id"]).install_count == 1
        record = s.scalars(select(tm.TeamTemplateInstall)).one()
        assert (record.installed_by, record.engine, record.created_json["employees"]["e1"]) == (
            env.carol["id"], "codex", lead_id)
    types = {e["type"] for e in env.h.delivered if e["space_id"] == env.dst}
    assert {"employee:created", "skill:created", "squad:created", "project:created", "autopilot:created",
            "goal:created"} <= types
    # 新 AI 用户推给了归属节点
    assert {u["id"] for _n, u in env.h.pushed} >= {lead_id, dev_id}
    # 改名撞了 → 409，整笔回滚
    r = env.call("POST", f"/templates/{tpl['id']}/install", user=env.carol, json={**body, "renames": {"e1": "Dev"}})
    assert (r.status_code, r.json()["code"]) == (409, "template_name_taken")
    with env.h.ctx.session() as s:
        assert s.get(tm.TeamTemplate, tpl["id"]).install_count == 1
