"""Team · 工具对齐 Multica CLI：W-950 ~ W-955、W-1156、W-977、W-1102 ~ W-1110。

用户本人（Solo 会话令牌）和数字员工（运行令牌）各验。工具入口只在节点回环上开放，所以要 docker exec 进节点容器去打，
只在测试机上跑。W-953 要让数字员工在节点上真起一次运行才有运行令牌（[双]：Claude、Codex 各跑）。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, new_employee, space_with_employees
from test_team_solo import call, code_of, issue_token, listing, loopback, solo_token
from test_team_tools import ENGINES, must, need_docker, new_issue, run_token, team, tool_via_node, wait_run


def ok(node_id: str, token: str, name: str, **args: Any) -> Any:
    status, body = call(node_id, token, name, **args)
    assert status == 200, f"{name}: {status} {body!r:.400}"
    return body["result"]


def refused(node_id: str, token: str, name: str, status: int, code: str, **args: Any) -> None:
    got, body = call(node_id, token, name, **args)
    assert (got, code_of(body)) == (status, code), f"{name}: {got} {body!r:.400}"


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
