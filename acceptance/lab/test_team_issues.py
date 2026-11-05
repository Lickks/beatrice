"""Team · 任务与评论：W-14 ~ W-19、W-91、W-610、W-812（多行文本 / 多个链接属性）、W-700（筛选项任务数）。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

from typing import Any

import pytest

from lab import CP_URL, Node, Resp, http
from test_team_spaces import listen, new_space, team


def must(r: Resp) -> Any:
    assert r.ok, f"{r.status} {r.body!r:.300}"
    return r.result


def owner_id(me: Node, sid: str) -> str:
    return next(m["user_id"] for m in must(team("GET", f"/spaces/{sid}/members", me)) if m["role"] == "owner")


def new_issue(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": "acc-issue", **body}))


def comment(node: Node, issue_id: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/issues/{issue_id}/comments", node, {"content": "acc-comment", **body}))


def comments(node: Node, issue_id: str) -> dict[str, dict[str, Any]]:
    return {c["id"]: c for c in must(team("GET", f"/issues/{issue_id}/comments", node))}


@pytest.mark.case("W-14")
def test_issue_numbering_revision_and_activity(me: Node) -> None:
    with new_space(me) as space:
        sid, prefix = space["id"], space["issue_prefix"]
        a, b = new_issue(me, sid), new_issue(me, sid)
        assert (a["identifier"], b["identifier"]) == (f"{prefix}-1", f"{prefix}-2")
        assert a["status"] == "todo" and a["revision"] == 1
        steps = ({"title": "acc-renamed"}, {"status": "in_progress"}, {"priority": "high"},
                 {"assignee_type": "member", "assignee_id": owner_id(me, sid)})
        for n, body in enumerate(steps, start=2):
            assert must(team("PATCH", f"/issues/{a['id']}", me, body))["revision"] == n
        bad = team("PATCH", f"/issues/{a['id']}", me, {"status": "acc-no-such-status"})
        assert bad.status == 400
        detail = must(team("GET", f"/issues/{a['id']}", me))
        assert detail["status"] == "in_progress" and detail["revision"] == 5
        entries = must(team("GET", f"/issues/{a['id']}/timeline", me))["entries"]
        assert [x["action"] for x in entries if x["type"] == "activity"] == [
            "created", "title_changed", "status_changed", "priority_changed", "assignee_changed"]


@pytest.mark.case("W-15")
def test_sub_issues_stages_and_cycle(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        parent = new_issue(me, sid, title="acc-parent")
        s1 = new_issue(me, sid, title="acc-s1", parent_id=parent["id"], stage=1)
        s2 = new_issue(me, sid, title="acc-s2", parent_id=parent["id"], stage=2)
        must(team("PATCH", f"/issues/{s1['id']}", me, {"status": "done"}))
        kids = must(team("GET", f"/issues/{parent['id']}/children", me))
        assert [(g["stage"], g["issue_ids"], g["closed"], g["total"]) for g in kids["groups"]] == [
            (1, [s1["id"]], 1, 1), (2, [s2["id"]], 0, 1)]
        assert team("PATCH", f"/issues/{parent['id']}", me, {"parent_id": s1["id"]}).status == 400
        assert team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-x", "stage": 1}).status == 400
        detached = must(team("PATCH", f"/issues/{s2['id']}", me, {"parent_id": None}))
        assert detached["parent_id"] is None and detached["stage"] is None


@pytest.mark.case("W-16")
def test_issue_filters_sort_and_my_issues(me: Node) -> None:
    with new_space(me) as space:
        sid, prefix = space["id"], space["issue_prefix"]
        label = must(team("POST", f"/spaces/{sid}/labels", me, {"name": "acc-bug", "color": "#ff0000"}))
        mine = owner_id(me, sid)
        i1 = new_issue(me, sid, title="acc login crash", priority="urgent", label_ids=[label["id"]],
                       assignee_type="member", assignee_id=mine)
        i2 = new_issue(me, sid, title="acc docs", priority="low", status="backlog")
        i3 = new_issue(me, sid, title="acc login polish", priority="medium", status="in_progress")

        def ids(query: str, path: str = "issues") -> list[str]:
            return [i["id"] for i in must(team("GET", f"/spaces/{sid}/{path}?{query}", me))["issues"]]

        assert ids("status=backlog") == [i2["id"]]
        assert ids("priority=urgent") == [i1["id"]]
        assert set(ids("assignee=none")) == {i2["id"], i3["id"]}
        assert ids(f"label={label['id']}") == [i1["id"]]
        assert set(ids("q=login")) == {i1["id"], i3["id"]}
        assert ids(f"q={prefix}-2") == [i2["id"]]
        assert ids("sort=priority") == [i1["id"], i3["id"], i2["id"]]
        page = must(team("GET", f"/spaces/{sid}/issues?sort=created_at&limit=2", me))
        assert page["total"] == 3 and len(page["issues"]) == 2
        assert set(ids("scope=created", "my-issues")) == {i1["id"], i2["id"], i3["id"]}
        assert ids("scope=assigned", "my-issues") == [i1["id"]]


@pytest.mark.case("W-17")
def test_labels_and_custom_properties(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}))
        issue = new_issue(me, sid)
        label = must(team("POST", f"/spaces/{sid}/labels", other, {"name": "acc-label", "color": "#00ff00"}))
        with listen(me) as tap:
            tagged = must(team("POST", f"/issues/{issue['id']}/labels", other, {"label_id": label["id"]}))
            assert [x["id"] for x in tagged["labels"]] == [label["id"]]
            changed = tap.wait(lambda e: e["type"] == "issue_labels:changed", "issue_labels:changed")
        assert changed[-1]["payload"]["issue_id"] == issue["id"]
        body = {"name": "acc-sev", "type": "select", "config": {"options": [{"name": "S1", "color": "#ff0000"}]}}
        assert team("POST", f"/spaces/{sid}/properties", other, body).status == 403
        prop = must(team("POST", f"/spaces/{sid}/properties", me, body))
        option = prop["config"]["options"][0]["id"]
        bad = team("PATCH", f"/issues/{issue['id']}", other, {"properties": {prop["id"]: "acc-not-an-option"}})
        assert bad.status == 400
        must(team("PATCH", f"/issues/{issue['id']}", other, {"properties": {prop["id"]: option}}))
        assert must(team("GET", f"/issues/{issue['id']}", me))["properties"] == {prop["id"]: option}


@pytest.mark.case("W-610")
def test_list_property_types(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        notes = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-notes", "type": "multi_text"}))
        links = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-links", "type": "multi_url"}))
        a, b = new_issue(me, sid), new_issue(me, sid)

        def patch(issue: dict, props: dict) -> Resp:
            return team("PATCH", f"/issues/{issue['id']}", me, {"properties": props})

        for bad in ("a", [], [1], ["  "], [str(i) for i in range(21)]):
            assert patch(a, {notes["id"]: bad}).status == 400, bad
        for bad in ("https://a.com", [], ["ftp://a.com"], ["not a url"]):
            assert patch(a, {links["id"]: bad}).status == 400, bad
        got = must(patch(a, {notes["id"]: ["b", "a", "b"], links["id"]: [" https://a.com ", "http://b.com", "https://a.com"]}))
        assert got["properties"] == {notes["id"]: ["b", "a"], links["id"]: ["https://a.com", "http://b.com"]}
        must(patch(b, {notes["id"]: ["z"]}))

        def found(query: str) -> set[str]:
            return {i["id"] for i in must(team("GET", f"/spaces/{sid}/issues?{query}", me))["issues"]}

        assert found(f"property={notes['id']}:a") == {a["id"]}
        assert found(f"property={notes['id']}:a&property={notes['id']}:z") == {a["id"], b["id"]}
        assert found(f"property={links['id']}:__none__") == {b["id"]}


@pytest.mark.case("W-1070")
def test_select_property_takes_200_options(me: Node) -> None:
    """照 Multica #9712：下拉选项上限 200；200 个能建，201 个报 400；单选和多选一样。"""
    with new_space(me) as space:
        sid = space["id"]
        opts = [{"name": f"acc-{i}", "color": "#ff0000"} for i in range(200)]
        for kind in ("select", "multi_select"):
            prop = must(team("POST", f"/spaces/{sid}/properties", me, {"name": f"acc-{kind}", "type": kind,
                                                                        "config": {"options": opts}}))
            assert len(prop["config"]["options"]) == 200
            over = team("POST", f"/spaces/{sid}/properties", me, {
                "name": f"acc-over-{kind}", "type": kind,
                "config": {"options": opts + [{"name": "acc-201", "color": "#00ff00"}]}})
            assert over.status == 400, over.body


