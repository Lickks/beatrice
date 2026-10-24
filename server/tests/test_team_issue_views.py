"""任务视图能力（照 Multica issues 视图）：属性 / 日期 / 在工作筛选、按属性排序、子任务进度、批量操作、保存的视图、置顶视图。"""

from __future__ import annotations

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from test_team_issues import Env


def _ids(e: Env, query: str) -> list[str]:
    return [i["identifier"] for i in e.list(query)["issues"]]


def _prop(e: Env, **body) -> dict:
    r = e.req("POST", f"/spaces/{e.space}/properties", json=body)
    assert r.status_code == 200, r.text
    return r.json()["result"]


def test_property_date_working_filters_property_sort_and_child_progress() -> None:
    e = Env()
    sel = _prop(e, name="Env", type="select", config={"options": [{"name": "prod", "color": "#ff0000"},
                                                                   {"name": "dev", "color": "#00ff00"}]})
    prod, dev = (o["id"] for o in sel["config"]["options"])
    num = _prop(e, name="Points", type="number")
    chk = _prop(e, name="Blocked", type="checkbox")
    a = e.create(title="a", properties={sel["id"]: dev, num["id"]: 5, chk["id"]: True})
    b = e.create(title="b", properties={sel["id"]: prod, num["id"]: 1})
    c = e.create(title="c")
    assert _ids(e, f"property={sel['id']}:{prod}") == ["ACM-2"]
    assert set(_ids(e, f"property={sel['id']}:{prod}&property={sel['id']}:__none__")) == {"ACM-2", "ACM-3"}
    assert _ids(e, f"property={sel['id']}:{dev}&property={num['id']}:5") == ["ACM-1"]  # 不同属性 AND
    assert _ids(e, f"property={sel['id']}:{dev}&property={num['id']}:1") == []
    assert _ids(e, f"property={chk['id']}:true") == ["ACM-1"]
    assert e.req("GET", f"/spaces/{e.space}/issues?property=nocolon").status_code == 400
    # 按属性排序：select 按选项顺序（prod 在前），没填的最后
    assert _ids(e, f"sort=property:{sel['id']}") == ["ACM-2", "ACM-1", "ACM-3"]
    assert _ids(e, f"sort=property:{num['id']}&direction=desc") == ["ACM-1", "ACM-2", "ACM-3"]
    assert e.req("GET", f"/spaces/{e.space}/issues?sort=property:nope").status_code == 400
    # 日期筛选（含两端）
    with e.h.ctx.session() as s:
        s.get(tm.TeamIssue, a["id"]).created_at = "2026-01-05T10:00:00Z"
        s.get(tm.TeamIssue, b["id"]).created_at = "2026-01-10T23:59:59Z"
    assert set(_ids(e, "created_from=2026-01-01&created_to=2026-01-10")) == {"ACM-1", "ACM-2"}
    assert _ids(e, "created_to=2026-01-09") == ["ACM-1"]
    assert e.req("GET", f"/spaces/{e.space}/issues?updated_from=bad").status_code == 400
    # 有数字员工在工作：排队 / 运行中算，deferred 与已结束不算
    emp = e.employee(e.alice, access="space")
    with e.h.ctx.session() as s:
        for issue_id, status in ((a["id"], "running"), (b["id"], "deferred"), (c["id"], "completed")):
            s.add(tm.TeamRun(id=f"trun_{status}", space_id=e.space, employee_id=emp, kind="issue", issue_id=issue_id,
                             status=status, trigger_source="assign", engine="claude", created_at=iso()))
    assert _ids(e, "working=true") == ["ACM-1"]
    # 子任务进度
    e.create(title="kid1", parent_id=c["id"], status="done")
    e.create(title="kid2", parent_id=c["id"])
    row = next(i for i in e.list()["issues"] if i["id"] == c["id"])
    assert row["child_progress"] == {"total": 2, "done": 1}
    assert next(i for i in e.list()["issues"] if i["id"] == a["id"])["child_progress"] == {"total": 0, "done": 0}
    assert len(_ids(e, "parent_id=none")) == 3  # 只看顶层


