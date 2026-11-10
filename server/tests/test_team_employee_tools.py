"""数字员工经工具管员工：归档 / 恢复 / 改头像人人可用，新建 / 复制受「允许管理员工」开关控制。"""

from __future__ import annotations

import base64
from typing import Any

from awb_cp.team import models as tm
from test_team_tools import Env

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def _api_employee(e: Env, actor: dict, name: str, **body: Any) -> str:
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/employees", json={"name": name, "engine": "claude", "model": "m1", **body},
                        headers=actor["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["id"]


def _allow(e: Env, employee: str, on: bool = True, actor: dict | None = None) -> Any:
    return e.h.client.patch(f"/team/v1/employees/{employee}", json={"allow_manage_employees": on},
                            headers=(actor or e.alice)["headers"])


def _names(e: Env, token: str) -> set[str]:
    r = e.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": "employee"},
                        headers=e.h.default_node["headers"])
    return {t["name"] for t in r.json()["result"]["tools"]}


def _add_member(e: Env, user: dict) -> None:
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": user["id"], "role": "member"},
                        headers=e.alice["headers"])
    assert r.status_code == 200, r.text


def test_create_and_copy_hidden_until_switch_is_on() -> None:
    e = Env()
    token, _ = e.token()
    assert {"employee_archive", "employee_restore", "employee_avatar"} <= _names(e, token)
    assert not {"employee_create", "employee_copy"} & _names(e, token)
    for name, args in (("employee_create", {"name": "N", "engine": "claude", "model": "m1"}), ("employee_copy", {"employee_id": e.emp})):
        r = e.call(token, name, args)
        assert r.status_code == 404 and r.json()["code"] == "UNKNOWN_TOOL", r.text
        assert name not in r.json()["data"]["available"]
    assert _allow(e, e.emp).status_code == 200
    assert {"employee_create", "employee_copy"} <= _names(e, token)
    assert _allow(e, e.emp, False).status_code == 200
    assert not {"employee_create", "employee_copy"} & _names(e, token)


def test_only_space_admin_changes_the_switch() -> None:
    e = Env()
    bob = e.bob
    _add_member(e, bob)
    mine = _api_employee(e, bob, "Bobs")
    # 员工的所有者不是空间管理员：改不了；原样重交不算改
    r = _allow(e, mine, True, bob)
    assert r.status_code == 403 and r.json()["code"] == "team_employee_manage_employees_admin_only"
    assert _allow(e, mine, False, bob).status_code == 200
    r = _allow(e, mine, True)  # 空间 owner 可以改别人所有的员工
    assert r.status_code == 200 and r.json()["result"]["allow_manage_employees"] is True
    assert r.json()["result"]["is_space_admin"] is True
    revs = e.h.client.get(f"/team/v1/employees/{mine}/revisions", headers=e.alice["headers"]).json()["result"]
    assert [(x["field"], x["old"], x["new"]) for x in revs["revisions"]] == [("allow_manage_employees", False, True)]
    # 数字员工自己经 employee_update 也改不了
    token, _ = e.token(employee=mine)
    r = e.call(token, "employee_update", {"employee_id": mine, "allow_manage_employees": True})
    assert r.status_code == 400 and r.json()["code"] == "INVALID_ARGS"


def test_employee_changes_access_only_for_its_owners_employees() -> None:
    """照 Multica UpdateAgent：任务令牌按运行时所有者判，Access 只有员工的所有者能改；所有者是空间 owner 也改不了别人的。"""
    e = Env()
    bob = e.bob
    _add_member(e, bob)
    theirs = _api_employee(e, bob, "Bobs")
    token, _ = e.token(employee=theirs)  # 所有者是 bob
    assert e.ok(token, "employee_update", {"employee_id": theirs, "access": "space"})["access"] == "space"
    admin_token, _ = e.token()  # 所有者是空间 owner alice
    r = e.call(admin_token, "employee_update", {"employee_id": theirs, "access": "private"})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_access_owner_only", r.text
    assert e.ok(admin_token, "employee_update", {"employee_id": theirs, "access": "space"})["access"] == "space"  # 原样不算改


