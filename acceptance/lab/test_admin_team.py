"""管理端照顾 Team 模式：C-26 ~ C-30。只经 CP 的管理员 /rpc 与 /team/v1 对外接口驱动。"""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest

from lab import Cp, Node, acc_name, delete_operator
from test_team_employees import lab_model, must, new_employee, operators, team, view


def op_row(cp: Cp, user_id: str) -> dict[str, Any] | None:
    return next((u for u in operators(cp) if u["id"] == user_id), None)


def space_row(cp: Cp, sid: str) -> dict[str, Any] | None:
    return next((s for s in cp.must("admin_team_space_list")["spaces"] if s["id"] == sid), None)


@contextmanager
def space_with_emps(cp: Cp, owner: Node) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    """owner 建团队空间；用例往返回的列表里记员工。收尾用管理端删空间和 AI 账号，用例中途已删掉的跳过，删不掉就报错。"""
    slug = acc_name("team")
    sid = must(team("POST", "/spaces", owner, {"name": slug, "slug": slug}), "建团队空间")["id"]
    made: list[dict[str, Any]] = []
    try:
        yield sid, made
    finally:
        if space_row(cp, sid):
            cp.must("admin_team_space_delete", {"space_id": sid}, timeout=600)
        assert space_row(cp, sid) is None, "团队空间没删掉"
        for emp in made:
            if op_row(cp, emp["id"]):
                delete_operator(cp, emp["username"])
            assert op_row(cp, emp["id"]) is None, "数字员工的 AI 账号没删掉"


@pytest.mark.case("C-26")
def test_admin_sees_employee_space_and_owner(cp: Cp, me: Node) -> None:
    my_id = str(me.login["user"]["id"])
    my_name = next(u for u in operators(cp) if u["id"] == my_id)["display_name"]
    secret_instr, secret_env = acc_name("instr"), acc_name("envval")
    with space_with_emps(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, instructions=secret_instr, custom_env={"ACC_KEY": secret_env})
        space_name = must(team("GET", f"/spaces/{sid}", me), "读空间")["name"]

        e = op_row(cp, emp["id"])["employee"]
        assert (e["name"], e["space_id"], e["space_name"]) == (emp["name"], sid, space_name), e
        assert (e["owner_id"], e["owner_name"], e["owner_ok"], e["state"]) == (my_id, my_name, True, "active"), e

        team_info = op_row(cp, my_id)["team"]
        assert {s["id"]: s["role"] for s in team_info["spaces"]}.get(sid) == "owner", team_info
        assert emp["id"] in [x["id"] for x in team_info["employees"]], team_info

        row = space_row(cp, sid)
        assert row and row["name"] == space_name and row["employee_count"] == 1, row

        detail = cp.must("admin_team_space_get", {"space_id": sid})
        assert my_id in [m["user_id"] for m in detail["members"]], detail["members"]
        assert emp["id"] in [x["id"] for x in detail["employees"]], detail["employees"]
        raw = json.dumps(detail, ensure_ascii=False)
        assert secret_instr not in raw and secret_env not in raw, "空间详情泄露了员工的指令或环境变量正文"


@pytest.mark.case("C-27")
def test_admin_suspend_resume_delete_syncs_team(cp: Cp, me: Node) -> None:
    with space_with_emps(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "employee", "assignee_id": emp["id"]}), "建任务派给它")

        cp.must("admin_operator_suspend", {"name": emp["username"]})
        assert must(view(me, emp), "读员工")["archived_at"], "管理端停用后团队侧没归档"
        cp.must("admin_operator_resume", {"name": emp["username"]})
        assert not must(view(me, emp), "读员工")["archived_at"], "管理端恢复后团队侧仍是归档"

        cp.must("admin_operator_delete", {"name": emp["username"]}, timeout=600)
        assert view(me, emp).status == 404
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["assignee_id"] is None
        assert op_row(cp, emp["id"]) is None, "删除后管理端账号列表里还有它"


@pytest.mark.case("C-28")
def test_admin_cannot_reset_password_or_make_workspace_for_employee(cp: Cp, me: Node) -> None:
    with space_with_emps(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        r = cp.admin("admin_operator_reset_password", {"name": emp["username"]})
        assert not r.ok and r.code == "operator_is_ai", r.body
        r = cp.admin("admin_operator_node_workspace_create", {"name": emp["username"], "workspace_name": acc_name("ws")})
        assert not r.ok and r.code == "operator_is_ai", r.body
        assert not must(view(me, emp), "读员工")["archived_at"]
        assert op_row(cp, emp["id"])["employee"]["state"] == "active"


@pytest.mark.case("C-29")
def test_admin_rescues_space_when_sole_owner_leaves(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    boss = acct.login()
    my_id = str(me.login["user"]["id"])
    with space_with_emps(cp, boss) as (sid, made):
        # 临时号建员工时没有自己的模型分组：让 marcus 以成员身份进空间查一个可用模型
        must(team("POST", f"/spaces/{sid}/members", boss, {"user_id": my_id, "role": "member"}), "加 marcus 为成员")
        emp = new_employee(boss, sid, made, model=lab_model(me, sid, "claude"))

        r = cp.admin("admin_operator_delete", {"name": acct.username}, timeout=120)
        assert not r.ok and r.code in ("team_sole_owner", "team_owns_employees"), r.body
        assert op_row(cp, acct.user_id), "被拒的删除不该动账号"

        cp.must("admin_operator_suspend", {"name": acct.username})
        row = space_row(cp, sid)
        assert row["no_active_owner"] is True and row["stuck_employee_count"] == 1, row

        cp.must("admin_team_member_set", {"space_id": sid, "user_id": my_id, "role": "owner"})
        assert space_row(cp, sid)["no_active_owner"] is False

        cp.must("admin_team_employee_transfer", {"employee_id": emp["id"], "owner_id": my_id})
        assert space_row(cp, sid)["stuck_employee_count"] == 0

        cp.must("admin_operator_delete", {"name": acct.username}, timeout=120)
        assert op_row(cp, acct.user_id) is None
        members = cp.must("admin_team_space_get", {"space_id": sid})["members"]
        assert acct.user_id not in [m["user_id"] for m in members], members


@pytest.mark.case("C-30")
def test_admin_delete_space_leaves_orphan_account_to_clean(cp: Cp, me: Node) -> None:
    with space_with_emps(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        cp.must("admin_team_space_delete", {"space_id": sid}, timeout=600)
        assert space_row(cp, sid) is None
        row = op_row(cp, emp["id"])
        assert row and row["employee"] is None, row
        cp.must("admin_operator_delete", {"name": emp["username"]}, timeout=600)
        assert op_row(cp, emp["id"]) is None
