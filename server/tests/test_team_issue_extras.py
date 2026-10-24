"""任务依赖、标为重复、交付物、全局搜索、当前用户。"""

from __future__ import annotations

import uuid
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = self.new_space("Acme", "acme", "ACM")
        h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"},
                      headers=self.alice["headers"])

    def new_space(self, name: str, slug: str, prefix: str) -> str:
        r = self.h.client.post("/team/v1/spaces", json={"name": name, "slug": slug, "issue_prefix": prefix},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["id"]

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        headers = {**(user or self.alice)["headers"], **kw.pop("headers", {})}
        return self.h.client.request(method, f"/team/v1{path}", headers=headers, **kw)

    def ok(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.req(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def issue(self, space: str | None = None, **body: Any) -> dict:
        return self.ok("POST", f"/spaces/{space or self.space}/issues", json={"title": "T", **body})

    def actions(self, issue_id: str) -> list[tuple[str, dict]]:
        entries = self.ok("GET", f"/issues/{issue_id}/timeline")["entries"]
        return [(e["action"], e["details"]) for e in entries if e["type"] == "activity"]

    def events(self) -> list[dict]:
        return self.ok("GET", "/events/poll?after=0")["events"]

    def employee(self, name: str = "Eve") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"], name=name,
                                  engine="claude", access="space", access_members_json=[], starters_json=[],
                                  custom_env_json={}, custom_args_json=[], mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]


def test_me() -> None:
    e = Env()
    assert e.ok("GET", "/me", e.bob) == {"id": e.bob["id"], "username": "bob", "display_name": "Bob"}
    assert e.h.client.get("/team/v1/me").status_code == 401


def test_dependencies_pair_views_validation_and_activity() -> None:
    e = Env()
    a, b, c = e.issue(title="A"), e.issue(title="B"), e.issue(title="C")
    dep = e.ok("POST", f"/issues/{a['id']}/dependencies", json={"depends_on_issue_id": b["id"], "type": "blocks"})
    assert dep["type"] == "blocks" and dep["issue"]["identifier"] == "ACM-2"
    # 对方看到的是反向关系
    (seen,) = e.ok("GET", f"/issues/{b['id']}/dependencies")
    assert (seen["id"], seen["type"], seen["issue"]["id"]) == (dep["id"], "blocked_by", a["id"])
    e.ok("POST", f"/issues/{c['id']}/dependencies", json={"depends_on_issue_id": a["id"], "type": "related"})
    assert sorted(d["type"] for d in e.ok("GET", f"/issues/{a['id']}/dependencies")) == ["blocks", "related"]

    def code(issue_id: str, **body: Any) -> str:
        return e.req("POST", f"/issues/{issue_id}/dependencies", json=body).json()["code"]

    assert code(a["id"], depends_on_issue_id=a["id"], type="blocks") == "team_dependency_invalid"
    assert code(a["id"], depends_on_issue_id=b["id"], type="nope") == "team_dependency_invalid"
    # 同一对任务只能有一条（反方向写也算）
    assert code(b["id"], depends_on_issue_id=a["id"], type="blocked_by") == "team_dependency_exists"
    other = e.issue(space=e.new_space("Other", "other", "OTH"))
    assert code(a["id"], depends_on_issue_id=other["id"], type="blocks") == "team_dependency_invalid"
    # 外人 404
    assert e.req("GET", f"/issues/{a['id']}/dependencies", e.carol).status_code == 404

    assert ("dependency_added", {"type": "blocks", "issue_id": b["id"], "identifier": "ACM-2"}) in e.actions(a["id"])
    assert ("dependency_added", {"type": "blocked_by", "issue_id": a["id"], "identifier": "ACM-1"}) in e.actions(b["id"])
    updated = [ev for ev in e.events() if ev["type"] == "issue:updated" and ev["payload"]["changes"] == ["dependencies"]]
    assert {ev["payload"]["issue"]["id"] for ev in updated} == {a["id"], b["id"], c["id"]}

    # 删除：从哪一边删都行，必须属于这个任务
    assert e.req("DELETE", f"/issues/{c['id']}/dependencies/{dep['id']}").status_code == 404
    e.ok("DELETE", f"/issues/{b['id']}/dependencies/{dep['id']}", e.bob)
    assert e.ok("GET", f"/issues/{b['id']}/dependencies") == []
    assert ("dependency_removed", {"type": "blocks", "issue_id": b["id"], "identifier": "ACM-2"}) in e.actions(a["id"])
    # 删任务时依赖一并删
    e.ok("DELETE", f"/issues/{c['id']}")
    assert e.ok("GET", f"/issues/{a['id']}/dependencies") == []


def test_duplicate_mark_unmark_and_rules() -> None:
    e = Env()
    orig, dup, third = e.issue(title="orig"), e.issue(title="dup"), e.issue(title="third")
    r = e.req("PATCH", f"/issues/{dup['id']}", json={"duplicate_of_issue_id": orig["id"]})
    marked = r.json()["result"]
    assert marked["status"] == "cancelled" and marked["duplicate_of_issue_id"] == orig["id"]
    assert marked["duplicate_of"] == {"id": orig["id"], "identifier": "ACM-1", "title": "orig", "status": "todo"}
    assert e.ok("GET", f"/issues/{orig['id']}/duplicates")["duplicates"][0]["id"] == dup["id"]
    assert e.ok("GET", f"/issues/{dup['id']}/duplicates")["duplicate_of"]["id"] == orig["id"]
    acts = e.actions(dup["id"])
    assert ("duplicate_marked", {"original_id": orig["id"], "original_identifier": "ACM-1"}) in acts
    assert not [a for a, _ in acts if a == "status_changed"]  # 重复动态替代状态动态
    assert ("duplicate_added", {"duplicate_id": dup["id"], "duplicate_identifier": "ACM-2"}) in e.actions(orig["id"])

    def code(issue_id: str, **body: Any) -> str:
        return e.req("PATCH", f"/issues/{issue_id}", json=body).json().get("code", "")

    assert code(third["id"], duplicate_of_issue_id=third["id"]) == "team_issue_invalid"
    assert code(third["id"], duplicate_of_issue_id=orig["id"], status="done") == "team_issue_invalid"
    assert code(third["id"], duplicate_of_issue_id=None) == "team_issue_invalid"
    assert code(third["id"], duplicate_of_issue_id="tiss_nope") == "team_issue_duplicate_target_not_found"
    # 只有一层：目标不能是重复，被标过的任务不能再标
    assert code(third["id"], duplicate_of_issue_id=dup["id"]) == "team_issue_duplicate_target_is_duplicate"
    assert code(orig["id"], duplicate_of_issue_id=third["id"]) == "team_issue_has_duplicates"
    # POST 新建不接受
    assert e.issue(title="x", duplicate_of_issue_id=orig["id"])["duplicate_of"] is None

    # 改离 cancelled = 取消标记
    reopened = e.ok("PATCH", f"/issues/{dup['id']}", json={"status": "todo"})
    assert reopened["duplicate_of"] is None and reopened["duplicate_of_issue_id"] is None
    assert ("duplicate_unmarked", {"original_id": orig["id"], "original_identifier": "ACM-1", "to": "todo"}) \
        in e.actions(dup["id"])
    assert ("duplicate_removed", {"duplicate_id": dup["id"], "duplicate_identifier": "ACM-2"}) in e.actions(orig["id"])
    assert e.ok("GET", f"/issues/{orig['id']}/duplicates")["duplicates"] == []

    # 原任务删了：标记清掉并留痕
    e.ok("PATCH", f"/issues/{dup['id']}", json={"duplicate_of_issue_id": orig["id"]})
    e.ok("DELETE", f"/issues/{orig['id']}")
    after = e.ok("GET", f"/issues/{dup['id']}")
    assert after["status"] == "cancelled" and after["duplicate_of"] is None
    assert ("duplicate_unmarked", {"original_id": orig["id"], "original_identifier": "ACM-1",
                                   "reason": "original_deleted"}) in e.actions(dup["id"])


def test_issue_status_tool_duplicate_of() -> None:
    e = Env()
    emp = e.employee()
    orig, dup = e.issue(title="orig"), e.issue(title="dup")
    run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=run_id, space_id=e.space, employee_id=emp, kind="issue", issue_id=dup["id"],
                         status="running", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         originator_user_id=e.alice["id"], created_at=iso()))
        s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=emp, space_id=e.space,
                              expires_at=iso_after(3600), created_at=iso()))

    def call(args: dict) -> Any:
        return e.h.client.post("/team/node/v1/tool", json={"token": token, "name": "issue_status", "args": args},
                               headers=e.h.default_node["headers"])

    assert call({"issue_id": "ACM-2", "status": "done", "duplicate_of": "ACM-1"}).status_code == 400
    r = call({"issue_id": "ACM-2", "status": "cancelled", "duplicate_of": "ACM-1"})
    assert r.status_code == 200, r.text
    assert r.json()["result"]["duplicate_of"]["id"] == orig["id"]


