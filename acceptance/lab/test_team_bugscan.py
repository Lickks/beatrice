"""Team · 全量扫描修复（服务端）：W-984 ~ W-993。只经控制面 /team/v1 对外接口。

W-984 并发改同一条任务 / 评论的乐观锁；W-985 删在用的属性选项；W-986 关键结果小数与重复提交；
W-987 非法字段一律 400；W-988 员工归档后快捷操作照常改；W-989 附件上传的大小与成员门禁；
W-990 禁用账号后事件流断开；W-991 工具按名字设属性认没删的；W-992 归档的自动化不收触发器改动；
W-993 同一员工的两条任务挂同一个上传项目，第二条等目录后自动开跑（[双]，周档）。

W-991 要 docker exec 进节点容器打回环工具入口，只在测试机上跑；W-993 让数字员工真跑，只在周档跑。
"""

from __future__ import annotations

import http.client
import io
import json
import threading
import time
import zipfile
from typing import Any
from urllib.parse import urlsplit

import pytest

from lab import CP_URL, Cp, Node, Resp, acc_name
from lab import http as lab_http
from test_team_autopilots import new_autopilot
from test_team_employees import new_employee, space_with_employees
from test_team_goals import new_goal
from test_team_quick_actions import new_action
from test_team_solo import call, solo_token
from test_team_spaces import new_space
from test_team_tools import ENGINES, RUN_TIMEOUT, TERMINAL, must, need_docker, new_issue, runs, team

ROUNDS = 10
#: W-993：员工并发名额。清单写「并发 1」，但并发 1 时第二条被名额挡在 queued，到不了「等待目录」；
#: 要真触到 waiting_local_directory 这条路径，名额得大于 1（目录锁才是唯一拦它的）。
W986_CONCURRENCY = 2