def test_create_tool_makes_private_employee_owned_by_my_owner() -> None:
    e = Env()
    assert _allow(e, e.emp).status_code == 200
    token, _ = e.token()
    before = len(e.h.pushed)
    made = e.ok(token, "employee_create", {"name": "Helper", "engine": "codex", "model": "gpt-x", "instructions": "do it",
                                           "conversation_starters": [{"label": "a", "prompt": "b"}],
                                           "max_concurrent_tasks": 2})
    assert (made["owner_id"], made["access"], made["engine"], made["max_concurrent"]) == (e.alice["id"], "private",
                                                                                          "codex", 2)
    assert made["allow_manage_employees"] is False and made["instructions"] == "do it"
    assert len(e.h.pushed) == before + 1 and e.h.pushed[-1][1]["id"] == made["id"]
    assert e.h.store.get_user(made["id"])["kind"] == "ai"
    assert e.call(token, "employee_create", {"name": "Helper", "engine": "claude", "model": "m1"}).json()["code"] == \
        "team_employee_name_taken"
    # 环境变量、MCP、Access 留给人
    for extra in ({"custom_env": {"A": "b"}}, {"mcp_config": {}}, {"access": "space"}):
        assert e.call(token, "employee_create", {"name": "X", "engine": "claude", "model": "m1", **extra}).status_code == 400
    # 新员工自己没开关，看不到新建
    t2, _ = e.token(employee=made["id"])
    assert "employee_create" not in _names(e, t2)


def test_copy_tool_copies_config_but_not_secrets() -> None:
    e = Env()
    src = _api_employee(e, e.alice, "Src", instructions="be nice", custom_env={"K": "v"}, mcp_config={"m": {"command": "x"}})
    assert _allow(e, e.emp).status_code == 200
    token, _ = e.token()
    copy = e.ok(token, "employee_copy", {"employee_id": src, "name": "Src2"})
    assert (copy["name"], copy["instructions"], copy["owner_id"]) == ("Src2", "be nice", e.alice["id"])
    assert copy["custom_env_count"] == 0 and not copy["mcp_config_redacted"] and copy["allow_manage_employees"] is False
    assert e.ok(token, "employee_copy", {"employee_id": "Src"})["name"] == "Src (copy)"
    # 复制者的所有者看不到的员工当不存在
    _add_member(e, e.bob)
    bobbot = _api_employee(e, e.bob, "BobBot")
    assert _allow(e, bobbot).status_code == 200
    t_bob, _ = e.token(employee=bobbot)
    assert e.call(t_bob, "employee_copy", {"employee_id": src}).status_code == 404  # alice 的私有员工
    assert e.ok(t_bob, "employee_copy", {"employee_id": e.emp})["owner_id"] == e.bob["id"]  # space 档可见


def test_archive_restore_follow_manage_permission() -> None:
    e = Env()
    _add_member(e, e.bob)
    bobbot = _api_employee(e, e.bob, "BobBot")
    t_bob, _ = e.token(employee=bobbot)
    # 所有者是普通成员：别人的员工管不了，自己名下的可以
    r = e.call(t_bob, "employee_archive", {"employee_id": e.emp})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_manage_forbidden"
    mine = _api_employee(e, e.bob, "BobSecond")
    assert e.ok(t_bob, "employee_archive", {"employee_id": "BobSecond"})["archived_at"]
    assert e.call(t_bob, "employee_archive", {"employee_id": mine}).json()["code"] == "team_employee_already_archived"
    assert e.ok(t_bob, "employee_restore", {"employee_id": mine})["archived_at"] is None
    assert e.call(t_bob, "employee_restore", {"employee_id": mine}).json()["code"] == "team_employee_not_archived"
    # 空间 owner 名下的员工能管空间里所有员工；归档会取消它的运行
    t_alice, _ = e.token()
    victim_run, _ = e.token(employee=bobbot)
    assert e.ok(t_alice, "employee_archive", {"employee_id": bobbot})["archived_at"]
    with e.h.ctx.session() as s:
        assert {r.status for r in s.query(tm.TeamRun).filter(tm.TeamRun.employee_id == bobbot)} == {"cancelled"}
    assert victim_run and e.ok(t_alice, "employee_restore", {"employee_id": bobbot})["archived_at"] is None


