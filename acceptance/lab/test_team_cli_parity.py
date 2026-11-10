"""Team · 工具对齐 Multica CLI：W-950 ~ W-955、W-1156、W-977、W-1102 ~ W-1110。

用户本人（Solo 会话令牌）和数字员工（运行令牌）各验。工具入口只在节点回环上开放，所以要 docker exec 进节点容器去打，
只在测试机上跑。W-953 要让数字员工在节点上真起一次运行才有运行令牌（[双]：Claude、Codex 各跑）。
"""

from __future__ import annotations

import base64
import io
import zipfile
from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, new_employee, space_with_employees
from test_team_solo import call, code_of, issue_token, listing, loopback, solo_token
from test_team_spaces import new_space
from test_team_tools import ENGINES, must, need_docker, new_issue, run_token, team, tool_via_node, wait_run


def ok(node_id: str, token: str, name: str, **args: Any) -> Any:
    status, body = call(node_id, token, name, **args)
    assert status == 200, f"{name}: {status} {body!r:.400}"
    return body["result"]


def refused(node_id: str, token: str, name: str, status: int, code: str, **args: Any) -> None:
    got, body = call(node_id, token, name, **args)
    assert (got, code_of(body)) == (status, code), f"{name}: {got} {body!r:.400}"


@pytest.mark.case("W-950")
@pytest.mark.weekly
def test_solo_creates_updates_space_and_invites_member(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    acct = tmp_account()
    with solo_token(me) as token:
        slug = acc_name("solo-sp")
        made = ok(node_id, token, "space_create", name=slug, slug=slug)
        sid = made["id"]
        try:
            assert made["role"] == "owner" and sid in [s["id"] for s in ok(node_id, token, "space_list")["spaces"]]
            refused(node_id, token, "space_create", 409, "team_slug_taken", name=slug, slug=slug)
            ok(node_id, token, "space_update", space=sid, description="acc-solo-desc", context="acc-solo-ctx")
            got = must(team("GET", f"/spaces/{sid}", me), "读空间")
            assert (got["description"], got["context"]) == ("acc-solo-desc", "acc-solo-ctx")
            # 按账号名拉人（没有邮箱），默认 member，角色只认 member / admin
            invited = ok(node_id, token, "space_member_invite", space=sid, user=acct.username)
            assert (invited["user_id"], invited["role"]) == (acct.user_id, "member")
            refused(node_id, token, "space_member_invite", 409, "team_already_member", space=sid, user=acct.username)
            refused(node_id, token, "space_member_invite", 400, "INVALID_ARGS", space=sid, user=acct.username, role="owner")
            refused(node_id, token, "space_member_invite", 404, "team_user_not_found", space=sid, user=acc_name("nobody"))
            members = {m["user_id"]: m["role"] for m in must(team("GET", f"/spaces/{sid}/members", me), "列成员")}
            assert members[acct.user_id] == "member"
            # 刚被拉进来的普通成员签 Solo 令牌：能读不能改
            session_id = acc_name("solo")
            bob = issue_token(acct.login(), session_id)
            assert bob
            refused(node_id, bob, "space_update", 403, "team_admin_required", space=sid, name="acc-hacked")
            refused(node_id, bob, "space_member_invite", 403, "team_admin_required", space=sid, user=acct.username)
        finally:
            must(team("DELETE", f"/spaces/{sid}", me), "删 Solo 建的空间")


@pytest.mark.case("W-1156")
@pytest.mark.weekly
def test_solo_enables_amadeus_in_a_space_created_by_tool(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with solo_token(me) as token:
        slug = acc_name("solo-bea")
        sid = ok(node_id, token, "space_create", name=slug, slug=slug)["id"]
        try:
            names = {t["name"] for t in listing(node_id, token, "employee")[1]["result"]["tools"]}
            assert "employee_assistant_enable" in names, names
            assert must(team("GET", f"/spaces/{sid}/employees", me), "列员工") == [], "space_create 不带 Amadeus"
            made = ok(node_id, token, "employee_assistant_enable", space=sid, engine="codex", language="zh")
            assert made["created"] is True and made["name"] == "Amadeus" and made["system_key"] == "beatrice"
            assert made["owner_id"] == me.login["user"]["id"] and made["engine"] == "codex" and made["model"]
            listed = must(team("GET", f"/spaces/{sid}/employees", me), "列员工")
            assert [e["id"] for e in listed] == [made["id"]]
            again = ok(node_id, token, "employee_assistant_enable", space=sid, engine="claude", language="zh")
            assert (again["id"], again["created"], again["engine"]) == (made["id"], False, "codex")
            refused(node_id, token, "employee_assistant_enable", 400, "team_employee_invalid", space=sid,
                    engine="codex", language="zh", model=made["model"])
        finally:
            must(team("DELETE", f"/spaces/{sid}", me), "删 Solo 建的空间")


@pytest.mark.case("W-951")
@pytest.mark.weekly
def test_user_profile_tools_read_and_update_own_profile(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with solo_token(me) as token:
        before = ok(node_id, token, "user_profile_get")
        assert before["id"] == me.login["user"]["id"] and "solo_team_tools" not in before
        try:
            done = ok(node_id, token, "user_profile_update", profile_description="acc-profile", timezone="UTC")
            assert (done["profile_description"], done["timezone"]) == ("acc-profile", "UTC")
            assert must(team("GET", "/me", me), "读我")["profile_description"] == "acc-profile"
            refused(node_id, token, "user_profile_update", 400, "team_invalid_timezone", timezone="Mars/Base")
            refused(node_id, token, "user_profile_update", 400, "INVALID_ARGS")
            refused(node_id, token, "user_profile_update", 400, "INVALID_ARGS", solo_team_tools=False)
        finally:
            ok(node_id, token, "user_profile_update", profile_description=before["profile_description"],
               timezone=before["timezone"])


@pytest.mark.case("W-952")
@pytest.mark.weekly
def test_solo_manages_mcp_library_and_assignments(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made, access="space")
        name = acc_name("mcp")
        added = ok(node_id, token, "space_mcp_add", space=sid, name=name,
                   config={"command": "npx", "args": ["-y", "acc-fs"], "env": {"ACC_TOKEN": "s3cret"}})
        assert added["name"] == name and "s3cret" not in str(added), "配置库条目只写不回读"
        listed = ok(node_id, token, "space_mcp_list", space=sid)["servers"]
        assert [(s["name"], s["employee_count"]) for s in listed] == [(name, 0)] and "s3cret" not in str(listed)
        refused(node_id, token, "space_mcp_add", 409, "team_mcp_name_taken", space=sid, name=name, config={"command": "x"})
        ok(node_id, token, "employee_mcp_add", space=sid, employee=emp["id"], server=name)
        assert ok(node_id, token, "employee_mcp_disable", space=sid, employee=emp["id"], server=name)["servers"][0]["enabled"] is False
        assert ok(node_id, token, "employee_mcp_enable", space=sid, employee=emp["id"], server=name)["servers"][0]["enabled"] is True
        assert ok(node_id, token, "space_mcp_list", space=sid)["servers"][0]["employee_count"] == 1
        # 团队界面读到同一份
        ui = must(team("GET", f"/spaces/{sid}/mcp-servers", me), "界面读配置库")
        assert name in str(ui) and "s3cret" not in str(ui)
        assert ok(node_id, token, "employee_mcp_remove", space=sid, employee=emp["id"], server=name) == {"servers": []}
        assert ok(node_id, token, "space_mcp_remove", space=sid, server=name) == {"deleted": True}
        assert ok(node_id, token, "space_mcp_list", space=sid)["servers"] == []


@pytest.mark.case("W-953")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_space_writes_follow_owner_role_and_mcp_library_is_read_only(cp: Cp, me: Node, tmp_account, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    bob_acct, friend = tmp_account(), tmp_account()
    bob = bob_acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, bob_acct.user_id)
        sleep = ("First call the beatrice_team list_tools tool once. Then run the shell command `sleep 120` and wait "
                 "for it to finish. Then stop; do nothing else.")
        mine = new_employee(me, sid, made, engine=engine, access="space")
        theirs = new_employee(bob, sid, made, engine=engine, access="space")
        mine_issue = new_issue(me, sid, assignee_type="employee", assignee_id=mine["id"], description=sleep)
        theirs_issue = new_issue(me, sid, assignee_type="employee", assignee_id=theirs["id"], description=sleep)
        owner_token = run_token(node_id, mine["username"])
        member_token = run_token(node_id, theirs["username"])

        def tool(token: str, name: str, **args: Any) -> tuple[int, dict[str, Any]]:
            return tool_via_node(node_id, token, name, args)

        # 所有者是空间 owner 的员工：能改空间、能拉人（只认 member / admin）
        status, body = tool(owner_token, "space_member_invite", user=friend.username, role="admin")
        assert status == 200 and body["result"]["role"] == "admin", f"{status} {body!r:.300}"
        status, body = tool(owner_token, "space_member_invite", user=friend.username, role="owner")
        assert status == 400, f"{status} {body!r:.300}"
        status, body = tool(owner_token, "space_update", description="acc-by-employee")
        assert status == 200, f"{status} {body!r:.300}"
        # 所有者只是普通成员的员工：同样的写操作被拒
        status, body = tool(member_token, "space_update", description="acc-no")
        assert (status, code_of(body)) == (403, "team_admin_required"), f"{status} {body!r:.300}"
        status, body = tool(member_token, "space_member_invite", user=friend.username)
        assert (status, code_of(body)) == (403, "team_admin_required"), f"{status} {body!r:.300}"
        # MCP 配置库：员工只读，写入口不在它的工具清单里
        for token in (owner_token, member_token):
            assert tool(token, "space_mcp_list")[0] == 200
            for name, args in (("space_mcp_add", {"name": acc_name("mcp"), "config": {"command": "x"}}),
                               ("space_mcp_remove", {"server": "x"}),
                               ("employee_mcp_add", {"employee": mine["id"], "server": "x"})):
                status, body = tool(token, name, **args)
                assert (status, code_of(body)) == (404, "UNKNOWN_TOOL"), f"{name}: {status} {body!r:.300}"
        # 它自己那份 MCP：员工经 my_mcp_* 自己装、自己删，回显不带配置；所有者在详情里看到这一条（ADR-0024 第 10 条）
        own = acc_name("mcp")
        status, body = tool(owner_token, "my_mcp_set", name=own, config={"command": "echo", "env": {"ACC_T": "s3cret"}})
        assert status == 200 and [s["name"] for s in body["result"]["servers"]] == [own], f"{status} {body!r:.300}"
        assert "s3cret" not in repr(body)
        detail = must(team("GET", f"/employees/{mine['id']}", me), "读员工详情")
        assert own in (detail["mcp_config"] or {}).get("mcpServers", {}), f"{detail['mcp_config']!r:.300}"
        status, body = tool(owner_token, "my_mcp_remove", name=own)
        assert status == 200 and body["result"]["servers"] == [], f"{status} {body!r:.300}"
        status, body = tool(owner_token, "my_mcp_remove", name=own)
        assert (status, code_of(body)) == (404, "team_mcp_not_found"), f"{status} {body!r:.300}"
        members = {m["user_id"]: m["role"] for m in must(team("GET", f"/spaces/{sid}/members", me), "列成员")}
        assert members.get(friend.user_id) == "admin"
        wait_run(me, mine_issue["id"])
        wait_run(me, theirs_issue["id"])


@pytest.mark.case("W-954")
@pytest.mark.weekly
def test_solo_registers_lists_checks_out_and_removes_repo(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    url = f"https://example.com/acc/{acc_name('repo')}.git"
    with new_space(me) as sp, solo_token(me) as token:
        sid = sp["id"]
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
        ok(node_id, token, "repo_add", space=sid, project_id=project["id"], url=url, ref="main")
        listed = ok(node_id, token, "repo_list", space=sid)["repos"]
        assert [(r["url"], r["ref"]) for r in listed] == [(url, "main")]
        refused(node_id, token, "repo_add", 409, "team_resource_duplicate", space=sid, project_id=project["id"], url=url, ref="main")
        # 拉取由 Solo 会话里的 MCP 脚本做，控制面只回要拉的地址和 ref；没登记过的地址拒绝
        spec = ok(node_id, token, "repo_checkout", space=sid, url=url)
        assert spec["checkout"] == {"url": url, "ref": "main"}
        refused(node_id, token, "repo_checkout", 404, "team_resource_not_found", space=sid, url=url + ".other")
        assert ok(node_id, token, "repo_remove", space=sid, url=url) == {"deleted": 1}
        assert ok(node_id, token, "repo_list", space=sid)["repos"] == []


@pytest.mark.case("W-955")
@pytest.mark.weekly
def test_issue_reorder_metadata_get_and_list_filters(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with new_space(me) as sp, solo_token(me) as token:
        sid = sp["id"]
        one, two, three = (ok(node_id, token, "issue_create", space=sid, title=acc_name("ord"), status="todo")["identifier"]
                           for _ in range(3))

        def order() -> list[str]:
            return [i["identifier"] for i in ok(node_id, token, "issue_list", space=sid, status="todo")["issues"]]

        assert order() == [three, two, one]
        ok(node_id, token, "issue_reorder", space=sid, issue_id=three, bottom=True)
        assert order() == [two, one, three]
        ok(node_id, token, "issue_reorder", space=sid, issue_id=three, before=two)
        assert order() == [three, two, one]
        refused(node_id, token, "issue_reorder", 400, "INVALID_ARGS", space=sid, issue_id=one)
        # 元数据：get 读单个键，list 的 metadata 筛选按值精确匹配
        ok(node_id, token, "issue_metadata_set", space=sid, issue_id=one, key="acc_pr", value=7)
        got = ok(node_id, token, "issue_metadata_get", space=sid, issue_id=one, key="acc_pr")
        assert (got["value"], got["found"]) == (7, True)
        assert ok(node_id, token, "issue_metadata_get", space=sid, issue_id=two, key="acc_pr")["found"] is False
        hit = ok(node_id, token, "issue_list", space=sid, metadata=["acc_pr=7"])["issues"]
        assert [i["identifier"] for i in hit] == [one]
        # 技能标签单独一份，不混进任务标签
        label = acc_name("skl")
        ok(node_id, token, "label_create", space=sid, name=label, color="#112233", resource_type="skill")
        assert label not in [x["name"] for x in ok(node_id, token, "label_list", space=sid)["labels"]]
        assert label in [x["name"] for x in ok(node_id, token, "label_list", space=sid, resource_type="skill")["labels"]]


@pytest.mark.case("W-977")
def test_solo_member_writes_repos_and_only_owner_changes_access(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    bob_acct = tmp_account()
    bob = bob_acct.login()
    url = f"https://example.com/acc/{acc_name('repo')}.git"
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as owner_token:
        add_member(me, sid, bob_acct.user_id)
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
        theirs = new_employee(bob, sid, made, access="private")
        session_id = acc_name("solo")
        bob_token = issue_token(bob, session_id)
        assert bob_token
        try:
            # 仓库是项目资源，普通成员和在界面上一样能登记、删除
            ok(node_id, bob_token, "repo_add", space=sid, project_id=project["id"], url=url)
            assert ok(node_id, bob_token, "repo_remove", space=sid, url=url) == {"deleted": 1}
            # Access 只有员工的所有者能改（Multica UpdateAgent），空间 owner 能改别的字段但改不了 Access
            ok(node_id, bob_token, "employee_update", space=sid, employee_id=theirs["id"], access="space")
            assert must(team("GET", f"/employees/{theirs['id']}", me), "读员工")["access"] == "space"
            refused(node_id, owner_token, "employee_update", 403, "team_employee_access_owner_only",
                    space=sid, employee_id=theirs["id"], access="private")
            ok(node_id, owner_token, "employee_update", space=sid, employee_id=theirs["id"], description="acc-by-owner")
            got = must(team("GET", f"/employees/{theirs['id']}", me), "读员工")
            assert (got["access"], got["description"]) == ("space", "acc-by-owner")
        finally:
            must(team("DELETE", f"/me/solo-token/{session_id}", bob), "吊销令牌")


# ---------------------------------------------------------------------------
# 第二批：工作流、Solo 里的唤醒 / 视图 / 目标、按次重跑、同名任务、本地 Skill 包
# ---------------------------------------------------------------------------


@pytest.mark.case("W-1102")
@pytest.mark.weekly
def test_solo_workflow_tools_handoff_switch_project_and_delete(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made, access="space")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
        issue = new_issue(me, sid, project_id=project["id"], status="backlog")
        assert ok(node_id, token, "workflow_list", space=sid)["workflows"][0]["name"] == "Default"
        name = acc_name("wf")
        wf = ok(node_id, token, "workflow_create", space=sid, name=name, steps=[
            {"status_key": "todo"}, {"status_key": "in_progress", "handler": emp["id"], "instructions": "acc build"},
            {"status_key": "in_review"}, {"status_key": "done"}])
        steps = {s["status_key"]: s for s in wf["steps"]}
        assert steps["in_progress"]["handler"] == {"type": "employee", "id": emp["id"]}, wf["steps"]
        assert "backlog" not in steps
        assert ok(node_id, token, "workflow_get", space=sid, workflow=name)["id"] == wf["id"]
        after = ok(node_id, token, "workflow_handoff_set", space=sid, workflow=name, status_key="in_review",
                   handler=me.login["user"]["username"])
        steps = {s["status_key"]: s for s in after["steps"]}
        assert steps["in_review"]["handler"] == {"type": "member", "id": me.login["user"]["id"]}
        assert (steps["in_progress"]["handler"]["id"], steps["in_progress"]["instructions"]) == (emp["id"], "acc build")
        plan = ok(node_id, token, "project_workflow_set", space=sid, project=project["id"], workflow=name, dry_run=True)
        assert [r["status_key"] for r in plan["plan"]["required"]] == ["backlog"], plan
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["status"] == "backlog"
        refused(node_id, token, "project_workflow_set", 409, "workflow_status_mapping_required", space=sid,
                project=project["id"], workflow=name)
        done = ok(node_id, token, "project_workflow_set", space=sid, project=project["id"], workflow=name,
                  status_mapping={"backlog": "todo"})
        assert done["updated_issues"] == 1
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["status"] == "todo"
        assert ok(node_id, token, "project_workflow_get", space=sid, project=project["id"])["workflow"]["id"] == wf["id"]
        refused(node_id, token, "workflow_delete", 409, "workflow_in_use", space=sid, workflow=name)
        ok(node_id, token, "project_workflow_set", space=sid, project=project["id"], workflow="default")
        assert ok(node_id, token, "workflow_delete", space=sid, workflow=name) == {"deleted": True}


@pytest.mark.case("W-1103")
@pytest.mark.weekly
def test_member_workflow_writes_follow_their_role(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    bob_acct = tmp_account()
    bob = bob_acct.login()
    with new_space(me) as sp, solo_token(me) as owner_token:
        sid = sp["id"]
        add_member(me, sid, bob_acct.user_id)
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
        owned = acc_name("wf")
        ok(node_id, owner_token, "workflow_create", space=sid, name=owned, steps=[{"status_key": "todo"}])
        session_id = acc_name("solo")
        bob_token = issue_token(bob, session_id)
        assert bob_token
        try:
            refused(node_id, bob_token, "workflow_update", 403, "workflow_owner_required", space=sid, workflow=owned,
                    description="acc-no")
            refused(node_id, bob_token, "project_workflow_set", 403, "team_admin_required", space=sid,
                    project=project["id"], workflow=owned)
            refused(node_id, bob_token, "workflow_create", 403, "status_create_forbidden", space=sid,
                    name=acc_name("wf"), steps=[{"new_status": {"name": acc_name("st")}}])
            mine = acc_name("wf")
            made = ok(node_id, bob_token, "workflow_create", space=sid, name=mine, steps=[{"status_key": "in_review"}])
            assert made["owner_id"] == bob_acct.user_id
            assert ok(node_id, bob_token, "workflow_update", space=sid, workflow=mine,
                      description="acc-mine")["description"] == "acc-mine"
        finally:
            must(team("DELETE", f"/me/solo-token/{session_id}", bob), "吊销令牌")


@pytest.mark.case("W-1104")
@pytest.mark.weekly
def test_solo_wakeups_and_saved_views(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made, access="space")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], status="backlog")
        rule = ok(node_id, token, "issue_wakeup_create", space=sid, issue_id=issue["identifier"],
                  instruction="acc check back", kind="at", after="1h")
        assert rule["employee_id"] == emp["id"]
        listed = ok(node_id, token, "issue_wakeup_list", space=sid, issue_id=issue["identifier"])
        assert [(w["id"], w["created_by"]) for w in listed] == [(rule["id"], me.login["user"]["id"])], listed
        ok(node_id, token, "issue_wakeup_delete", space=sid, issue_id=issue["identifier"], wakeup_id=rule["id"])
        assert ok(node_id, token, "issue_wakeup_list", space=sid, issue_id=issue["identifier"]) == []
        view_name = acc_name("view")
        must(team("POST", f"/spaces/{sid}/issue-views", me, {"name": view_name, "shared": True, "config": {}}), "存视图")
        assert view_name in [v["name"] for v in ok(node_id, token, "view_list", space=sid)]
        shown = ok(node_id, token, "view_issues", space=sid, view=view_name)["issues"]
        assert issue["id"] in [i["id"] for i in shown]


@pytest.mark.case("W-1105")
@pytest.mark.weekly
def test_solo_reruns_one_cancelled_run(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made, access="space")
        issue = ok(node_id, token, "issue_create", space=sid, title=acc_name("rerun"), assignee=emp["id"],
                   description="Reply OK and stop.")
        first = ok(node_id, token, "issue_runs", space=sid, issue_id=issue["identifier"])["runs"][0]["id"]
        ok(node_id, token, "issue_cancel_task", space=sid, run_id=first)
        again = ok(node_id, token, "issue_rerun_task", space=sid, run_id=first)
        try:
            got = must(team("GET", f"/runs/{again['run_id']}", me), "读新运行")
            assert (got["rerun_of_run_id"], got["employee_id"]) == (first, emp["id"]), got
            assert ok(node_id, token, "issue_rerun_task", space=sid, run_id=first)["status"] == "coalesced"
            refused(node_id, token, "issue_rerun_task", 400, "team_run_not_retryable", space=sid, run_id=again["run_id"])
        finally:
            ok(node_id, token, "issue_cancel_task", space=sid, run_id=again["run_id"])


@pytest.mark.case("W-1106")
def test_duplicate_title_is_refused_until_allowed_or_finished(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
        title = acc_name("同名 X")

        def create(t: str, **body: Any) -> Any:
            return team("POST", f"/spaces/{sid}/issues", me, {"title": t, "project_id": project["id"], **body})

        first = must(create(title), "建第一条")
        r = create("  " + title.upper().replace(" ", "   ") + " ")
        assert (r.status, r.body.get("code")) == (409, "active_duplicate_issue"), f"{r.status} {r.body!r:.300}"
        dup = r.body["data"]["issue"]
        assert (dup["identifier"], dup["title"]) == (first["identifier"], title)
        must(create(title, allow_duplicate=True), "放行再建")
        must(create(title, parent_id=first["id"]), "换父任务建同名")
        for i in must(team("GET", f"/spaces/{sid}/issues?project={project['id']}", me), "列任务")["issues"]:
            if i["title"] == title and not i["parent_id"]:
                must(team("PATCH", f"/issues/{i['id']}", me, {"status": "done"}), "标完成")
        must(create(title), "都结束后再建")


@pytest.mark.case("W-1107")
@pytest.mark.weekly
def test_solo_issue_create_refuses_duplicate_title(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with new_space(me) as sp, solo_token(me) as token:
        sid = sp["id"]
        title = acc_name("同名 Y")
        first = ok(node_id, token, "issue_create", space=sid, title=title)
        status, body = call(node_id, token, "issue_create", space=sid, title=title.lower())
        assert (status, code_of(body)) == (409, "active_duplicate_issue"), f"{status} {body!r:.300}"
        assert body["data"]["issue"]["identifier"] == first["identifier"]
        ok(node_id, token, "issue_create", space=sid, title=title, allow_duplicate=True)


def _skill_zip(name: str) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{name}/SKILL.md", f"---\nname: {name}\ndescription: acc zipped\n---\nbody\n")
        zf.writestr(f"{name}/scripts/run.sh", "echo hi\n")
    return base64.b64encode(buf.getvalue()).decode("ascii")


@pytest.mark.case("W-1108")
@pytest.mark.weekly
def test_solo_imports_skill_from_local_archive(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with new_space(me) as sp, solo_token(me) as token:
        sid = sp["id"]
        name = acc_name("zip-skill")
        ok(node_id, token, "skill_import", space=sid, content_base64=_skill_zip(name), filename=f"{name}.zip")
        skill = ok(node_id, token, "skill_get", space=sid, skill_id=name)
        assert [f["path"] for f in skill["files"]] == ["scripts/run.sh"], skill["files"]
        refused(node_id, token, "skill_import", 400, "INVALID_ARGS", space=sid)
        refused(node_id, token, "skill_import", 400, "INVALID_ARGS", space=sid, url="https://github.com/acc/x",
                content_base64=_skill_zip(acc_name("zip-skill")))
        status, body = call(node_id, token, "skill_import", space=sid,
                            content_base64=base64.b64encode(b"not a zip").decode())
        assert status == 400, f"{status} {body!r:.300}"


@pytest.mark.case("W-1109")
@pytest.mark.weekly
def test_solo_creates_pauses_and_closes_goals(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    hold = "Acceptance test fixture: do nothing in any iteration, never call goal_submit or goal_stop, end the run."
    done_when = "The proposer has commented exactly `acc-done` on this goal."
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made, access="space")
        refused(node_id, token, "goal_create", 400, "INVALID_ARGS", space=sid, title=acc_name("goal"),
                owner=emp["id"], token_budget=1000, description=hold)
        refused(node_id, token, "goal_create", 400, "team_goal_done_when_required", space=sid, title=acc_name("goal"),
                owner=emp["id"], token_budget=1000, description=hold, done_when="  ")
        goal = ok(node_id, token, "goal_create", space=sid, title=acc_name("goal"), owner=emp["id"], token_budget=1000,
                  description=hold, done_when=done_when, stop_if="acc-stop-if")
        assert (goal["status"], goal["proposer_id"], goal["done_when"], goal["stop_if"]) == (
            "running", me.login["user"]["id"], done_when, "acc-stop-if")
        try:
            assert goal["id"] in [g["id"] for g in ok(node_id, token, "goal_list", space=sid)["goals"]]
            assert ok(node_id, token, "goal_get", space=sid, goal_id=goal["id"])["id"] == goal["id"]
            note = ok(node_id, token, "goal_comment", space=sid, goal_id=goal["id"], content="acc go")
            assert (note["author_type"], note["author_id"]) == ("member", me.login["user"]["id"])
            paused = ok(node_id, token, "goal_pause", space=sid, goal_id=goal["id"])
            assert (paused["paused"], paused["pause_reason"]) == (True, "manual"), paused
            assert ok(node_id, token, "goal_resume", space=sid, goal_id=goal["id"])["paused"] is False
            # 达成只由评估判（ADR-0042）
            refused(node_id, token, "goal_achieve", 404, "UNKNOWN_TOOL", space=sid, goal_id=goal["id"])
            assert ok(node_id, token, "goal_cancel", space=sid, goal_id=goal["id"])["status"] == "cancelled"
            status, body = call(node_id, token, "goal_reopen", space=sid, goal_id=goal["id"])
            assert status == 409, f"{status} {body!r:.300}"
            # 判据那一套的工具没了
            for gone in ("goal_confirm_verifier", "goal_verifier_propose", "goal_checks_run"):
                refused(node_id, token, gone, 404, "UNKNOWN_TOOL", space=sid, goal_id=goal["id"])
        finally:
            for row in ok(node_id, token, "goal_list", space=sid)["goals"]:
                must(team("DELETE", f"/goals/{row['id']}", me), "删目标")


@pytest.mark.case("W-1110")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_cannot_create_or_close_goals(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as solo:
        sleep = ("First call the beatrice_team list_tools tool once. Then run the shell command `sleep 120` and wait "
                 "for it to finish. Then stop; do nothing else.")
        emp = new_employee(me, sid, made, engine=engine, access="space")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=sleep)
        token = run_token(node_id, emp["username"])
        goal = ok(node_id, solo, "goal_create", space=sid, title=acc_name("goal"), owner=emp["id"], token_budget=10,
                  done_when="acc: the proposer comments `acc-done`")
        try:
            status, body = loopback(node_id, "tools/list", {"token": token, "list": True, "category": "goal"})
            assert status == 200, f"{status} {body!r:.300}"
            names = {t["name"] for t in body["result"]["tools"]}
            assert not names & {"goal_create", "goal_achieve", "goal_cancel", "goal_evaluation_report"}, names
            for name, args in (("goal_create", {"title": acc_name("goal"), "owner": emp["id"], "token_budget": 10,
                                                "done_when": "acc"}),
                               ("goal_achieve", {"goal_id": goal["id"]})):
                status, body = tool_via_node(node_id, token, name, args)
                assert (status, code_of(body)) == (404, "UNKNOWN_TOOL"), f"{name}: {status} {body!r:.300}"
        finally:
            must(team("DELETE", f"/goals/{goal['id']}", me), "删目标")
        wait_run(me, issue["id"])
