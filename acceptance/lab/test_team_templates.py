"""Team · 追加 · 团队模板：W-145 ~ W-147、W-1019 ~ W-1022。W-1022 经节点回环调 Solo 会话的 template_* 工具，
其余只经控制面 /team/v1 对外接口。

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


def create_all(items: list[dict[str, Any]], engine: str, model: str, **over: Any) -> dict[str, Any]:
    """预览里的每一项都按建议名新建（数字员工用给的引擎、模型），``over`` 按 key 覆盖。"""
    out: dict[str, Any] = {}
    for it in items:
        choice: dict[str, Any] = {"action": "create", "name": it["new_name"]}
        if it["kind"] == "employee":
            choice.update(engine=engine, model=model, effort="")
        out[it["key"]] = over.get(it["key"], choice)
    return out


def preview(node: Node, tpl_id: str, sid: str) -> dict[str, Any]:
    return must(team("POST", f"/templates/{tpl_id}/preview", node, {"space_id": sid}), "预览")


def installs(node: Node, sid: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/spaces/{sid}/template-installs", node), "列安装记录")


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
        sections = {"description": "acc", "scope": "acc-scope", "constraints": "acc-constraints",
                    "done_when": "acc-done-when", "stop_if": "acc-stop-if"}
        goal = must(team("POST", f"/spaces/{src}/goals", me, {
            "title": acc_name("goal"), "owner_type": "employee", "owner_id": emp["id"], "token_budget": 1_000_000,
            **sections}), "建目标")["id"]
        # 目标空间里先有一个同名数字员工 → 预览撞名
        new_employee(me, dst, made_dst, name=emp["name"])

        tpl = must(publish(me, src, skill_ids=[skill], employee_ids=[emp["id"]], squad_ids=[squad],
                           project_ids=[project], autopilot_ids=[ap], goal_ids=[goal]), "发布模板")
        try:
            assert tpl["id"] in library(me)
            detail = must(team("GET", f"/templates/{tpl['id']}", me), "读模板")
            assert SECRET not in json.dumps(detail), "模板里带了环境变量的值"
            assert detail["content"]["employees"][0]["env_keys"] == ["ACC_TOKEN"]

            listed = preview(me, tpl["id"], dst)["items"]
            items = {i["key"]: i for i in listed}
            assert (items["e1"]["conflict"], items["e1"]["new_name"]) == (True, f"{emp['name']} (2)")
            assert {i["kind"] for i in items.values()} == {"skill", "employee", "squad", "project", "autopilot", "goal"}

            model = lab_model(me, dst, "claude")
            out = must(team("POST", f"/templates/{tpl['id']}/install", me,
                            {"space_id": dst, "items": create_all(listed, "claude", model)}), "安装模板")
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
            assert (new_goal["status"], new_goal["proposer_id"], new_goal["owner_id"], new_goal["token_budget"]) == (
                "running", my_id, new_emp["id"], 1_000_000)
            assert {k: new_goal[k] for k in sections} == sections, "模板没带上目标的五段"
            # 装好的目标等安装人看过再恢复：暂停在 installed，没有开过轮
            assert (new_goal["paused"], new_goal["pause_reason"], new_goal["iteration_count"]) == (
                True, "installed", 0), f"{new_goal!r:.400}"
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
            r = team("POST", f"/templates/{tpl['id']}/install", member, {"space_id": dst, "items": {}})
            assert (r.status, r.code) == (403, "team_admin_required"), r.body
            projects = must(team("GET", f"/spaces/{dst}/projects", me), "列项目")
            assert not [p for p in projects if p["title"] == tpl["content"]["projects"][0]["title"]]
        finally:
            withdraw(me, tpl["id"])


@pytest.mark.case("W-1019")
def test_install_picks_items_maps_onto_existing_and_fills_env(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (src, made_src), space_with_employees(cp, me) as (dst, made_dst):
        skill_name = acc_name("skill")
        skill = must(team("POST", f"/spaces/{src}/skills", me, {"name": skill_name, "content": "# acc"}), "建 skill")["id"]
        emp = new_employee(me, src, made_src, access="space", skill_ids=[skill], custom_env={"ACC_TOKEN": SECRET})
        squad = must(team("POST", f"/spaces/{src}/squads", me, {"name": acc_name("squad"), "leader_id": emp["id"]}),
                     "建小队")["id"]
        project = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        ap = must(team("POST", f"/spaces/{src}/autopilots", me, {
            "title": acc_name("ap"), "description": "验收用例，什么都不用做", "execution_mode": "create_issue",
            "assignee_type": "employee", "assignee_id": emp["id"], "project_id": project,
            "triggers": [{"kind": "schedule", "cron_expression": "0 9 1 1 *", "timezone": "Asia/Shanghai"}]}),
            "建自动化")["id"]
        # 乙里先有同名的 skill 和一名别的数字员工
        dst_skill = must(team("POST", f"/spaces/{dst}/skills", me, {"name": skill_name, "content": "# mine"}),
                         "乙建同名 skill")["id"]
        old_hand = new_employee(me, dst, made_dst)
        tpl = must(publish(me, src, skill_ids=[skill], employee_ids=[emp["id"]], squad_ids=[squad],
                           project_ids=[project], autopilot_ids=[ap]), "发布模板")
        try:
            pv = preview(me, tpl["id"], dst)
            items = {i["key"]: i for i in pv["items"]}
            assert items["s1"]["existing_id"] == dst_skill and items["q1"]["needs"] == ["e1"]
            assert items["e1"]["env_keys"] == ["ACC_TOKEN"]
            assert old_hand["id"] in [o["id"] for o in pv["existing"]["employee"]]
            model = lab_model(me, dst, "codex")
            # 小队要装、它的队长不装 → 拒绝
            bad = create_all(pv["items"], "codex", model, e1={"action": "skip"})
            r = team("POST", f"/templates/{tpl['id']}/install", me, {"space_id": dst, "items": bad})
            assert (r.status, r.code) == (400, "template_dependency_skipped"), r.body
            body = create_all(pv["items"], "codex", model, s1={"action": "use", "id": dst_skill}, p1={"action": "skip"})
            body["e1"]["env"] = {"ACC_TOKEN": "acc-filled"}
            out = must(team("POST", f"/templates/{tpl['id']}/install", me, {"space_id": dst, "items": body}), "安装")
            made_dst.extend(out["created"]["employees"])
            made = {kind: {c["key"]: c["id"] for c in rows} for kind, rows in out["created"].items()}
            assert made["skills"] == {} and made["projects"] == {}
            new_emp = must(team("GET", f"/employees/{made['employees']['e1']}", me), "读新员工")
            assert (new_emp["engine"], new_emp["model"]) == ("codex", model)
            assert [s["id"] for s in new_emp["skills"]] == [dst_skill]
            assert must(team("GET", f"/employees/{new_emp['id']}/env", me), "读环境变量")["env"] == {"ACC_TOKEN": "acc-filled"}
            skills = [s for s in must(team("GET", f"/spaces/{dst}/skills", me), "列乙的 skill") if s["name"] == skill_name]
            assert [s["id"] for s in skills] == [dst_skill]
            assert must(team("GET", f"/squads/{made['squads']['q1']}", me), "读小队")["leader_id"] == new_emp["id"]
            new_ap = must(team("GET", f"/autopilots/{made['autopilots']['a1']}", me), "读自动化")
            assert (new_ap["status"], new_ap["project_id"]) == ("paused", None)
            projects = must(team("GET", f"/spaces/{dst}/projects", me), "列乙的项目")
            assert not [p for p in projects if p["title"] == tpl["content"]["projects"][0]["title"]]
        finally:
            withdraw(me, tpl["id"])


@pytest.mark.case("W-1020")
def test_undo_install_removes_unused_and_keeps_used(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (src, made_src), space_with_employees(cp, me) as (dst, made_dst):
        emp = new_employee(me, src, made_src, access="space")
        project = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        ap = must(team("POST", f"/spaces/{src}/autopilots", me, {
            "title": acc_name("ap"), "description": "验收用例，什么都不用做", "execution_mode": "create_issue",
            "assignee_type": "employee", "assignee_id": emp["id"],
            "triggers": [{"kind": "schedule", "cron_expression": "0 9 1 1 *", "timezone": "Asia/Shanghai"}]}),
            "建自动化")["id"]
        tpl = must(publish(me, src, employee_ids=[emp["id"]], project_ids=[project], autopilot_ids=[ap]), "发布模板")
        gone: list[dict[str, Any]] = []
        try:
            model = lab_model(me, dst, "claude")
            out = must(team("POST", f"/templates/{tpl['id']}/install", me, {
                "space_id": dst, "items": create_all(preview(me, tpl["id"], dst)["items"], "claude", model)}), "安装")
            made_dst.extend(out["created"]["employees"])
            made = {kind: {c["key"]: c["id"] for c in rows} for kind, rows in out["created"].items()}
            # 项目里有了任务（没指派人）：撤销时留下
            must(team("POST", f"/spaces/{dst}/issues", me, {"title": acc_name("issue"), "project_id": made["projects"]["p1"]}),
                 "在装出来的项目里建任务")
            [rec] = [r for r in installs(me, dst) if r["id"] == out["install_id"]]
            assert (rec["status"], rec["template_version"]) == ("installed", 1) and all(i["present"] for i in rec["items"])
            res = must(team("POST", f"/template-installs/{out['install_id']}/undo", me), "撤销")
            # 撤销删员工时节点上已经清了，收尾只删控制面的 AI 账号
            gone.extend(e for e in out["created"]["employees"] if e in made_dst)
            for e in gone:
                made_dst.remove(e)
            assert [(k["kind"], k["id"], k["reason"]) for k in res["kept"]] == [("project", made["projects"]["p1"], "has_issues")]
            assert {(r["kind"], r["id"]) for r in res["removed"]} == {
                ("employee", made["employees"]["e1"]), ("autopilot", made["autopilots"]["a1"])}
            present = {i["kind"]: i["present"] for i in res["items"]}
            assert (res["status"], present) == ("undone", {"employee": False, "project": True, "autopilot": False})
            assert must(team("GET", f"/autopilots/{made['autopilots']['a1']}", me), "读自动化")["status"] == "archived"
            r = team("GET", f"/employees/{made['employees']['e1']}", me)
            assert r.status == 404, r.body
            r = team("POST", f"/template-installs/{out['install_id']}/undo", me)
            assert (r.status, r.code) == (409, "template_install_undone"), r.body
        finally:
            withdraw(me, tpl["id"])
            for e in gone:
                cp.admin("admin_operator_delete", {"name": e["username"]})


@pytest.mark.case("W-1021")
def test_publish_new_version_shows_up_in_install_records(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (src, _a), space_with_employees(cp, me) as (dst, _b):
        p1 = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        p2 = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        tpl = must(publish(me, src, project_ids=[p1]), "发布模板")
        try:
            assert tpl["version"] == 1
            out = must(team("POST", f"/templates/{tpl['id']}/install", me, {
                "space_id": dst, "items": create_all(preview(me, tpl["id"], dst)["items"], "claude", "unused")}), "安装")
            new_name = acc_name("tpl-v2")
            v2 = must(team("POST", f"/templates/{tpl['id']}/versions", me, {
                "name": new_name, "description": "v2", "project_ids": [p1, p2]}), "发布新版本")
            assert (v2["version"], v2["name"], v2["summary"]["projects"], v2["install_count"]) == (2, new_name, 2, 1)
            assert v2["source_ids"]["project_ids"] == [p1, p2]
            # 乙里已经装的那份不动，只是记录上看得到有新版本
            [rec] = [r for r in installs(me, dst) if r["id"] == out["install_id"]]
            assert (rec["template_version"], rec["latest_version"], rec["template_name"]) == (1, 2, new_name)
            assert [i["kind"] for i in rec["items"]] == ["project"]
            # 什么都不勾 → 拒绝，版本不变
            r = team("POST", f"/templates/{tpl['id']}/versions", me, {"name": new_name, "project_ids": []})
            assert (r.status, r.code) == (400, "template_empty"), r.body
            assert must(team("GET", f"/templates/{tpl['id']}", me), "读模板")["version"] == 2
        finally:
            withdraw(me, tpl["id"])


@pytest.mark.case("W-1022")
def test_solo_tools_list_install_and_undo_templates(cp: Cp, me: Node) -> None:
    from test_team_solo import call, solo_token
    from test_team_tools import need_docker

    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (src, made_src), space_with_employees(cp, me) as (dst, made_dst), \
            solo_token(me) as token:
        emp = new_employee(me, src, made_src, access="space")
        project = must(team("POST", f"/spaces/{src}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        tpl = must(publish(me, src, employee_ids=[emp["id"]], project_ids=[project]), "发布模板")
        gone: list[dict[str, Any]] = []
        try:
            status, body = call(node_id, token, "template_list")
            assert status == 200 and tpl["id"] in [t["id"] for t in body["result"]["templates"]], f"{status} {body!r:.300}"
            status, body = call(node_id, token, "template_preview", space=dst, template_id=tpl["id"])
            assert status == 200 and {i["key"] for i in body["result"]["items"]} == {"e1", "p1"}, f"{status} {body!r:.300}"
            name = acc_name("emp")
            status, body = call(node_id, token, "template_install", space=dst, template_id=tpl["id"], engine="claude",
                                model=lab_model(me, dst, "claude"), skip=["p1"], names={"e1": name})
            assert status == 200, f"{status} {body!r:.300}"
            created = body["result"]["created"]
            made_dst.extend(created["employees"])
            assert [c["name"] for c in created["employees"]] == [name] and created["projects"] == []
            new_emp = must(team("GET", f"/employees/{created['employees'][0]['id']}", me), "读新员工")
            assert (new_emp["space_id"], new_emp["owner_id"]) == (dst, me.login["user"]["id"])
            status, body = call(node_id, token, "template_installs_list", space=dst)
            assert status == 200, f"{status} {body!r:.300}"
            [rec] = [r for r in body["result"]["installs"] if r["template_id"] == tpl["id"]]
            status, body = call(node_id, token, "template_install_undo", space=dst, install_id=rec["id"])
            gone.extend(created["employees"])
            made_dst.remove(created["employees"][0])
            assert status == 200 and [r["name"] for r in body["result"]["removed"]] == [name], f"{status} {body!r:.300}"
        finally:
            withdraw(me, tpl["id"])
            for e in gone:
                cp.admin("admin_operator_delete", {"name": e["username"]})