def test_avatar_from_image_bytes() -> None:
    e = Env()
    token, _ = e.token()
    b64 = base64.b64encode(PNG).decode()
    out = e.ok(token, "employee_avatar", {"employee_id": e.emp, "content_base64": b64})
    assert out["avatar"] == f"data:image/png;base64,{b64}"
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamEmployee, e.emp).avatar == out["avatar"]
    bad = {"employee_id": e.emp}
    assert e.call(token, "employee_avatar", {**bad, "content_base64": base64.b64encode(b"hello").decode()}) \
        .json()["code"] == "INVALID_ARGS"
    big = base64.b64encode(PNG + b"\x00" * (256 * 1024)).decode()
    assert e.call(token, "employee_avatar", {**bad, "content_base64": big}).json()["code"] == "TOO_LARGE"
    assert e.call(token, "employee_avatar", {**bad, "path": "a.png"}).json()["code"] == "INVALID_ARGS"
    assert e.call(token, "employee_avatar", bad).status_code == 400


def test_ssh_host_tools_manage_the_employees_own_hosts() -> None:
    """员工的 SSH 主机经工具增删改测：落到员工自己身上的 team_ssh_host_*，参数改名对齐节点，权限同 employee_update。"""
    e = Env()
    e.h.node_handler = lambda _n, method, _p: {"hosts": [{"id": "web"}]} if method.endswith("_list") else {"ok": True}
    token, _ = e.token()
    target = e.employee(e.space, "Ops")
    conn = {"host": "10.0.9.227", "port": 13002, "user": "dev", "auth": "password"}
    e.ok(token, "employee_ssh_host_add", {"employee_id": target, "host_id": "web", **conn, "secret": "pw"})
    e.ok(token, "employee_ssh_host_test", {"employee_id": target, "host_id": "web"})
    e.ok(token, "employee_ssh_host_update", {"employee_id": target, "host_id": "web", "new_host_id": "web2", **conn})
    assert e.ok(token, "employee_ssh_host_list", {"employee_id": "Ops"}) == {"hosts": [{"id": "web"}]}
    e.ok(token, "employee_ssh_host_remove", {"employee_id": target, "host_id": "web2"})
    calls = [(m, p) for _n, m, p in e.h.node_calls]
    assert [m for m, _p in calls] == ["team_ssh_host_add", "team_ssh_host_test", "team_ssh_host_update",
                                      "team_ssh_host_list", "team_ssh_host_remove"]
    assert calls[0][1] == {"id": "web", **conn, "secret": "pw", "user_id": target}
    assert calls[2][1] == {"id": "web", "new_id": "web2", **conn, "user_id": target}
    assert calls[4][1] == {"id": "web2", "user_id": target}

    # 所有者 bob 不能管 alice 的员工：节点一次都不调
    e.h.node_calls.clear()
    _add_member(e, e.bob)
    bobs_token, _ = e.token(employee=_api_employee(e, e.bob, "Bobs"))
    r = e.call(bobs_token, "employee_ssh_host_list", {"employee_id": target})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_manage_forbidden", r.text
    assert e.h.node_calls == []


def test_tool_switches_only_for_a_person() -> None:
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    token, _ = e.token()
    r = e.call(token, "employee_update", {"employee_id": e.emp, "ssh_enabled": False})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_switch_forbidden", r.text
    solo = e.solo_token()
    view = e.ok(solo, "employee_update", {"space": e.space, "employee_id": e.emp, "ssh_enabled": False,
                                          "docs_enabled": False, "memory_enabled": False})
    assert (view["ssh_enabled"], view["docs_enabled"], view["memory_enabled"]) == (False, False, False)
    names = {t["name"] for t in e.list_tools(solo, "employee")["tools"]}
    assert {"employee_ssh_host_list", "employee_ssh_host_add", "employee_ssh_host_test", "employee_ssh_host_update",
            "employee_ssh_host_remove"} <= names