def test_deliverables_files_versions_and_branches() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue()

    def upload(name: str, data: bytes = b"x") -> str:
        return e.ok("POST", f"/spaces/{e.space}/blobs", content=data,
                    headers={"X-Filename": name, "Content-Type": "text/plain"})["id"]

    v1, v2, other, desc = upload("report.md"), upload("report.md", b"yy"), upload("log.txt"), upload("brief.md")
    e.ok("PATCH", f"/issues/{issue['id']}", json={"attachment_ids": [desc]})  # 描述附件是输入，不算
    e.ok("POST", f"/issues/{issue['id']}/comments", json={"content": "v1", "attachment_ids": [v1]})
    e.ok("POST", f"/issues/{issue['id']}/comments", json={"content": "log", "attachment_ids": [other]})
    e.ok("POST", f"/issues/{issue['id']}/comments", json={"content": "v2", "attachment_ids": [v2]})
    with e.h.ctx.session() as s:
        for i, branch in enumerate(("agent/eve/ACM-1", "agent/eve/ACM-1", None)):
            s.add(tm.TeamRun(id=f"trun_{i}", space_id=e.space, employee_id=emp, kind="issue", issue_id=issue["id"],
                             status="completed", trigger_source="assign", coalesced_comment_ids_json=[],
                             delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                             branch_name=branch, created_at=f"2026-01-0{i + 1}T00:00:00Z"))
    got = e.ok("GET", f"/issues/{issue['id']}/deliverables")
    assert [f["latest"]["filename"] for f in got["files"]] == ["report.md", "log.txt"]
    assert [v["blob_id"] for v in got["files"][0]["versions"]] == [v1, v2]
    assert got["branches"] == [{"branch_name": "agent/eve/ACM-1", "run_id": "trun_1", "status": "completed",
                                "employee_id": emp, "employee_name": "Eve", "at": "2026-01-02T00:00:00Z"}]
    assert e.req("GET", f"/issues/{issue['id']}/deliverables", e.carol).status_code == 404


