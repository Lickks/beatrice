"""团队空间内置助手 Amadeus（ADR-0024 第 41 条）：按需建、一个空间一个、不能删、产品提示词、替谁干活用谁的权限。"""

from __future__ import annotations

import base64
import hashlib
from typing import Any

from awb_cp.team import beatrice
from awb_cp.team import models as tm
from awb_cp.team.beatrice import SYSTEM_KEY, compose_instructions
from awb_cp.team.core import ACTOR_EMPLOYEE, RunIdentity
from awb_cp.team.employees import backfill_beatrice_identity, backfill_beatrice_starters
from awb_cp.team.tools import _owner_role
from team_harness import TeamHarness

MODELS = {"models": [{"id": "m-other"}, {"id": "m-default", "default_effort": "high"}], "default_model": "m-default"}


def _harness() -> TeamHarness:
    return TeamHarness(node_handler=lambda _node, method, _params: MODELS if method == "team_models" else {"ok": True})


def _space(h: TeamHarness, owner: dict, *members: dict) -> str:
    r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"}, headers=owner["headers"])
    sid = r.json()["result"]["id"]
    for m in members:
        h.client.post(f"/team/v1/spaces/{sid}/members", json={"user_id": m["id"], "role": "member"},
                      headers=owner["headers"])
    return sid


def _enable(h: TeamHarness, user: dict, sid: str, **body: Any) -> Any:
    return h.client.post(f"/team/v1/spaces/{sid}/employees/beatrice",
                         json={"engine": "codex", "language": "zh", **body}, headers=user["headers"])


