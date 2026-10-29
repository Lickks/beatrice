"""Solo 会话以用户本人身份操作团队空间：令牌签发 / 吊销、空间选择、身份与权限、工具白名单、开关。"""

from __future__ import annotations

from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from test_team_tools import Env

SESSION = "solo-session-1"


class SoloEnv(Env):
    def solo_token(self, user: dict | None = None, session_id: str = SESSION) -> str | None:
        r = self.h.client.post("/team/v1/me/solo-token", json={"session_id": session_id},
                               headers=(user or self.alice)["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["token"]

    def list_tools(self, token: str, category: str | None = None) -> Any:
        r = self.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": category},
                               headers=self.h.default_node["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]


def test_solo_creates_issue_as_the_user_and_assignment_starts_employee_run() -> None:
    e = SoloEnv()
    token = e.solo_token()
    assert token and token.startswith("tst_")
    created = e.ok(token, "issue_create", {"title": "from solo", "assignee": "Eve"})
    assert (created["creator_type"], created["creator_id"]) == ("member", e.alice["id"])
    assert created["assignee_id"] == e.emp
    with e.h.ctx.session() as s:
        act = s.query(tm.TeamActivity).filter(tm.TeamActivity.issue_id == created["id"]).all()
        assert act and all(a.actor_type == "member" and a.actor_id == e.alice["id"] for a in act)
        assert s.query(tm.TeamRun).filter(tm.TeamRun.issue_id == created["id"]).count() == 1
    seen = e.h.client.get(f"/team/v1/issues/{created['id']}", headers=e.alice["headers"])
    assert seen.status_code == 200
    comment = e.ok(token, "issue_comment_add", {"issue_id": created["identifier"], "content": "hello"})
    assert (comment["author_type"], comment["author_id"]) == ("member", e.alice["id"])
    sub = e.ok(token, "issue_subscriber_add", {"issue_id": created["identifier"]})
    assert sub == {"subscribed": True}


def test_space_selection_and_listing() -> None:
    e = SoloEnv()
    second = e.new_space("Beta", "beta", "BET")
    token = e.solo_token()
    spaces = e.ok(token, "space_list")["spaces"]
    assert {s["id"] for s in spaces} == {e.space, second} and {s["role"] for s in spaces} == {"owner"}
    ambiguous = e.call(token, "issue_list")
    assert ambiguous.status_code == 400 and ambiguous.json()["code"] == "SPACE_REQUIRED"
    assert {s["slug"] for s in ambiguous.json()["data"]["spaces"]} == {"acme", "beta"}
    for ref in ("beta", "Beta", second, "BET"):
        made = e.ok(token, "issue_create", {"title": f"in {ref}", "space": ref})
        assert made["space_id"] == second
    assert e.call(token, "issue_list", {"space": "nope"}).status_code == 404


def test_other_users_spaces_are_invisible() -> None:
    e = SoloEnv()
    token = e.solo_token(e.bob)
    assert token is None  # bob 不在任何团队空间：不签
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.bob["id"], "role": "member"},
                        headers=e.alice["headers"])
    assert r.status_code in (200, 201), r.text
    token = e.solo_token(e.bob)
    secret_space = e.new_space("Secret", "secret", "SEC")
    ids = {s["id"] for s in e.ok(token, "space_list")["spaces"]}
    assert ids == {e.space}
    assert e.call(token, "issue_list", {"space": secret_space}).status_code == 404
    assert e.call(token, "issue_list", {"space": "secret"}).status_code == 404


def test_employee_only_tools_are_hidden_and_unknown() -> None:
    e = SoloEnv()
    token = e.solo_token()
    names = {t["name"] for cat in [c["name"] for c in e.list_tools(token)["categories"]]
             for t in e.list_tools(token, cat)["tools"]}
    assert "space_list" in names and "issue_create" in names
    for hidden in ("issue_wakeup_create", "goal_create", "chat_history", "repo_checkout", "skill_create",
                   "employee_create", "employee_update", "attachment_upload", "autopilot_create", "squad_delete"):
        assert hidden not in names
        r = e.call(token, hidden)
        assert r.status_code == 404 and r.json()["code"] == "UNKNOWN_TOOL", hidden
    issue_tool = next(t for t in e.list_tools(token, "issue")["tools"] if t["name"] == "issue_get")
    assert "space" in issue_tool["input_schema"]["properties"]
    space_list = next(t for t in e.list_tools(token, "space")["tools"] if t["name"] == "space_list")
    assert "space" not in space_list["input_schema"]["properties"]


def test_employee_run_never_sees_space_list_or_space_arg() -> None:
    e = SoloEnv()
    token, _ = e.token()
    assert e.call(token, "space_list").json()["code"] == "UNKNOWN_TOOL"
    r = e.call(token, "issue_list", {"space": e.space})
    assert r.status_code == 400 and r.json()["code"] == "INVALID_ARGS"


def test_reissue_and_revoke() -> None:
    e = SoloEnv()
    first = e.solo_token()
    second = e.solo_token()
    assert first != second
    assert e.call(first, "space_list").status_code == 403
    assert e.call(second, "space_list").status_code == 200
    other = e.solo_token(session_id="solo-session-2")
    assert e.call(second, "space_list").status_code == 200
    r = e.h.client.delete(f"/team/v1/me/solo-token/{SESSION}", headers=e.alice["headers"])
    assert r.status_code == 200
    assert e.call(second, "space_list").status_code == 403
    assert e.call(other, "space_list").status_code == 200
    e.h.client.delete("/team/v1/me/solo-token", headers=e.alice["headers"])
    assert e.call(other, "space_list").status_code == 403


def test_expired_token_is_rejected() -> None:
    e = SoloEnv()
    token = e.solo_token()
    with e.h.ctx.session() as s:
        s.query(tm.TeamSoloToken).update({"expires_at": "2000-01-01T00:00:00Z"})
    assert e.call(token, "space_list").status_code == 403
    assert e.list_tools  # 过期后 tools/list 同样拒绝
    r = e.h.client.post("/team/node/v1/tools/list", json={"token": token}, headers=e.h.default_node["headers"])
    assert r.status_code == 403


def test_toggle_off_revokes_and_blocks_new_tokens() -> None:
    e = SoloEnv()
    me = e.h.client.get("/team/v1/me", headers=e.alice["headers"]).json()["result"]
    assert me["solo_team_tools"] is True
    token = e.solo_token()
    r = e.h.client.patch("/team/v1/me", json={"solo_team_tools": False}, headers=e.alice["headers"])
    assert r.status_code == 200 and r.json()["result"]["solo_team_tools"] is False
    assert e.call(token, "space_list").status_code == 403
    assert e.solo_token() is None
    bad = e.h.client.patch("/team/v1/me", json={"solo_team_tools": "no"}, headers=e.alice["headers"])
    assert bad.status_code == 400
    e.h.client.patch("/team/v1/me", json={"solo_team_tools": True}, headers=e.alice["headers"])
    assert e.solo_token()


def test_solo_token_is_not_a_login_and_employee_token_is_not_solo() -> None:
    e = SoloEnv()
    token = e.solo_token()
    r = e.h.client.get("/team/v1/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401
    r = e.h.client.post("/team/node/v1/tool", json={"token": token, "name": "space_list", "args": {}})
    assert r.status_code in (401, 403)  # 没有节点凭证调不了


def test_member_permissions_follow_team_roles() -> None:
    e = SoloEnv()
    e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.bob["id"], "role": "member"},
                    headers=e.alice["headers"])
    token = e.solo_token(e.bob)
    denied = e.call(token, "property_create", {"name": "Sprint", "type": "text"})
    assert denied.status_code == 403 and denied.json()["code"] == "team_admin_required"
    owner_token = e.solo_token()
    assert e.call(owner_token, "property_create", {"name": "Sprint", "type": "text"}).status_code == 200
    made = e.ok(token, "issue_create", {"title": "by bob"})
    assert made["creator_id"] == e.bob["id"]