def test_search_groups_and_closed_last() -> None:
    e = Env()
    done = e.issue(title="login bug old", status="done")
    open_ = e.issue(title="login bug new")
    e.ok("POST", f"/issues/{open_['id']}/comments", json={"content": "the LOGIN page throws 500 after submit"})
    e.ok("POST", f"/spaces/{e.space}/projects", json={"title": "Login revamp"})
    e.employee("LoginBot")
    other = e.new_space("Other", "other", "OTH")
    e.issue(space=other, title="login elsewhere")

    got = e.ok("GET", f"/spaces/{e.space}/search?q=login")
    assert [i["id"] for i in got["issues"]] == [open_["id"], done["id"]]
    assert got["issues"][0]["identifier"] == "ACM-2"
    assert [p["title"] for p in got["projects"]] == ["Login revamp"]
    assert [x["name"] for x in got["employees"]] == ["LoginBot"]
    (c,) = got["comments"]
    assert c["issue_identifier"] == "ACM-2" and "LOGIN page" in c["snippet"]
    # 编号也能搜
    assert [i["identifier"] for i in e.ok("GET", f"/spaces/{e.space}/search?q=ACM-1")["issues"]] == ["ACM-1"]
    assert e.ok("GET", f"/spaces/{e.space}/search?q=")["issues"] == []
    assert e.req("GET", f"/spaces/{e.space}/search?q=login", e.carol).status_code == 404