def test_enable_creates_one_per_space_owned_by_caller_and_cannot_be_deleted() -> None:
    h = _harness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice, bob)

    r = _enable(h, alice, sid)
    assert r.status_code == 200, r.text
    emp = r.json()["result"]
    assert emp["created"] is True and emp["system_key"] == SYSTEM_KEY and emp["name"] == "Amadeus"
    assert emp["owner_id"] == alice["id"] and emp["access"] == "space" and emp["engine"] == "codex"
    assert (emp["model"], emp["effort"]) == ("m-default", "high"), "没传模型时用所有者目录里的默认模型"
    assert emp["avatar"].startswith("data:image/webp;base64,") and emp["allow_manage_employees"] is True
    assert len(emp["starters"]) == 3 and emp["instructions"] == ""
    assert [u["id"] for _, u in h.pushed] == [emp["id"]]

    again = _enable(h, bob, sid, engine="claude").json()["result"]
    assert again["id"] == emp["id"] and again["created"] is False and again["owner_id"] == alice["id"]
    assert len(h.pushed) == 1, "已有就不再建、不再推投影"

    r = h.client.delete(f"/team/v1/employees/{emp['id']}", headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (409, "team_employee_builtin")
    assert _enable(h, alice, sid, language="fr").json()["code"] == "team_employee_language_invalid"


def test_starters_are_label_prompt_objects_and_legacy_string_rows_get_backfilled() -> None:
    h = _harness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _enable(h, alice, sid).json()["result"]
    assert all(set(s) == {"label", "prompt"} for s in emp["starters"]), "客户端按 {label, prompt} 读，不能是纯文本"

    with h.store._session() as session:  # noqa: SLF001
        session.get(tm.TeamEmployee, emp["id"]).starters_json = ["旧版本的开场建议"]
    backfill_beatrice_starters(h.ctx)
    with h.store._session() as session:  # noqa: SLF001
        assert session.get(tm.TeamEmployee, emp["id"]).starters_json == [{"label": "旧版本的开场建议", "prompt": "旧版本的开场建议"}]


def test_legacy_beatrice_row_is_renamed_and_reavatared_but_user_edits_are_kept(monkeypatch) -> None:
    h = _harness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp_id = _enable(h, alice, sid).json()["result"]["id"]
    old_avatar = b"old-beatrice-avatar-bytes"
    monkeypatch.setattr(beatrice, "LEGACY_AVATAR_SHA256", hashlib.sha256(old_avatar).hexdigest())
    legacy = "data:image/webp;base64," + base64.b64encode(old_avatar).decode()

    with h.store._session() as session:  # noqa: SLF001
        row = session.get(tm.TeamEmployee, emp_id)
        row.name, row.avatar = beatrice.LEGACY_NAME, legacy
    backfill_beatrice_identity(h.ctx)
    with h.store._session() as session:  # noqa: SLF001
        row = session.get(tm.TeamEmployee, emp_id)
        assert (row.name, row.avatar) == (beatrice.DEFAULT_NAME, beatrice.avatar())

    with h.store._session() as session:  # noqa: SLF001
        row = session.get(tm.TeamEmployee, emp_id)
        row.name, row.avatar = "小贝", legacy
    backfill_beatrice_identity(h.ctx)
    with h.store._session() as session:  # noqa: SLF001
        row = session.get(tm.TeamEmployee, emp_id)
        assert row.name == "小贝" and row.avatar == beatrice.avatar(), "用户改过的名字保留，旧头像照样换"


def test_product_prompt_uses_current_name_and_appends_space_notes() -> None:
    h = _harness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp_id = _enable(h, alice, sid).json()["result"]["id"]
    with h.store._session() as session:  # noqa: SLF001
        row = session.get(tm.TeamEmployee, emp_id)
        row.name, row.instructions = "小贝", "仓库都在 GitLab 的 team/ 组下"
        out = compose_instructions(row)
        assert out.startswith("You are 小贝, the built-in team assistant")
        assert out.rstrip().endswith("仓库都在 GitLab 的 team/ 组下") and "## Team space notes" in out
        row.system_key = None
        assert compose_instructions(row) == "仓库都在 GitLab 的 team/ 组下", "普通员工只带自己的说明"


def test_beatrice_acts_with_the_originators_permissions() -> None:
    h = _harness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice, bob)
    beatrice_id = _enable(h, alice, sid).json()["result"]["id"]
    other = h.client.post(f"/team/v1/spaces/{sid}/employees", json={"name": "Dev", "engine": "claude", "model": "m1"},
                          headers=alice["headers"]).json()["result"]["id"]

    def ident(emp_id: str, originator: str | None) -> RunIdentity:
        return RunIdentity(run_id="r1", employee_id=emp_id, space_id=sid, issue_id=None, chat_id="c1",
                           originator_user_id=originator, actor_type=ACTOR_EMPLOYEE)

    with h.store._session() as session:  # noqa: SLF001
        assert _owner_role(session, ident(beatrice_id, bob["id"])) == (bob["id"], "member")
        assert _owner_role(session, ident(beatrice_id, None))[0] == alice["id"], "没有真人发起时按所有者"
        assert _owner_role(session, ident(other, bob["id"]))[0] == alice["id"], "普通员工仍按所有者"


def test_beatrice_cannot_be_archived_and_survives_its_owner_leaving() -> None:
    h = _harness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice, bob)
    bea = _enable(h, bob, sid).json()["result"]  # bob 启用，所有者是 bob

    r = h.client.post(f"/team/v1/employees/{bea['id']}/archive", headers=bob["headers"])
    assert (r.status_code, r.json()["code"]) == (409, "team_employee_builtin")

    r = h.client.delete(f"/team/v1/spaces/{sid}/members/{bob['id']}", headers=alice["headers"])
    assert r.status_code == 200, r.text
    view = h.client.get(f"/team/v1/employees/{bea['id']}", headers=alice["headers"]).json()["result"]
    assert view["archived_at"] is None and view["owner_id"] == bob["id"], "所有者离开不该带走团队空间的 Amadeus"

    # 删团队空间不被它挡住：员工档案随空间清掉，AI 账号停用，管理端按普通 AI 账号删
    assert h.client.delete(f"/team/v1/spaces/{sid}", headers=alice["headers"]).status_code == 200
    with h.store._session() as session:  # noqa: SLF001
        assert session.get(tm.TeamEmployee, bea["id"]) is None
    assert h.store.get_user(bea["id"])["active"] is False
