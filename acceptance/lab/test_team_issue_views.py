"""Team · 任务视图：W-76 ~ W-77。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from lab import Node
from test_team_issues import must, new_issue
from test_team_spaces import events, new_space, team


def ids(node: Node, sid: str, query: str) -> list[str]:
    return [i["id"] for i in must(team("GET", f"/spaces/{sid}/issues?{query}", node))["issues"]]


@pytest.mark.case("W-76")
def test_view_filters_property_sort_and_batch(me: Node) -> None:
    with new_space(me) as space, new_space(me) as other:
        sid = space["id"]
        prop = must(team("POST", f"/spaces/{sid}/properties", me, {
            "name": "acc-env", "type": "select",
            "config": {"options": [{"name": "prod", "color": "#ff0000"}, {"name": "dev", "color": "#00ff00"}]}}))
        prod, dev = (o["id"] for o in prop["config"]["options"])
        a = new_issue(me, sid, title="acc-a", properties={prop["id"]: prod})
        b = new_issue(me, sid, title="acc-b", properties={prop["id"]: dev})
        c = new_issue(me, sid, title="acc-c")
        pid = prop["id"]
        assert ids(me, sid, f"property={pid}:{prod}") == [a["id"]]
        assert set(ids(me, sid, f"property={pid}:{prod}&property={pid}:__none__")) == {a["id"], c["id"]}
        assert ids(me, sid, f"sort=property:{pid}") == [a["id"], b["id"], c["id"]]
        today = datetime.now(timezone.utc).date().isoformat()
        assert len(ids(me, sid, f"created_from={today}&created_to={today}")) == 3
        assert ids(me, sid, "created_to=2000-01-01") == []
        assert ids(me, sid, "working=true") == []
        new_issue(me, sid, title="acc-kid1", parent_id=c["id"], status="done")
        new_issue(me, sid, title="acc-kid2", parent_id=c["id"])
        assert set(ids(me, sid, "parent_id=none")) == {a["id"], b["id"], c["id"]}
        row = next(i for i in must(team("GET", f"/spaces/{sid}/issues", me))["issues"] if i["id"] == c["id"])
        assert row["child_progress"] == {"total": 2, "done": 1}

        label = must(team("POST", f"/spaces/{sid}/labels", me, {"name": "acc-bulk", "color": "#123456"}))
        foreign = new_issue(me, other["id"], title="acc-foreign")
        res = must(team("POST", f"/spaces/{sid}/issues/batch", me, {
            "issue_ids": [a["id"], b["id"], foreign["id"]],
            "fields": {"status": "in_progress", "priority": "high", "add_label_ids": [label["id"]]}}))
        assert [r["ok"] for r in res["results"]] == [True, True, False]
        assert res["results"][2]["code"] == "team_issue_not_found"
        for issue_id in (a["id"], b["id"]):
            got = must(team("GET", f"/issues/{issue_id}", me))
            assert (got["status"], got["priority"]) == ("in_progress", "high")
            assert [lb["id"] for lb in got["labels"]] == [label["id"]]
            entries = must(team("GET", f"/issues/{issue_id}/timeline", me))["entries"]
            assert "status_changed" in [x.get("action") for x in entries]
        bad = must(team("POST", f"/spaces/{sid}/issues/batch", me,
                        {"issue_ids": [a["id"]], "fields": {"status": "acc-no-such-status"}}))
        assert bad["results"][0]["ok"] is False
        assert must(team("GET", f"/issues/{a['id']}", me))["status"] == "in_progress"
        gone = must(team("POST", f"/spaces/{sid}/issues/batch-delete", me, {"issue_ids": [a["id"], b["id"]]}))
        assert gone["deleted"] == 2
        assert a["id"] not in ids(me, sid, "") and b["id"] not in ids(me, sid, "")


@pytest.mark.case("W-77")
def test_saved_views_visibility_and_pins(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        assert team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}).ok
        base = f"/spaces/{sid}/issue-views"
        mine = must(team("POST", base, me, {"name": "acc-mine", "config": {"scope": "issues", "mode": "table"}}))
        shared = must(team("POST", base, me, {"name": "acc-shared", "shared": True,
                                              "config": {"scope": "issues", "mode": "board"}}))
        my_scope = must(team("POST", base, me, {"name": "acc-my", "shared": True, "config": {"scope": "my"}}))
        assert my_scope["shared"] is False
        assert [v["id"] for v in must(team("GET", base, other))] == [shared["id"]]
        assert team("PATCH", f"/issue-views/{shared['id']}", other, {"name": "x"}).status == 403
        assert team("PATCH", f"/issue-views/{mine['id']}", other, {"name": "x"}).status == 404
        assert not any(e["type"] == "issue_view:created" and e["payload"]["view"]["id"] == mine["id"]
                       for e in events(other))

        pin = must(team("POST", f"/spaces/{sid}/pins", me, {"item_type": "view", "item_id": shared["id"]}))
        assert pin["title"] == "acc-shared"
        assert team("POST", f"/spaces/{sid}/pins", other, {"item_type": "view", "item_id": shared["id"]}).ok
        must(team("PATCH", f"/issue-views/{shared['id']}", me, {"shared": False}))
        assert must(team("GET", f"/spaces/{sid}/pins", other)) == []
        assert must(team("GET", base, other)) == []
        assert must(team("DELETE", f"/issue-views/{shared['id']}", me)) == {"deleted": True}
        assert all(p["item_id"] != shared["id"] for p in must(team("GET", f"/spaces/{sid}/pins", me)))
        for v in (mine, my_scope):
            must(team("DELETE", f"/issue-views/{v['id']}", me))
