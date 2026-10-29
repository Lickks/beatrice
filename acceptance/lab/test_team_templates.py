"""Team · 追加 · 团队模板：W-145 ~ W-147。只经控制面 /team/v1 对外接口。

模板没有删除接口，用例发布的模板（acc- 前缀）一律在 finally 里撤回；装出来的数字员工记进 made，
随团队空间一起清掉（AI 账号由 space_with_employees 删）。
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, lab_model, must, new_employee, space_with_employees, team

SECRET = "acc-secret-value-do-not-copy"


def publish(node: Node, sid: str, **ids: Any) -> Any:
    return team("POST", f"/spaces/{sid}/templates", node, {"name": acc_name("tpl"), "description": "acc", **ids})


def withdraw(node: Node, tpl_id: str) -> None:
    must(team("POST", f"/templates/{tpl_id}/withdraw", node), "撤回模板")


def library(node: Node, mine: bool = False) -> list[str]:
    return [t["id"] for t in must(team("GET", "/templates" + ("?mine=1" if mine else ""), node), "列模板库")]


@pytest.mark.case("W-145")
def test_publish_preview_install_into_another_space(cp: Cp, me: Node) -> None:
    my_id = me.login["user"]["id"]
    with space_with_employees(cp, me) as (src, made_src), space_with_employees(cp, me) as (dst, made_dst):
        skill = must(team("POST", f"/spaces/{src}/skills", me, {"name": acc_name("skill"), "content": "# acc"}),
                     "建 skill")["id"]
        emp = new_employee(me, src, made_src, access="space", skill_ids=[skill], custom_env={"ACC_TOKEN": SECRET})
        squad = must(team("POST", f"/spaces/{src}/squads", me, {"name": acc_name("squad"), "leader_id": emp["id"]}),
                     "建小队")["id"]
        project = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        ap = must(team("POST", f"/spaces/{src}/autopilots", me, {
            "title": acc_name("ap"), "description": "验收用例，什么都不用做", "execution_mode": "create_issue",
            "assignee_type": "employee", "assignee_id": emp["id"], "project_id": project,
            "triggers": [{"kind": "schedule", "cron_expression": "0 9 1 1 *", "timezone": "Asia/Shanghai"}]}),
            "建自动化")["id"]
        goal = must(team("POST", f"/spaces/{src}/goals", me, {
            "title": acc_name("goal"), "description": "acc", "owner_type": "employee", "owner_id": emp["id"],
            "key_results": [{"name": "acc-kr", "comparator": "gte", "target_value": 1}]}), "建目标")["id"]
        # 目标空间里先有一个同名数字员工 → 预览撞名
        new_employee(me, dst, made_dst, name=emp["name"])

        tpl = must(publish(me, src, skill_ids=[skill], employee_ids=[emp["id"]], squad_ids=[squad],
                           project_ids=[project], autopilot_ids=[ap], goal_ids=[goal]), "发布模板")
        try:
            assert tpl["id"] in library(me)
            detail = must(team("GET", f"/templates/{tpl['id']}", me), "读模板")
            assert SECRET not in json.dumps(detail), "模板里带了环境变量的值"
            assert detail["content"]["employees"][0]["env_keys"] == ["ACC_TOKEN"]

            items = {i["key"]: i for i in must(team("POST", f"/templates/{tpl['id']}/preview", me,
                                                    {"space_id": dst}), "预览")["items"]}
            assert (items["e1"]["conflict"], items["e1"]["new_name"]) == (True, f"{emp['name']} (2)")
            assert {i["kind"] for i in items.values()} == {"skill", "employee", "squad", "project", "autopilot", "goal"}

            model = lab_model(me, dst, "claude")
            out = must(team("POST", f"/templates/{tpl['id']}/install", me,
                            {"space_id": dst, "engine": "claude", "model": model}), "安装模板")
            made_dst.extend(out["created"]["employees"])
            made = {kind: {c["key"]: c["id"] for c in rows} for kind, rows in out["created"].items()}

            new_emp = must(team("GET", f"/employees/{made['employees']['e1']}", me), "读新员工")
            assert (new_emp["space_id"], new_emp["name"], new_emp["owner_id"], new_emp["engine"], new_emp["model"]) == (
                dst, f"{emp['name']} (2)", my_id, "claude", model)
            assert must(team("GET", f"/employees/{new_emp['id']}/env", me), "读环境变量")["env"] == {"ACC_TOKEN": ""}
            assert [s["id"] for s in new_emp["skills"]] == [made["skills"]["s1"]]
            assert must(team("GET", f"/skills/{made['skills']['s1']}", me), "读 skill")["space_id"] == dst
            assert must(team("GET", f"/squads/{made['squads']['q1']}", me), "读小队")["leader_id"] == new_emp["id"]
            assert must(team("GET", f"/projects/{made['projects']['p1']}", me), "读项目")["space_id"] == dst
            new_ap = must(team("GET", f"/autopilots/{made['autopilots']['a1']}", me), "读自动化")
            assert (new_ap["status"], new_ap["assignee_id"], new_ap["project_id"]) == (
                "paused", new_emp["id"], made["projects"]["p1"])
            new_goal = must(team("GET", f"/goals/{made['goals']['g1']}", me), "读目标")
            assert (new_goal["status"], new_goal["proposer_id"], new_goal["owner_id"]) == (
                "planning", my_id, new_emp["id"])
            assert must(team("GET", f"/templates/{tpl['id']}", me), "读模板")["install_count"] == 1
        finally:
            withdraw(me, tpl["id"])


@pytest.mark.case("W-146")
def test_withdrawn_template_leaves_library(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (src, _made):
        project = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        tpl = must(publish(me, src, project_ids=[project]), "发布模板")
        try:
            assert tpl["id"] in library(me)
        finally:
            withdraw(me, tpl["id"])
        assert tpl["id"] not in library(me)
        mine = {t["id"]: t for t in must(team("GET", "/templates?mine=1", me), "列我的模板")}
        assert mine[tpl["id"]]["status"] == "withdrawn"
        r = team("POST", f"/templates/{tpl['id']}/preview", me, {"space_id": src})
        assert (r.status, r.code) == (404, "template_not_found"), r.body


@pytest.mark.case("W-147")
def test_member_cannot_publish_or_install(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (src, _a), space_with_employees(cp, me) as (dst, _b):
        add_member(me, src, acct.user_id)
        add_member(me, dst, acct.user_id)
        project = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        r = publish(member, src, project_ids=[project])
        assert (r.status, r.code) == (403, "team_admin_required"), r.body
        tpl = must(publish(me, src, project_ids=[project]), "发布模板")
        try:
            # 成员能在库里看到、能预览，但装不进自己只是成员的团队空间
            assert tpl["id"] in library(member)
            must(team("POST", f"/templates/{tpl['id']}/preview", member, {"space_id": dst}), "成员预览")
            r = team("POST", f"/templates/{tpl['id']}/install", member, {"space_id": dst, "engine": "claude", "model": "m"})
            assert (r.status, r.code) == (403, "team_admin_required"), r.body
            projects = must(team("GET", f"/spaces/{dst}/projects", me), "列项目")
            assert not [p for p in projects if p["title"] == tpl["content"]["projects"][0]["title"]]
        finally:
            withdraw(me, tpl["id"])