def race(*calls: Any) -> list[Resp]:
    """几个请求同时发出（栅栏对齐起跑），按传入顺序返回响应。"""
    barrier = threading.Barrier(len(calls))
    out: list[Resp | None] = [None] * len(calls)

    def run(i: int, fn: Any) -> None:
        barrier.wait()
        out[i] = fn()

    threads = [threading.Thread(target=run, args=(i, fn)) for i, fn in enumerate(calls)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(120)
    assert all(r is not None for r in out), "并发请求没在 120s 内全部返回"
    return out  # type: ignore[return-value]


def one_conflict(pair: list[Resp], code: str, what: str) -> None:
    oks = [r for r in pair if r.status == 200]
    lost = [r for r in pair if r.status != 200]
    assert len(oks) == 1 and len(lost) == 1, \
        f"{what}：应恰好一个成功一个冲突: {[(r.status, r.code) for r in pair]}"
    assert (lost[0].status, lost[0].code) == (409, code), f"{what}：落败的应是 409 {code}: {lost[0].body!r:.300}"


@pytest.mark.case("W-984")
def test_concurrent_edits_with_same_revision_have_exactly_one_winner(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        issue = new_issue(me, sid)
        comment = must(team("POST", f"/issues/{issue['id']}/comments", me, {"content": "acc-c0"}), "发评论")
        for i in range(ROUNDS):
            rev = must(team("GET", f"/issues/{issue['id']}", me), "读任务")["revision"]
            pair = race(
                lambda: team("PATCH", f"/issues/{issue['id']}", me, {"title": f"acc-t{i}", "expected_revision": rev}),
                lambda: team("PATCH", f"/issues/{issue['id']}", me,
                             {"description": f"acc-d{i}", "expected_revision": rev}))
            one_conflict(pair, "team_issue_revision_conflict", f"任务第 {i + 1} 轮")
        for i in range(ROUNDS):
            rev = next(c for c in must(team("GET", f"/issues/{issue['id']}/comments", me), "列评论")
                       if c["id"] == comment["id"])["revision"]
            pair = race(
                lambda: team("PATCH", f"/comments/{comment['id']}", me,
                             {"content": f"acc-a{i}", "expected_revision": rev}),
                lambda: team("PATCH", f"/comments/{comment['id']}", me,
                             {"content": f"acc-b{i}", "expected_revision": rev}))
            one_conflict(pair, "team_comment_revision_conflict", f"评论第 {i + 1} 轮")


@pytest.mark.case("W-985")
def test_deleting_an_option_in_use_is_a_conflict_not_a_500(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        prop = must(team("POST", f"/spaces/{sid}/properties", me, {
            "name": "acc-tags", "type": "multi_select",
            "config": {"options": [{"name": "A", "color": "#ff0000"}, {"name": "B", "color": "#00ff00"}]}}),
            "建多选属性")
        a, b = prop["config"]["options"]
        issue = new_issue(me, sid)
        must(team("PATCH", f"/issues/{issue['id']}", me, {"properties": {prop["id"]: [a["id"]]}}), "设成 [A]")

        def options() -> list[str]:
            got = must(team("GET", f"/spaces/{sid}/properties", me), "列属性")
            return [o["id"] for p in got if p["id"] == prop["id"] for o in p["config"]["options"]]

        r = team("PATCH", f"/properties/{prop['id']}", me, {"config": {"options": [b]}})
        assert (r.status, r.code) == (409, "team_property_option_in_use"), f"{r.status} {r.body!r:.300}"
        assert options() == [a["id"], b["id"]], "删被占用选项失败后选项被改了"
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["properties"] == {prop["id"]: [a["id"]]}
        must(team("PATCH", f"/properties/{prop['id']}", me, {"config": {"options": [a]}}), "删没人用的选项 B")
        assert options() == [a["id"]]


@pytest.mark.case("W-986")
def test_metric_decimals_round_trip_and_unchanged_check_adds_no_version(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        g = new_goal(me, sid, emp["id"], checks=[{
            "kind": "command", "name": "acc-big", "command": "true", "project_id": project,
            "metric": {"pattern": r"value: ([\d.]+)", "comparator": "gte", "target": 123456789.3}}])

        def read() -> dict[str, Any]:
            return must(team("GET", f"/goals/{g['id']}", me), "读目标")

        got = read()
        assert got["checks"][0]["metric"]["target"] == 123456789.3, f"读回的值被截断: {got['checks'][0]!r:.300}"
        def changes() -> int:
            return [u["event"] for u in read()["updates"]].count("goal_changed")

        before = changes()
        cid = got["checks"][0]["id"]
        must(team("PATCH", f"/goal-checks/{cid}", me, {"metric": {"pattern": r"value: ([\d.]+)", "comparator": "gte",
                                                                  "target": 0.3}}), "目标值改成 0.3")
        got = read()
        assert got["checks"][0]["metric"]["target"] == 0.3 and changes() == before + 1
        must(team("PATCH", f"/goal-checks/{cid}", me, {"metric": {"pattern": r"value: ([\d.]+)", "comparator": "gte",
                                                                  "target": 0.3, "unit": ""}}), "再提交一次 0.3")
        assert changes() == before + 1, "判据没变却记了一条「目标已修改」"


@pytest.mark.case("W-987")
def test_invalid_fields_are_400_and_data_unchanged(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        issue = new_issue(me, sid, title="acc-orig")
        prop = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-p", "type": "text"}), "建属性")
        view = must(team("POST", f"/spaces/{sid}/issue-views", me,
                         {"name": "acc-v", "config": {"scope": "issues", "mode": "list"}}), "建视图")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": "acc-proj"}), "建项目")
        ap = new_autopilot(me, sid, emp["id"])
        trig = must(team("POST", f"/autopilots/{ap['id']}/triggers", me, {"kind": "webhook"}), "加触发器")
        statuses = must(team("GET", f"/spaces/{sid}/statuses", me), "列状态")
        category = statuses[0]["category"]

        # 错误码以各模块自己的为准：视图 team_issue_view_invalid、状态 team_status_invalid，其余 team_invalid
        bad = [
            ("PATCH", f"/issues/{issue['id']}", {"title": "acc-hacked", "expected_revision": "x"}, "team_invalid"),
            ("PATCH", f"/properties/{prop['id']}", {"name": "acc-hacked", "position": "abc"}, "team_invalid"),
            ("PATCH", f"/issue-views/{view['id']}", {"name": "acc-hacked", "expected_revision": view["revision"],
                                                      "shared": "false"}, "team_issue_view_invalid"),
            ("PATCH", f"/spaces/{sid}/statuses/reorder", {"category": category, "ids": [["a"]]},
             "team_status_invalid"),
            ("PATCH", f"/projects/{project['id']}", {"title": "acc-hacked", "due_date": "2026-W01-1"},
             "team_invalid"),
            ("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", {"label": "acc-hacked", "enabled": "false"},
             "team_invalid"),
        ]
        for method, path, body, code in bad:
            r = team(method, path, me, body)
            assert (r.status, r.code) == (400, code), f"{method} {path} {body}: {r.status} {r.body!r:.300}"

        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["title"] == "acc-orig"
        props = must(team("GET", f"/spaces/{sid}/properties", me), "列属性")
        assert [(p["name"], p["position"]) for p in props if p["id"] == prop["id"]] == [("acc-p", prop["position"])]
        views = [v for v in must(team("GET", f"/spaces/{sid}/issue-views", me), "列视图") if v["id"] == view["id"]]
        assert [(v["name"], v["shared"], v["revision"]) for v in views] == [("acc-v", False, view["revision"])]
        assert must(team("GET", f"/projects/{project['id']}", me), "读项目")["title"] == "acc-proj"
        assert must(team("GET", f"/projects/{project['id']}", me), "读项目")["due_date"] is None
        got = must(team("GET", f"/autopilots/{ap['id']}", me), "读自动化")["triggers"]
        assert [(t["id"], t["enabled"], t["label"]) for t in got] == [(trig["id"], True, trig["label"])]

        # 编号里带超长数字当普通文字搜，不是 500
        q = "ACC-" + "1" * 30
        must(team("GET", f"/spaces/{sid}/search?q={q}", me), "全局搜索")
        must(team("GET", f"/spaces/{sid}/issues?q={q}", me), "任务列表搜索")


@pytest.mark.case("W-988")
def test_quick_action_survives_its_employee_being_archived(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        qa = new_action(me, sid, target_type="employee", target_id=emp["id"])
        must(team("POST", f"/employees/{emp['id']}/archive", me), "归档员工")
        renamed = acc_name("qa")[:32]
        assert must(team("PATCH", f"/quick-actions/{qa['id']}", me, {"name": renamed}), "改名")["name"] == renamed
        archived = must(team("PATCH", f"/quick-actions/{qa['id']}", me, {"status": "archived"}), "归档快捷操作")
        assert archived["status"] == "archived"


def blob_request(node: Node, sid: str, *, length: int | None = None, body: bytes = b"acc") -> Resp:
    """上传附件；``length`` 给了就只发头、声明这么长，不发请求体（服务端若等请求体会一直挂着）。"""
    url = urlsplit(CP_URL)
    headers = {"Authorization": f"Bearer {node.token}", "X-Filename": "acc-big.bin",
               "Content-Type": "application/octet-stream"}
    if length is None:
        return lab_http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=body, token=node.token,
                    headers={k: v for k, v in headers.items() if k != "Authorization"})
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=20)
    try:
        conn.putrequest("POST", f"/team/v1/spaces/{sid}/blobs")
        for k, v in {**headers, "Content-Length": str(length)}.items():
            conn.putheader(k, v)
        conn.endheaders()
        resp = conn.getresponse()
        raw = resp.read()
        try:
            parsed: Any = json.loads(raw.decode() or "{}")
        except ValueError:
            parsed = raw
        return Resp(resp.status, parsed, dict(resp.getheaders()))
    finally:
        conn.close()


@pytest.mark.case("W-989")
def test_blob_upload_size_limit_and_membership(me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with new_space(me) as space:
        sid = space["id"]
        r = blob_request(me, sid, length=600 * 1024 * 1024)  # 声明 600 MiB（上限 512 MiB），一个字节都不发
        assert (r.status, r.code) == (413, "team_blob_too_large"), f"{r.status} {r.body!r:.300}"
        assert must(team("GET", f"/spaces/{sid}", me), "读空间")["id"] == sid
        r = blob_request(outsider, sid)
        assert r.status in (403, 404), f"非成员上传没被拒: {r.status} {r.body!r:.300}"
        assert blob_request(me, sid).ok, "成员的正常上传不该受影响"


@pytest.mark.case("W-990")
def test_event_stream_closes_after_account_is_disabled(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    url = urlsplit(CP_URL)
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=40)
    try:
        conn.request("GET", "/team/v1/events",
                     headers={"Authorization": f"Bearer {node.token}", "Accept": "text/event-stream"})
        resp = conn.getresponse()
        assert resp.status == 200, f"没连上事件流: {resp.status}"
        assert b"ready" in resp.readline(), "第一帧不是 ready"
        cp.must("admin_operator_set_active", {"name": acct.username, "active": False})
        disabled_at = time.time()
        closed = False
        while time.time() - disabled_at < 90:
            try:
                if not resp.readline():  # 空串 = 服务端关了流
                    closed = True
                    break
            except (OSError, http.client.HTTPException):
                closed = True
                break
        assert closed, f"账号被禁用 90s 后事件流还连着（{time.time() - disabled_at:.0f}s）"
    finally:
        conn.close()


@pytest.mark.case("W-991")
def test_tool_sets_property_by_name_onto_the_recreated_one(me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with new_space(me) as space, solo_token(me) as token:
        sid = space["id"]
        old = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-Sprint", "type": "text"}), "建属性")
        must(team("DELETE", f"/properties/{old['id']}", me), "删属性")
        new = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-Sprint", "type": "text"}), "重建同名属性")
        assert new["id"] != old["id"]
        issue = new_issue(me, sid)
        status, body = call(node_id, token, "issue_property_set", space=sid, issue_id=issue["id"],
                            name="acc-Sprint", value="s1")
        assert status == 200, f"按名字设属性失败: {status} {body!r:.300}"
        got = must(team("GET", f"/issues/{issue['id']}", me), "读任务")["properties"]
        assert got == {new["id"]: "s1"}, f"值没落到新属性上: {got!r:.300}"


@pytest.mark.case("W-992")
def test_archived_autopilot_rejects_trigger_changes(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        ap = new_autopilot(me, sid, emp["id"])
        base = f"/autopilots/{ap['id']}"
        trig = must(team("POST", f"{base}/triggers", me, {"kind": "webhook", "label": "acc-hook"}), "加触发器")
        must(team("DELETE", base, me), "归档自动化")

        def triggers() -> list[tuple[str, bool, str]]:
            got = must(team("GET", base, me), "读自动化")["triggers"]
            return [(t["id"], t["enabled"], t["label"]) for t in got]

        before = triggers()
        assert before == [(trig["id"], True, "acc-hook")]
        for what, r in (
            ("加", team("POST", f"{base}/triggers", me, {"kind": "webhook"})),
            ("改", team("PATCH", f"{base}/triggers/{trig['id']}", me, {"enabled": False, "label": "acc-x"})),
            ("删", team("DELETE", f"{base}/triggers/{trig['id']}", me)),
        ):
            assert (r.status, r.code) == (400, "team_autopilot_archived"), f"{what}触发器: {r.status} {r.body!r:.300}"
        assert triggers() == before, "归档的自动化触发器被改了"


def upload_zip(node: Node, sid: str) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("acc.txt", "acc")
    r = lab_http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=buf.getvalue(), token=node.token,
             headers={"X-Filename": f"{acc_name('zip')}.zip", "Content-Type": "application/zip"})
    return must(r, "上传 zip")["id"]


@pytest.mark.case("W-993")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_second_run_waits_for_directory_then_runs(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", max_concurrent=W986_CONCURRENCY)
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "upload", "blob_id": upload_zip(me, sid)}}), "挂上传资源")
        task = "Reply with the single word OK. Do nothing else."
        first = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"], description=task)
        second = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                           description=task)

        seen_wait, deadline = False, time.time() + RUN_TIMEOUT
        r1: dict[str, Any] = {}
        r2: dict[str, Any] = {}
        while time.time() < deadline:
            got2 = runs(me, second["id"])  # 先看第二条再看第一条：第一条此刻没结束，则第二条上一刻也不该已开跑
            got1 = runs(me, first["id"])
            r1, r2 = (got1[0] if got1 else {}), (got2[0] if got2 else {})
            if r2.get("status") == "waiting_local_directory":
                seen_wait = True
            if r1 and r1["status"] not in TERMINAL and r2:
                assert r2["status"] in ("deferred", "queued", "waiting_local_directory"), \
                    f"第一条还没跑完，第二条就开跑了: {r1['status']} / {r2['status']}"
            if r1.get("status") in TERMINAL and r2.get("status") in TERMINAL:
                break
            time.sleep(1)
        assert r1.get("status") == "completed", f"第一条没跑完: {r1!r:.400}"
        assert r2.get("status") == "completed", f"第二条没自动开跑并跑完（卡在等待？）: {r2!r:.400}"
        assert seen_wait, "第二条没出现过「等待目录」状态"
