"""Team · 团队空间与成员：W-01 ~ W-04、W-730。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest

from lab import CP_URL, Node, Resp, acc_name, http


def team(method: str, path: str, node: Node, body: Any = None) -> Resp:
    return http(method, f"{CP_URL}/team/v1{path}", json_body=body, token=node.token)


def events(node: Node) -> list[dict[str, Any]]:
    """这个人收得到的全部事件：翻完所有页（事件留 3 天，lab 上第一页装不下最近的）。"""
    out: list[dict[str, Any]] = []
    after = 0
    while True:
        r = team("GET", f"/events/poll?after={after}", node)
        assert r.ok, r.body
        page = r.result["events"]
        if not page:
            return out
        out += page
        after = page[-1]["seq"]


@contextmanager
def new_space(owner: Node) -> Iterator[dict[str, Any]]:
    slug = acc_name("team")
    r = team("POST", "/spaces", owner, {"name": slug, "slug": slug})
    assert r.ok, f"建团队空间失败: {r.status} {r.body!r:.300}"
    try:
        yield r.result
    finally:
        r = team("DELETE", f"/spaces/{r.result['id']}", owner)
        assert r.ok, f"删团队空间失败: {r.status} {r.body!r:.300}"


@pytest.mark.case("W-01")
def test_create_space_creator_is_owner(me: Node) -> None:
    with new_space(me) as space:
        sid, slug = space["id"], space["slug"]
        assert space["role"] == "owner"
        assert space["issue_prefix"] == "ACCT"  # slug acc-team-xxxx 的字母数字取前 4 位
        listed = {s["id"]: s["role"] for s in team("GET", "/spaces", me).result}
        assert listed.get(sid) == "owner"
        members = team("GET", f"/spaces/{sid}/members", me).result
        assert [m["role"] for m in members] == ["owner"]
        again = team("POST", "/spaces", me, {"name": slug, "slug": slug})
        assert again.status == 409
    assert sid not in {s["id"] for s in team("GET", "/spaces", me).result}
    assert team("GET", f"/spaces/{sid}", me).status == 404


@pytest.mark.case("W-02")
def test_outsider_sees_nothing(me: Node, tmp_account) -> None:
    other = tmp_account().login()
    with new_space(me) as space:
        sid = space["id"]
        assert sid not in {s["id"] for s in team("GET", "/spaces", other).result}
        assert team("GET", f"/spaces/{sid}", other).status == 404
        assert team("GET", f"/spaces/{sid}/members", other).status == 404
        assert team("PATCH", f"/spaces/{sid}", other, {"name": "x"}).status == 404
        assert team("DELETE", f"/spaces/{sid}", other).status == 404
        assert team("GET", f"/spaces/{sid}", me).result["name"] == space["name"]


@pytest.mark.case("W-03")
def test_members_roles_and_last_owner(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        found = team("GET", f"/spaces/{sid}/candidates?q={acct.username}", me).result
        assert [c["user_id"] for c in found] == [acct.user_id]
        assert team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}).ok
        assert {s["id"]: s["role"] for s in team("GET", "/spaces", other).result}.get(sid) == "member"
        # member 不能改设置、不能加人
        assert team("PATCH", f"/spaces/{sid}", other, {"name": "x"}).status == 403
        assert team("POST", f"/spaces/{sid}/members", other, {"user_id": acct.user_id}).status == 403
        # 唯一的 owner 不能降级、不能离开
        my_id = next(m["user_id"] for m in team("GET", f"/spaces/{sid}/members", me).result if m["role"] == "owner")
        assert team("PATCH", f"/spaces/{sid}/members/{my_id}", me, {"role": "admin"}).status == 400
        assert team("POST", f"/spaces/{sid}/leave", me).status == 400
        # 升为 admin 后能改设置，但动不了 owner
        assert team("PATCH", f"/spaces/{sid}/members/{acct.user_id}", me, {"role": "admin"}).ok
        assert team("PATCH", f"/spaces/{sid}", other, {"description": "acc"}).ok
        assert team("PATCH", f"/spaces/{sid}/members/{my_id}", other, {"role": "member"}).status == 403
        assert team("DELETE", f"/spaces/{sid}", other).status == 403


@pytest.mark.case("W-04")
def test_member_gets_realtime_events(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        assert team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id}).ok
        added = [e for e in events(other) if e["type"] == "member:added" and e["user_id"] == acct.user_id]
        assert added and added[0]["payload"]["space"]["id"] == sid
        assert team("PATCH", f"/spaces/{sid}", me, {"description": "acc-changed"}).ok
        updated = [e for e in events(other) if e["type"] == "space:updated"]
        assert updated and updated[-1]["payload"]["space"]["description"] == "acc-changed"
        assert team("DELETE", f"/spaces/{sid}/members/{acct.user_id}", me).ok
        removed = [e for e in events(other) if e["type"] == "member:removed"]
        assert removed and removed[-1]["payload"] == {"space_id": sid, "user_id": acct.user_id}
        assert team("GET", f"/spaces/{sid}", other).status == 404


@pytest.mark.case("W-730")
def test_pin_list_carries_status_and_icon_for_the_sidebar(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        issue = team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name("issue"), "status": "in_progress"})
        assert issue.ok, issue.body
        project = team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj"), "icon": "🚀"})
        assert project.ok, project.body
        for kind, item in (("issue", issue.result), ("project", project.result)):
            assert team("POST", f"/spaces/{sid}/pins", me, {"item_type": kind, "item_id": item["id"]}).ok
        pins = {p["item_type"]: p for p in team("GET", f"/spaces/{sid}/pins", me).result}
        # 侧栏据此画任务的状态圈、项目的图标
        assert pins["issue"]["status"] == "in_progress" and pins["issue"]["status_category"] == "started"
        assert pins["issue"]["status_color"]
        assert pins["project"]["icon"] == "🚀"
        # 任务改了状态，置顶列表跟着变
        assert team("PATCH", f"/issues/{issue.result['id']}", me, {"status": "done"}).ok
        done = {p["item_type"]: p for p in team("GET", f"/spaces/{sid}/pins", me).result}["issue"]
        assert (done["status"], done["status_category"]) == ("done", "done")