@pytest.mark.case("W-700")
def test_issue_facets_drop_own_dimension(me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with new_space(me) as space:
        sid = space["id"]
        mine = owner_id(me, sid)
        a = new_issue(me, sid, title="acc-a", priority="urgent", status="todo", assignee_type="member", assignee_id=mine)
        new_issue(me, sid, title="acc-b", priority="urgent", status="in_progress")
        new_issue(me, sid, title="acc-c", priority="low", status="in_progress")

        def facets(query: str = "") -> dict:
            return must(team("GET", f"/spaces/{sid}/issues/facets{query}", me))

        got = facets()
        assert got["total"] == 3
        assert got["facets"]["status"] == {"todo": 1, "in_progress": 2}
        assert got["facets"]["priority"] == {"urgent": 2, "low": 1}
        assert got["facets"]["assignee"] == {f"member:{mine}": 1, "none": 2}
        # 已选优先级=紧急：优先级这一维不收窄（低仍是 1），其它维度只算紧急的 2 条
        got = facets("?priority=urgent")
        assert got["total"] == 2 and got["facets"]["priority"] == {"urgent": 2, "low": 1}
        assert sum(got["facets"]["status"].values()) == 2
        # 数字和列表同口径：同样的条件，列表返回的条数 = 各项数字之和
        listed = must(team("GET", f"/spaces/{sid}/issues?priority=urgent&status=todo", me))["issues"]
        assert [i["id"] for i in listed] == [a["id"]]
        assert facets("?priority=urgent")["facets"]["status"]["todo"] == len(listed)
        assert team("GET", f"/spaces/{sid}/issues/facets", outsider).status == 404


@pytest.mark.case("W-18")
def test_comment_threads_resolve_reactions_attachments_tombstone(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        issue = new_issue(me, sid)
        iid = issue["id"]
        root = comment(me, iid, content="acc root")
        reply = comment(me, iid, content="acc reply", parent_id=root["id"])
        nested = comment(me, iid, content="acc nested", parent_id=reply["id"])
        assert {root["thread_root_id"], reply["thread_root_id"], nested["thread_root_id"]} == {root["id"]}
        resolved = must(team("POST", f"/comments/{reply['id']}/resolve", me))
        assert resolved["id"] == root["id"] and resolved["resolved_at"]
        assert resolved["conclusion_comment_id"] == reply["id"]
        comment(me, iid, content="acc reopen", parent_id=nested["id"])
        assert comments(me, iid)[root["id"]]["resolved_at"] is None
        for _ in range(2):
            must(team("POST", f"/comments/{root['id']}/reactions", me, {"emoji": "👍"}))
        assert len(comments(me, iid)[root["id"]]["reactions"]) == 1
        blob = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=b"acc-attachment", token=me.token,
                    headers={"X-Filename": "acc-file.txt", "Content-Type": "text/plain"})
        blob_id = must(blob)["id"]
        with_file = comment(me, iid, content="acc see file", attachment_ids=[blob_id])
        assert [a["blob_id"] for a in with_file["attachments"]] == [blob_id]
        assert http("GET", f"{CP_URL}/team/v1/blobs/{blob_id}", token=me.token).body == b"acc-attachment"
        # 线程首条有回复 → 墓碑；回复全删掉后墓碑也消失
        must(team("DELETE", f"/comments/{root['id']}", me))
        stone = comments(me, iid)[root["id"]]
        assert stone["deleted_at"] and stone["content"] == ""
        for cid in reversed([c["id"] for c in comments(me, iid).values() if c["thread_root_id"] == root["id"]
                             and c["id"] != root["id"]]):
            must(team("DELETE", f"/comments/{cid}", me))
        assert root["id"] not in comments(me, iid)


@pytest.mark.case("W-19")
def test_outsider_404_and_comment_edit_permissions(me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    member_acct = tmp_account()
    member = member_acct.login()
    with new_space(me) as space:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": member_acct.user_id, "role": "member"}))
        issue = new_issue(me, sid)
        mine = comment(me, issue["id"], content="acc owner says")
        for method, path, body in (
            ("GET", f"/spaces/{sid}/issues", None),
            ("POST", f"/spaces/{sid}/issues", {"title": "acc-x"}),
            ("GET", f"/issues/{issue['id']}", None),
            ("PATCH", f"/issues/{issue['id']}", {"title": "acc-x"}),
            ("DELETE", f"/issues/{issue['id']}", None),
            ("GET", f"/issues/{issue['id']}/comments", None),
            ("POST", f"/issues/{issue['id']}/comments", {"content": "acc-x"}),
            ("GET", f"/issues/{issue['id']}/timeline", None),
            ("GET", f"/spaces/{sid}/labels", None),
            ("PATCH", f"/comments/{mine['id']}", {"content": "acc-x"}),
        ):
            assert team(method, path, outsider, body).status == 404, (method, path)
        assert team("PATCH", f"/comments/{mine['id']}", member, {"content": "acc-x"}).status == 403
        theirs = comment(member, issue["id"], content="acc member says")
        assert must(team("PATCH", f"/comments/{theirs['id']}", me, {"content": "acc edited by owner"}))["content"] \
            == "acc edited by owner"
        assert must(team("GET", f"/issues/{issue['id']}", me))["title"] == "acc-issue"


@pytest.mark.case("W-91")
def test_timeline_returns_everything_in_one_request(me: Node) -> None:
    with new_space(me) as space:
        issue = new_issue(me, space["id"])
        root = comment(me, issue["id"], content="/note acc-root")
        for i in range(60):
            comment(me, issue["id"], content=f"/note acc-{i}")
        comment(me, issue["id"], content="/note acc-reply", parent_id=root["id"])
        for query in ("", "?limit=2", "?limit=2&before=x"):
            got = must(team("GET", f"/issues/{issue['id']}/timeline{query}", me))
            texts = [x["content"] for x in got["entries"] if x["type"] == "comment"]
            assert texts == ["/note acc-root", *[f"/note acc-{i}" for i in range(60)], "/note acc-reply"], query
            assert got["truncated"] is None and "next_before" not in got


@pytest.mark.case("W-812")
def test_label_list_reports_usage_count(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        used = must(team("POST", f"/spaces/{sid}/labels", me, {"name": "acc-used", "color": "#00ff00"}))
        must(team("POST", f"/spaces/{sid}/labels", me, {"name": "acc-idle", "color": "#00ff00"}))
        first, second = new_issue(me, sid, label_ids=[used["id"]]), new_issue(me, sid, label_ids=[used["id"]])

        def counts() -> dict[str, int]:
            return {x["name"]: x["usage_count"] for x in must(team("GET", f"/spaces/{sid}/labels", me))}

        assert counts() == {"acc-used": 2, "acc-idle": 0}
        must(team("DELETE", f"/issues/{first['id']}/labels/{used['id']}", me))
        assert counts() == {"acc-used": 1, "acc-idle": 0}
        must(team("DELETE", f"/issues/{second['id']}", me))
        assert counts() == {"acc-used": 0, "acc-idle": 0}

@pytest.mark.case("W-1041")
def test_member_cannot_delete_others_issue_and_batch_is_all_or_nothing(me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}))
        mine = new_issue(member, sid, title="acc-mine")
        theirs = new_issue(me, sid, title="acc-owners")
        gone = team("DELETE", f"/issues/{theirs['id']}", member)
        assert gone.status == 403, gone.body
        batch = team("POST", f"/spaces/{sid}/issues/batch-delete", member, {"issue_ids": [mine["id"], theirs["id"]]})
        assert batch.status == 403, batch.body
        assert team("GET", f"/issues/{mine['id']}", member).ok  # 整批被拒，自己建的那条也还在
        assert team("GET", f"/issues/{theirs['id']}", me).ok


@pytest.mark.case("W-1042")
def test_member_deletes_own_issue_and_owner_deletes_any(me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}))
        own = new_issue(member, sid, title="acc-own")
        assert team("DELETE", f"/issues/{own['id']}", member).ok
        made = new_issue(member, sid, title="acc-made-by-member")
        assert team("DELETE", f"/issues/{made['id']}", me).ok  # owner 删任意任务
