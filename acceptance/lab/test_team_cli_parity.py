"""Team · 工具对齐 Multica CLI：W-950 ~ W-955、W-977。

用户本人（Solo 会话令牌）和数字员工（运行令牌）各验。工具入口只在节点回环上开放，所以要 docker exec 进节点容器去打，
只在测试机上跑。W-953 要让数字员工在节点上真起一次运行才有运行令牌（[双]：Claude、Codex 各跑）。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, new_employee, space_with_employees
from test_team_solo import call, code_of, issue_token, solo_token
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