def test_batch_update_and_delete_per_item_results() -> None:
    e = Env()
    bug = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "bug", "color": "#ff0000"}).json()["result"]
    ui = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "ui", "color": "#00ff00"}).json()["result"]
    a = e.create(title="a", label_ids=[bug["id"]])
    b = e.create(title="b")
    outsider_space = e.req("POST", "/spaces", e.bob, json={"name": "Other", "slug": "other", "issue_prefix": "OTH"})
    foreign = e.req("POST", f"/spaces/{outsider_space.json()['result']['id']}/issues", e.bob,
                    json={"title": "x"}).json()["result"]
    url = f"/spaces/{e.space}/issues/batch"
    r = e.req("POST", url, json={"issue_ids": [a["id"], b["id"], foreign["id"]],
                                 "fields": {"status": "in_progress", "priority": "high", "due_date": "2026-12-01",
                                            "add_label_ids": [ui["id"]], "remove_label_ids": [bug["id"]]}})
    assert r.status_code == 200, r.text
    res = r.json()["result"]
    assert res["updated"] == 2
    assert [x["ok"] for x in res["results"]] == [True, True, False]
    assert res["results"][2]["code"] == "team_issue_not_found"  # 别的团队空间的任务当不存在
    for x in res["results"][:2]:
        assert x["issue"]["status"] == "in_progress" and x["issue"]["priority"] == "high"
        assert x["issue"]["due_date"] == "2026-12-01" and [lb["name"] for lb in x["issue"]["labels"]] == ["ui"]
    # 每条照常留动态、发事件
    with e.h.ctx.session() as s:
        actions = s.scalars(select(tm.TeamActivity.action).where(tm.TeamActivity.issue_id == a["id"])).all()
    assert "status_changed" in actions and "priority_changed" in actions
    assert sum(1 for n, _ in e.bus if n == "issue.updated") == 2
    # 一条失败只回滚它自己
    r = e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {"status": "nope"}})
    assert r.json()["result"]["results"][0]["code"] == "team_status_invalid"
    assert e.req("POST", url, json={"issue_ids": [], "fields": {"priority": "low"}}).status_code == 400
    assert e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {"title": "x"}}).status_code == 400
    assert e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {}}).status_code == 400
    # 外人 404
    assert e.req("POST", url, e.carol, json={"issue_ids": [a["id"]], "fields": {"priority": "low"}}).status_code == 404
    r = e.req("POST", f"/spaces/{e.space}/issues/batch-delete", json={"issue_ids": [a["id"], "tiss_missing"]})
    res = r.json()["result"]
    assert res["deleted"] == 1 and [x["ok"] for x in res["results"]] == [True, False]
    assert [i["id"] for i in e.list()["issues"]] == [b["id"]]


def test_saved_views_visibility_management_events_and_pins() -> None:
    e = Env()
    base = f"/spaces/{e.space}/issue-views"
    mine = e.req("POST", base, e.bob, json={"name": "Bob's", "config": {"mode": "table", "filters": {}}}).json()["result"]
    shared = e.req("POST", base, e.bob, json={"name": "Team", "shared": True, "config": {"mode": "board"}}).json()["result"]
    my_scope = e.req("POST", base, e.bob, json={"name": "Mine", "shared": True, "config": {"scope": "my"}}).json()["result"]
    assert my_scope["shared"] is False  # 我的任务视图恒为个人
    assert e.req("POST", base, json={"name": " ", "config": {}}).status_code == 400
    assert e.req("POST", base, json={"name": "x", "config": []}).status_code == 400
    # 可见性：个人只有本人；共享成员都看得见；外人 404
    assert {v["id"] for v in e.req("GET", base, e.bob).json()["result"]} == {mine["id"], shared["id"], my_scope["id"]}
    assert [v["id"] for v in e.req("GET", base).json()["result"]] == [shared["id"]]
    assert e.req("GET", base, e.carol).status_code == 404
    assert e.req("PATCH", f"/issue-views/{mine['id']}", json={"name": "hack"}).status_code == 404
    # 共享视图：alice 是 owner 能改；普通成员不能改别人的
    assert e.req("PATCH", f"/issue-views/{shared['id']}", json={"name": "Team 2"}).json()["result"]["name"] == "Team 2"
    dave = e.h.add_user("dave")
    e.req("POST", f"/spaces/{e.space}/members", json={"user_id": dave["id"], "role": "member"})
    assert e.req("PATCH", f"/issue-views/{shared['id']}", dave, json={"name": "x"}).status_code == 403
    assert e.req("PATCH", f"/issue-views/{my_scope['id']}", e.bob, json={"shared": True}).status_code == 400
    # 事件：个人视图只推给本人
    alice_types = [ev["type"] for ev in e.events()]
    bob_types = [ev["type"] for ev in e.events(e.bob)]
    assert bob_types.count("issue_view:created") == 3 and alice_types.count("issue_view:created") == 1
    # 置顶视图：带视图名；看不到的视图不能置顶
    pin = e.req("POST", f"/spaces/{e.space}/pins", json={"item_type": "view", "item_id": shared["id"]})
    assert pin.status_code == 200 and pin.json()["result"]["title"] == "Team 2"
    assert e.req("POST", f"/spaces/{e.space}/pins", json={"item_type": "view", "item_id": mine["id"]}).status_code \
        == 404
    # 取消共享 → 别人的置顶摘掉、别人看不到了
    e.req("PATCH", f"/issue-views/{shared['id']}", e.bob, json={"shared": False})
    assert e.req("GET", f"/spaces/{e.space}/pins").json()["result"] == []
    assert e.req("GET", base).json()["result"] == []
    # 删除连同置顶
    e.req("POST", f"/spaces/{e.space}/pins", e.bob, json={"item_type": "view", "item_id": mine["id"]})
    assert e.req("DELETE", f"/issue-views/{mine['id']}", e.bob).json()["result"] == {"deleted": True}
    assert e.req("GET", f"/spaces/{e.space}/pins", e.bob).json()["result"] == []
    assert e.req("GET", f"/issue-views/{mine['id']}", e.bob).status_code in (404, 405)
