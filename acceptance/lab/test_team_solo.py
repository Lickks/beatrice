"""Team · Solo 会话以用户本人身份操作团队空间：W-910 ~ W-917、W-1157（经工具给数字员工登记 SSH 主机）、W-1158（经工具管员工的其余能力）。

控制面这头（开关、令牌的签发和吊销）只经 /team/v1 验；工具入口只在节点回环上开放（`/internal/team`，
令牌在请求体里），所以要调工具的用例 docker exec 进节点容器去打回环，只在测试机上跑。
"""

from __future__ import annotations

import json
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import (TARGET_HOST, TARGET_PASSWORD, TARGET_USER, add_member, lab_model, new_employee, on_node,
                                 space_with_employees)
from test_team_spaces import new_space
from test_team_tools import NODE_PORT, TERMINAL, must, need_docker, new_issue, runs, team, team_space


def code_of(body: dict[str, Any]) -> str:
    err = body.get("error")
    return str(body.get("code") or (err.get("code") if isinstance(err, dict) else err) or "")


def issue_token(node: Node, session_id: str) -> str | None:
    return must(team("POST", "/me/solo-token", node, {"session_id": session_id}), "签令牌")["token"]


def set_toggle(node: Node, on: bool) -> None:
    assert must(team("PATCH", "/me", node, {"solo_team_tools": on}), "改开关")["solo_team_tools"] is on


@contextmanager
def solo_token(node: Node) -> Iterator[str]:
    """marcus 的一枚 Solo 会话令牌；收尾吊销。"""
    session_id = acc_name("solo")
    token = issue_token(node, session_id)
    assert token and token.startswith("tst_"), f"没签出令牌: {token!r}"
    try:
        yield token
    finally:
        must(team("DELETE", f"/me/solo-token/{session_id}", node), "吊销令牌")


