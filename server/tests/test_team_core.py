"""Team 地基：鉴权、事件补漏、blob、数字员工不能登录。"""

from __future__ import annotations

from awb_cp.team import models as tm
from awb_cp.team.core import publish
from team_harness import TeamHarness


def _space(h: TeamHarness, owner: dict) -> str:
    with h.ctx.session() as session:
        session.add(tm.TeamSpace(id="tsp_1", name="S", slug="s", issue_prefix="S", settings_json={},
                                 created_by=owner["id"], created_at="t", updated_at="t"))
        session.add(tm.TeamMember(space_id="tsp_1", user_id=owner["id"], role="owner", created_at="t"))
    return "tsp_1"


def test_events_poll_filters_by_membership_and_personal() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    with h.ctx.session() as session:
        publish(session, "issue:created", {"n": 1}, space_id=space)
        publish(session, "inbox:new", {"n": 2}, space_id=space, user_id=bob["id"])
    a = h.client.get("/team/v1/events/poll?after=0", headers=alice["headers"]).json()["result"]
    b = h.client.get("/team/v1/events/poll?after=0", headers=bob["headers"]).json()["result"]
    assert [e["type"] for e in a["events"]] == ["issue:created"]
    assert [e["type"] for e in b["events"]] == ["inbox:new"]
    after = a["events"][0]["seq"]
    assert h.client.get(f"/team/v1/events/poll?after={after}", headers=alice["headers"]).json()["result"]["events"] == []


def test_auth_required_and_ai_user_rejected() -> None:
    h = TeamHarness()
    assert h.client.get("/team/v1/events/poll").status_code == 401
    ai = h.store.create_user(username="emp", password="x", kind="ai")
    h.store.assign_user(ai["id"], h.default_node["id"])
    r = h.client.get("/team/v1/events/poll", headers={"Authorization": f"Bearer {h.token_for(ai['id'])}"})
    assert r.status_code == 401
    assert h.store.authenticate_user("emp", "x") is None


def test_blob_roundtrip_member_only() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    r = h.client.post(f"/team/v1/spaces/{space}/blobs", content=b"hello",
                      headers={**alice["headers"], "X-Filename": "a%20b.txt", "Content-Type": "text/plain"})
    blob = r.json()["result"]
    assert blob["filename"] == "a b.txt" and blob["size_bytes"] == 5
    assert h.client.get(f"/team/v1/blobs/{blob['id']}", headers=alice["headers"]).content == b"hello"
    assert h.client.get(f"/team/v1/blobs/{blob['id']}", headers=bob["headers"]).status_code == 404
    node = h.default_node
    assert h.client.get(f"/team/node/v1/blobs/{blob['id']}", headers=node["headers"]).content == b"hello"