def loopback(node_id: str, path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """从节点容器里打回环 /internal/team/<path>（令牌在请求体里），和 Solo 会话里的 MCP 进程走同一个入口。"""
    py = ("import sys,urllib.request,urllib.error\n"
          f"req=urllib.request.Request('http://127.0.0.1:{NODE_PORT}/internal/team/{path}',"
          "data=sys.stdin.read().encode(),headers={'Content-Type':'application/json'})\n"
          "try:\n r=urllib.request.urlopen(req,timeout=60);print(r.status);print(r.read().decode())\n"
          "except urllib.error.HTTPError as e:\n print(e.code);print(e.read().decode())\n")
    container = f"beatrice-{node_id.replace('_', '-')}"
    p = subprocess.run(["docker", "exec", "-i", container, "python3", "-c", py], input=json.dumps(body),
                       capture_output=True, text=True, timeout=90)
    status, _, rest = p.stdout.strip().partition("\n")
    assert status.isdigit(), f"节点回环调用失败: {p.stdout} {p.stderr}"
    return int(status), json.loads(rest or "{}")


def call(node_id: str, token: str, tool_name: str, **args: Any) -> tuple[int, dict[str, Any]]:
    return loopback(node_id, "tool", {"token": token, "name": tool_name, "args": args})


def listing(node_id: str, token: str, category: str | None = None) -> tuple[int, dict[str, Any]]:
    return loopback(node_id, "tools/list", {"token": token, "list": True, **({"category": category} if category else {})})


@pytest.mark.case("W-910")
def test_toggle_defaults_on_and_persists(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    assert must(team("GET", "/me", node), "读我")["solo_team_tools"] is True
    set_toggle(node, False)
    assert must(team("GET", "/me", acct.login()), "重新登录后读我")["solo_team_tools"] is False
    assert team("PATCH", "/me", node, {"solo_team_tools": "no"}).status == 400
    set_toggle(node, True)
    assert must(team("GET", "/me", node), "读我")["solo_team_tools"] is True


@pytest.mark.case("W-911")
@pytest.mark.weekly
def test_token_is_issued_when_enabled_even_without_a_space(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    acct = tmp_account()
    node = acct.login()
    node_id = str(node.login["node"]["id"])
    session_id = acc_name("solo")
    token = issue_token(node, session_id)
    assert token and token.startswith("tst_"), "没加入任何团队空间也该签出令牌"
    try:
        assert call(node_id, token, "space_list")[1]["result"]["spaces"] == []
        status, body = call(node_id, token, "issue_list")
        assert (status, code_of(body)) == (404, "team_space_not_found") and "space_create" in str(body), f"{body!r:.300}"
        status, body = call(node_id, token, "user_profile_get")
        assert status == 200 and body["result"]["id"] == acct.user_id, f"{status} {body!r:.300}"
        # 建第一个空间；同一枚令牌不重签，马上能用别的工具（不带 space，落在这个新空间）
        slug = acc_name("solo-first")
        status, body = call(node_id, token, "space_create", name=slug, slug=slug)
        assert status == 200, f"{status} {body!r:.300}"
        sid = body["result"]["id"]
        try:
            status, body = call(node_id, token, "issue_create", title=acc_name("first"))
            assert status == 200 and body["result"]["space_id"] == sid, f"{status} {body!r:.300}"
        finally:
            must(team("DELETE", f"/spaces/{sid}", node), "删 Solo 建的空间")
        second = issue_token(node, session_id)
        assert second and second != token, "同一会话重签应换新令牌"
        set_toggle(node, False)
        assert issue_token(node, acc_name("solo")) is None, "开关关了还在签令牌"
        set_toggle(node, True)
        assert issue_token(node, acc_name("solo"))
    finally:
        assert must(team("DELETE", "/me/solo-token", node), "吊销全部")["revoked"] is True


@pytest.mark.case("W-912")
@pytest.mark.weekly
def test_issue_created_through_tools_belongs_to_the_user(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    my_id = me.login["user"]["id"]
    with new_space(me) as sp, solo_token(me) as token:
        sid, title = sp["id"], acc_name("solo-issue")
        status, body = call(node_id, token, "space_list")
        assert status == 200 and sid in [s["id"] for s in body["result"]["spaces"]], f"{status} {body!r:.300}"
        status, body = call(node_id, token, "issue_create", space=sid, title=title)
        assert status == 200, f"{status} {body!r:.300}"
        got = must(team("GET", f"/issues/{body['result']['id']}", me), "读任务")
        assert (got["title"], got["creator_type"], got["creator_id"]) == (title, "member", my_id)
        status, body = call(node_id, token, "issue_comment_add", space=sid, issue_id=got["id"], content="acc-solo-comment")
        assert status == 200, f"{status} {body!r:.300}"
        comments = must(team("GET", f"/issues/{got['id']}/comments", me), "列评论")
        assert [(c["author_type"], c["author_id"]) for c in comments if "acc-solo-comment" in c["content"]] == [("member", my_id)]


@pytest.mark.case("W-913")
@pytest.mark.weekly
@pytest.mark.slow(600)
def test_assigning_to_an_employee_through_tools_starts_its_run(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with team_space(cp, me, "claude") as (sid, emp), solo_token(me) as token:
        status, body = call(node_id, token, "issue_create", space=sid, title=acc_name("solo-assign"),
                            assignee=emp["id"])
        assert status == 200, f"{status} {body!r:.300}"
        issue_id = body["result"]["id"]
        deadline = time.time() + 60
        while not runs(me, issue_id) and time.time() < deadline:
            time.sleep(2)
        assert runs(me, issue_id), "派给数字员工后没有起运行"
        # 收尾：不等它跑完，删空间会连同运行一起清掉
        assert runs(me, issue_id)[0]["status"] in ("queued", "running", *TERMINAL)


@pytest.mark.case("W-914")
@pytest.mark.weekly
def test_other_spaces_are_invisible_and_several_spaces_need_a_name(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    acct = tmp_account()
    outsider = acct.login()
    with new_space(me) as mine, new_space(me) as other:
        add_member(me, mine["id"], acct.user_id)
        add_member(me, other["id"], acct.user_id)
        foreign = new_issue(me, other["id"])
        session_id = acc_name("solo")
        token = issue_token(outsider, session_id)
        assert token
        try:
            status, body = call(node_id, token, "space_list")
            assert status == 200
            assert {mine["id"], other["id"]} <= {s["id"] for s in body["result"]["spaces"]}
            # 在两个团队空间里，不带 space 要返回清楚的错误，并列出可选空间
            status, body = call(node_id, token, "issue_list")
            assert status == 400 and code_of(body) == "SPACE_REQUIRED", f"{status} {body!r:.300}"
            # 把自己从另一个空间移出后，那个空间的任务就读不到了
            must(team("DELETE", f"/spaces/{other['id']}/members/{acct.user_id}", me), "移出成员")
            status, body = call(node_id, token, "space_list")
            assert other["id"] not in [s["id"] for s in body["result"]["spaces"]]
            status, body = call(node_id, token, "issue_get", space=mine["id"], issue_id=foreign["id"])
            assert status in (403, 404), f"跨空间读到了任务: {status} {body!r:.300}"
        finally:
            team("DELETE", f"/me/solo-token/{session_id}", outsider)


@pytest.mark.case("W-915")
@pytest.mark.weekly
def test_user_tools_match_the_ui_and_hide_run_context_ones(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        status, body = listing(node_id, token)
        assert status == 200, f"{status} {body!r:.300}"
        names = set()
        for cat in body["result"]["categories"]:
            status, body = listing(node_id, token, cat["name"])
            names |= {t["name"] for t in body["result"]["tools"]}
        # 用户在 Team 界面上能做的：任务、附件、员工（含环境变量）、小队、技能、自动化、仓库
        assert {"space_list", "issue_create", "issue_comment_add", "attachment_upload", "attachment_download",
                "employee_create", "employee_update", "employee_archive", "employee_env_get", "employee_env_set",
                "squad_create", "squad_member_set_role", "skill_create", "autopilot_create",
                "repo_list", "repo_add", "repo_remove", "repo_checkout"} <= names
        # 人在界面上也能做的：工作流、唤醒、视图、目标
        assert {"issue_wakeup_create", "view_list", "workflow_list", "goal_create"} <= names
        # 只有运行中的员工才用得上的：隐藏，调用当不存在
        assert not {n for n in names if n.startswith("chat_")}
        for hidden in ("chat_history", "squad_activity", "goal_submit"):
            assert hidden not in names, hidden
            status, body = call(node_id, token, hidden, space=sid)
            assert status == 404 and code_of(body) == "UNKNOWN_TOOL", f"{hidden}: {status} {body!r:.300}"
        # 开放的工具按用户本人的权限走：自己是空间 owner，建员工、读写环境变量都成立
        status, body = call(node_id, token, "employee_create", space=sid, name=acc_name("solo-emp"), engine="claude",
                            model=lab_model(me, sid, "claude"))
        assert status == 200, f"{status} {body!r:.300}"
        emp = body["result"]
        made.append(emp)  # 收尾由 space_with_employees 删账号和节点数据
        assert emp["owner_id"] == me.login["user"]["id"]
        status, body = call(node_id, token, "employee_env_set", space=sid, employee_id=emp["id"], env={"ACC_X": "1"})
        assert status == 200 and body["result"] == {"env": {"ACC_X": "1"}}, f"{status} {body!r:.300}"
        assert must(team("GET", f"/employees/{emp['id']}/env", me), "读环境变量") == {"env": {"ACC_X": "1"}}


@pytest.mark.case("W-917")
@pytest.mark.weekly
def test_attach_hands_state_file_to_the_operator(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    username = me.login["user"]["username"]
    root, session_id = f"/data/operators/{username}", acc_name("solo")
    state_dir = f"{root}/state/team/solo"
    with new_space(me), solo_token(me) as token:
        me.must("team_solo_attach", {"session_id": session_id, "token": token})
        try:
            owner = on_node(node_id, f"stat -c %U {root}/home")
            assert owner and owner != "root", f"operator 的 Linux 用户异常: {owner!r}"
            for path, mode in ((f"{root}/state/team", "700"), (state_dir, "700"), (f"{state_dir}/{session_id}.json", "600")):
                assert on_node(node_id, f"stat -c '%U %a' {path}") == f"{owner} {mode}", f"{path}: 属主或模式不对"
            # 以 operator 身份实际读一次：MCP 进程就是这个身份
            assert token in on_node(node_id, f"cat {state_dir}/{session_id}.json", user=owner), "operator 读不到状态文件"
            assert session_id in on_node(node_id, f"ls {state_dir}", user=owner), "operator 列不出状态目录"
        finally:
            me.must("team_solo_detach", {"session_id": session_id})
        assert on_node(node_id, f"test -e {state_dir}/{session_id}.json && echo left || echo gone") == "gone"


@pytest.mark.case("W-916")
@pytest.mark.weekly
def test_revoked_tokens_stop_working(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with new_space(me) as sp:
        sid, session_id = sp["id"], acc_name("solo")
        old = issue_token(me, session_id)
        assert old and call(node_id, old, "space_list")[0] == 200
        # 同一会话重签：旧令牌立即作废
        new = issue_token(me, session_id)
        assert new and call(node_id, old, "space_list")[0] == 403
        assert call(node_id, new, "space_list")[0] == 200
        # 会话关闭
        must(team("DELETE", f"/me/solo-token/{session_id}", me), "吊销")
        assert call(node_id, new, "space_list")[0] == 403
        # 开关关掉：已签出的令牌立即失效
        live = issue_token(me, acc_name("solo"))
        assert live and call(node_id, live, "space_list")[0] == 200
        try:
            set_toggle(me, False)
            assert call(node_id, live, "space_list")[0] == 403
        finally:
            set_toggle(me, True)
            must(team("DELETE", "/me/solo-token", me), "吊销全部")


@pytest.mark.case("W-1157")
def test_register_employee_ssh_host_through_tools(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    host_id = acc_name("sshhost")
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made)
        conn = {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password"}
        status, body = call(node_id, token, "employee_ssh_host_add", space=sid, employee_id=emp["id"], host_id=host_id,
                            **conn, secret="acc-wrong-password")
        assert status >= 400, f"密码错了也登记上了: {status} {body!r:.300}"
        status, body = call(node_id, token, "employee_ssh_host_add", space=sid, employee_id=emp["id"], host_id=host_id,
                            **conn, secret=TARGET_PASSWORD)
        assert status == 200, f"{status} {body!r:.300}"
        try:
            status, body = call(node_id, token, "employee_ssh_host_list", space=sid, employee_id=emp["id"])
            assert status == 200 and host_id in [h["id"] for h in body["result"]["hosts"]], f"{status} {body!r:.300}"
            assert TARGET_PASSWORD not in json.dumps(body), "列表把密码带出来了"
            assert host_id in [h["id"] for h in must(team("GET", f"/employees/{emp['id']}/ssh-hosts", me), "界面列主机")["hosts"]]
            assert host_id not in [h["id"] for h in me.must("ssh_host_list")["hosts"]], "主机落进了我自己的清单"
            status, body = call(node_id, token, "employee_ssh_host_test", space=sid, employee_id=emp["id"], host_id=host_id)
            assert status == 200, f"按已存凭证测连接失败: {status} {body!r:.300}"
            status, body = call(node_id, token, "employee_update", space=sid, employee_id=emp["id"], ssh_enabled=False)
            assert status == 200 and body["result"]["ssh_enabled"] is False, f"{status} {body!r:.300}"
            assert must(team("GET", f"/employees/{emp['id']}", me), "读员工")["ssh_enabled"] is False
        finally:
            status, body = call(node_id, token, "employee_ssh_host_remove", space=sid, employee_id=emp["id"], host_id=host_id)
            assert status == 200, f"删主机失败: {status} {body!r:.300}"
        assert host_id not in [h["id"] for h in must(team("GET", f"/employees/{emp['id']}/ssh-hosts", me), "列主机")["hosts"]]


@pytest.mark.case("W-1158")
def test_manage_employee_through_tools(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made)

        def ok(name: str, **args: Any) -> Any:
            status, body = call(node_id, token, name, space=sid, **args)
            assert status == 200, f"{name}: {status} {body!r:.300}"
            return body["result"]

        ok("employee_update", employee_id=emp["id"], engine="codex", model=lab_model(me, sid, "codex"),
           allow_manage_employees=True)
        got = must(team("GET", f"/employees/{emp['id']}", me), "读员工")
        assert (got["engine"], got["allow_manage_employees"]) == ("codex", True)
        ok("employee_own_mcp_set", employee=emp["id"], name="acc-mcp", config={"command": "acc-cmd", "env": {"T": "acc-secret"}})
        servers = ok("employee_own_mcp_list", employee=emp["id"])["servers"]
        assert [x["name"] for x in servers] == ["acc-mcp"] and "acc-secret" not in json.dumps(servers)
        ok("employee_own_mcp_remove", employee=emp["id"], name="acc-mcp")
        assert isinstance(ok("employee_local_mcp_list", employee=emp["id"])["servers"], list)
        assert isinstance(ok("employee_local_skill_list", employee_id=emp["id"])["skills"], list)
        assert ok("employee_quota", employee_id=emp["id"])["state"] != "unknown", "节点额度没取到"
        assert ok("employee_usage", employee_id=emp["id"], days=7)["days"] == 7
        fields = {r["field"] for r in ok("employee_revisions", employee_id=emp["id"])["revisions"]}
        assert {"engine", "allow_manage_employees", "mcp_config"} <= fields, fields
        assert ok("employee_cancel_runs", employee_id=emp["id"])["cancelled"] == 0
        assert ok("employee_disk_usage", employee_id=emp["id"])["bytes"] is not None
        assert ok("employee_delete", employee_id=emp["id"]) == {"id": emp["id"], "deleted": True}
        made.remove(emp)  # 节点上已经删了，收尾只删空间
        status, _body = call(node_id, token, "employee_get", space=sid, employee_id=emp["id"])
        assert status == 404
