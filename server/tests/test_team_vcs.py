"""第 22 项：GitLab 集成（连接、webhook 镜像、自动关联、合并后改状态、CI、手动关联 / 移除、工具）。

webhook 请求体取自 GitLab 官方文档的 Merge request / Pipeline 事件样例（只保留用到的字段）。
"""

from __future__ import annotations

from typing import Any

import pytest
from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import RunIdentity
from team_harness import TeamHarness


def mr_hook(iid: int = 1, *, title: str = "MS-Viewer", description: str = "", state: str = "opened",
            branch: str = "ms-viewer", sha: str = "da1560886d4f094c3e6c9ef40349f7d38b5d27d7",
            updated_at: str = "2013-12-03 17:23:34 UTC", project: str = "gitlabhq/gitlab-test",
            draft: bool = False) -> dict[str, Any]:
    return {
        "object_kind": "merge_request",
        "event_type": "merge_request",
        "user": {"id": 1, "name": "Administrator", "username": "root", "avatar_url": "http://x/avatar.png"},
        "project": {"id": 1, "name": "Gitlab Test", "web_url": f"http://example.com/{project}",
                    "path_with_namespace": project},
        "object_attributes": {
            "id": 99, "iid": iid, "target_branch": "master", "source_branch": branch, "title": title,
            "description": description, "state": state, "draft": draft, "work_in_progress": draft,
            "created_at": "2013-12-03T17:23:34Z", "updated_at": updated_at,
            "url": f"http://example.com/{project}/-/merge_requests/{iid}",
            "last_commit": {"id": sha, "message": "fixed readme"},
            "action": "open",
        },
    }


def pipeline_hook(*, sha: str = "da1560886d4f094c3e6c9ef40349f7d38b5d27d7", status: str = "success",
                  ref: str = "ms-viewer", project: str = "gitlabhq/gitlab-test", mr_iid: int | None = None,
                  finished_at: str = "2016-08-12 15:26:29 UTC") -> dict[str, Any]:
    body: dict[str, Any] = {
        "object_kind": "pipeline",
        "object_attributes": {
            "id": 31, "iid": 3, "ref": ref, "tag": False, "sha": sha, "status": status,
            "created_at": "2016-08-12 15:23:28 UTC", "finished_at": finished_at,
            "url": f"http://example.com/{project}/-/pipelines/31",
        },
        "project": {"id": 1, "web_url": f"http://example.com/{project}", "path_with_namespace": project},
    }
    if mr_iid is not None:
        body["merge_request"] = {"id": 1, "iid": mr_iid}
    return body


class Env:
    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(vcs, "gitlab_user", lambda url, token: "bot" if token == "glpat-ok" else
                            (_ for _ in ()).throw(vcs.TeamError("GitLab rejected the access token",
                                                                "team_vcs_unauthorized")))
        self.h = h = TeamHarness()
        self.alice, self.bob = h.add_user("alice"), h.add_user("bob")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        self.call("POST", f"/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"})
        conn = self.call("POST", f"/spaces/{self.space}/vcs/connections",
                         json={"instance_url": "https://gitlab.example.com/", "access_token": "glpat-ok"})
        self.conn, self.secret = conn["id"], conn["webhook_secret"]

    def raw(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.raw(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def hook(self, event: str, body: dict, *, token: str | None = None, conn: str | None = None) -> Any:
        return self.h.client.post(f"/team/hooks/vcs/{conn or self.conn}", json=body, headers={
            "X-Gitlab-Event": event, "X-Gitlab-Token": self.secret if token is None else token})

    def mr(self, **kw: Any) -> None:
        r = self.hook("Merge Request Hook", mr_hook(**kw))
        assert r.status_code == 202, r.text

    def issue(self, **body: Any) -> dict:
        return self.call("POST", f"/spaces/{self.space}/issues", json={"title": "T", **body})

    def status(self, issue_id: str) -> str:
        return self.call("GET", f"/issues/{issue_id}")["status"]

    def prs(self, issue_id: str) -> dict:
        return self.call("GET", f"/issues/{issue_id}/pull-requests")


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch) -> Env:
    e = Env(monkeypatch)
    yield e
    e.h.close()


def test_connection_create_list_rotate_delete(env: Env) -> None:
    listed = env.call("GET", f"/spaces/{env.space}/vcs/connections", env.bob)
    assert [c["instance_url"] for c in listed] == ["https://gitlab.example.com"]
    assert listed[0]["account_login"] == "bot"
    assert listed[0]["webhook_url"].endswith(f"/team/hooks/vcs/{env.conn}")
    assert "access_token" not in listed[0] and "webhook_secret" not in listed[0]
    # 成员不能连；令牌被拒照实报
    assert env.raw("POST", f"/spaces/{env.space}/vcs/connections", env.bob,
                   json={"instance_url": "https://g.x", "access_token": "glpat-ok"}).status_code == 403
    bad = env.raw("POST", f"/spaces/{env.space}/vcs/connections",
                  json={"instance_url": "https://g.x", "access_token": "nope"})
    assert bad.status_code == 400 and bad.json()["code"] == "team_vcs_unauthorized"
    # 同一实例再连 = 轮换密钥，不新增连接
    again = env.call("POST", f"/spaces/{env.space}/vcs/connections",
                     json={"instance_url": "gitlab.example.com", "access_token": "glpat-ok"})
    assert again["id"] == env.conn and again["webhook_secret"] != env.secret
    assert env.hook("Merge Request Hook", mr_hook()).status_code == 401
    rotated = env.call("POST", f"/vcs/connections/{env.conn}/rotate-webhook")
    env.secret = rotated["webhook_secret"]
    assert env.hook("Merge Request Hook", mr_hook()).status_code == 202
    env.call("DELETE", f"/vcs/connections/{env.conn}")
    assert env.call("GET", f"/spaces/{env.space}/vcs/connections") == []
    with env.h.ctx.session() as s:
        assert s.scalars(select(tm.TeamPullRequest)).all() == []


def test_webhook_rejects_bad_token_and_unknown_connection(env: Env) -> None:
    assert env.hook("Merge Request Hook", mr_hook(), token="wrong").status_code == 401
    assert env.hook("Merge Request Hook", mr_hook(), token="").status_code == 401
    assert env.hook("Merge Request Hook", mr_hook(), conn="tvcs_nope").status_code == 404
    with env.h.ctx.session() as s:
        assert s.scalars(select(tm.TeamPullRequest)).all() == []


def test_mr_open_links_then_merge_moves_issue_to_done(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=12, title=f"ACM-{issue['number']} Fix login redirect", branch="feature/x")
    data = env.prs(issue["id"])
    [pr] = data["pull_requests"]
    assert (pr["number"], pr["state"], pr["repo"], pr["link_source"]) == (12, "open", "gitlabhq/gitlab-test", "title")
    assert (pr["repo_owner"], pr["repo_name"], pr["author_login"]) == ("gitlabhq", "gitlab-test", "root")
    assert data["auto_complete"]["state"] == "waiting" and data["auto_complete"]["pull_requests"] == "!12"
    env.mr(iid=12, title=f"ACM-{issue['number']} Fix login redirect", branch="feature/x", state="merged",
           updated_at="2013-12-04 10:00:00 UTC")
    assert env.status(issue["id"]) == "done"
    with env.h.ctx.session() as s:
        acts = {a.action: a for a in s.scalars(select(tm.TeamActivity).where(tm.TeamActivity.issue_id == issue["id"]))}
        assert acts["pr_auto_completed"].actor_type == "system"
        assert acts["pr_auto_completed"].details_json["pull_requests"] == "!12"
        assert s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue["id"])).all() == []


def test_identifier_rules(env: Env) -> None:
    a, b, c, d = env.issue(), env.issue(), env.issue(), env.issue()
    env.mr(iid=1, title="Refactor", branch=f"acm-{a['number']}-fix")                    # 分支，大小写不敏感
    env.mr(iid=2, title="Docs", description=f"Closes ACM-{b['number']}")                # 正文紧跟关闭关键字
    env.mr(iid=3, title="Docs", description=f"Related to ACM-{c['number']}")            # 普通提及不关联
    env.mr(iid=4, title="Docs", description=f"Fix login ACM-{d['number']}")             # 不紧邻不关联
    env.mr(iid=5, title=f"OTHER-{a['number']} cross space")                             # 别的前缀不关联
    assert [p["number"] for p in env.prs(a["id"])["pull_requests"]] == [1]
    assert [p["number"] for p in env.prs(b["id"])["pull_requests"]] == [2]
    assert env.prs(c["id"])["pull_requests"] == [] and env.prs(d["id"])["pull_requests"] == []


def test_title_change_drops_auto_link_only_while_open(env: Env) -> None:
    a, b = env.issue(), env.issue()
    env.mr(iid=7, title=f"ACM-{a['number']} x", updated_at="2013-12-03 17:00:00 UTC")
    env.mr(iid=7, title="renamed", updated_at="2013-12-03 18:00:00 UTC")
    assert env.prs(a["id"])["pull_requests"] == []
    env.mr(iid=8, title=f"ACM-{b['number']} y", updated_at="2013-12-03 17:00:00 UTC")
    env.mr(iid=8, title="renamed", state="merged", updated_at="2013-12-03 18:00:00 UTC")
    assert [p["number"] for p in env.prs(b["id"])["pull_requests"]] == [8]
    # 旧事件重投（更早的 updated_at）不覆盖新状态
    env.mr(iid=8, title=f"ACM-{b['number']} y", state="opened", updated_at="2013-12-03 17:00:00 UTC")
    assert env.prs(b["id"])["pull_requests"][0]["state"] == "merged"


def test_excluded_pr_is_not_relinked_and_manual_link_restores(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=3, title=f"ACM-{issue['number']} work")
    pr_id = env.prs(issue["id"])["pull_requests"][0]["id"]
    after = env.call("DELETE", f"/issues/{issue['id']}/pull-requests/{pr_id}")
    assert after["pull_requests"] == []
    env.mr(iid=3, title=f"ACM-{issue['number']} work again", updated_at="2013-12-05 00:00:00 UTC")
    assert env.prs(issue["id"])["pull_requests"] == []
    # 粘贴 URL 手动关联（带 /diffs 和查询串也认）
    linked = env.call("POST", f"/issues/{issue['id']}/pull-requests",
                      json={"url": "http://example.com/gitlabhq/gitlab-test/-/merge_requests/3/diffs?x=1"})
    assert [(p["number"], p["link_source"]) for p in linked["pull_requests"]] == [(3, "manual")]
    missing = env.raw("POST", f"/issues/{issue['id']}/pull-requests",
                      json={"url": "http://example.com/gitlabhq/gitlab-test/-/merge_requests/99"})
    assert missing.status_code == 404


def test_all_prs_must_merge_and_settings(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=1, title=f"ACM-{issue['number']} part 1")
    env.mr(iid=2, title=f"ACM-{issue['number']} part 2")
    env.mr(iid=1, title=f"ACM-{issue['number']} part 1", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    assert env.status(issue["id"]) == "in_progress"
    assert env.prs(issue["id"])["auto_complete"]["state"] == "waiting"
    assert env.prs(issue["id"])["auto_complete"]["pull_requests"] == "!2"
    # 空间设置不改变：合并后状态不动，也不出说明
    env.call("PATCH", f"/spaces/{env.space}", json={"settings": {"pr_merge_status": "none"}})
    env.mr(iid=2, title=f"ACM-{issue['number']} part 2", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    assert env.status(issue["id"]) == "in_progress"
    assert env.prs(issue["id"])["auto_complete"]["state"] == "workspace_disabled"


def test_custom_target_and_per_issue_disable(env: Env) -> None:
    env.call("PATCH", f"/spaces/{env.space}", json={"settings": {"pr_merge_status": "in_review"}})
    a, b = env.issue(status="in_progress"), env.issue(status="in_progress")
    env.call("PUT", f"/issues/{b['id']}/pr-auto-complete", json={"disabled": True})
    env.mr(iid=1, title=f"ACM-{a['number']} ACM-{b['number']}")
    data = env.prs(a["id"])["auto_complete"]
    assert data["target_status"] == "in_review" and data["target_status_name"] == "In Review"
    env.mr(iid=1, title=f"ACM-{a['number']} ACM-{b['number']}", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    assert env.status(a["id"]) == "in_review"
    assert env.status(b["id"]) == "in_progress"
    assert env.prs(b["id"])["auto_complete"]["state"] == "issue_disabled"


def test_auto_link_switch_off(env: Env) -> None:
    env.call("PATCH", f"/spaces/{env.space}", json={"settings": {"vcs_auto_link": False}})
    issue = env.issue()
    env.mr(iid=1, title=f"ACM-{issue['number']} x")
    assert env.prs(issue["id"])["pull_requests"] == []


def test_pipeline_updates_ci(env: Env) -> None:
    issue = env.issue()
    env.mr(iid=4, title=f"ACM-{issue['number']} ci", sha="aaa")
    assert env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="running",
                                                   finished_at="")).status_code == 202
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "pending"
    env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="failed", finished_at="2016-08-12 15:30:00 UTC"))
    pr = env.prs(issue["id"])["pull_requests"][0]
    assert pr["ci_state"] == "failed" and pr["ci_url"].endswith("/-/pipelines/31")
    # 同一 commit 的旧事件重投不回退
    env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="success", finished_at="2016-08-12 15:00:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "failed"
    # 推了新 commit：流水线先到（按 MR iid 对上），MR 事件后到时显示
    env.hook("Pipeline Hook", pipeline_hook(sha="bbb", status="canceled", mr_iid=4, ref="other",
                                            finished_at="2016-08-12 16:00:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == ""   # 属于还没到的 head bbb，先不显示
    env.mr(iid=4, title=f"ACM-{issue['number']} ci", sha="bbb", updated_at="2013-12-05 00:00:00 UTC")
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "failed"   # canceled → failed，属于 bbb
    # 旧 commit 的流水线晚到不覆盖当前 head 的结果
    env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="success", finished_at="2016-08-12 15:40:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "failed"
    env.hook("Pipeline Hook", pipeline_hook(sha="bbb", status="skipped", finished_at="2016-08-13 00:00:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "passed"


def test_draft_and_subgroup_namespace(env: Env) -> None:
    issue = env.issue()
    env.mr(iid=9, title=f"Draft: ACM-{issue['number']}", project="grp/sub/repo")
    [pr] = env.prs(issue["id"])["pull_requests"]
    assert (pr["state"], pr["repo_owner"], pr["repo_name"]) == ("draft", "grp/sub", "repo")


def test_unlink_last_open_pr_completes(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=1, title=f"ACM-{issue['number']} a")
    env.mr(iid=2, title=f"ACM-{issue['number']} b")
    env.mr(iid=1, title=f"ACM-{issue['number']} a", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    open_pr = next(p for p in env.prs(issue["id"])["pull_requests"] if p["number"] == 2)
    env.call("DELETE", f"/issues/{issue['id']}/pull-requests/{open_pr['id']}")
    assert env.status(issue["id"]) == "done"


def test_outsider_and_tool(env: Env) -> None:
    issue = env.issue()
    env.mr(iid=5, title=f"ACM-{issue['number']} tool")
    carol = env.h.add_user("carol")
    assert env.raw("GET", f"/issues/{issue['id']}/pull-requests", carol).status_code == 404
    assert env.raw("GET", f"/spaces/{env.space}/vcs/connections", carol).status_code == 404
    spec = env.h.ctx.tools.get("issue_pull_requests")
    ident = RunIdentity(run_id="r", employee_id="e", space_id=env.space, issue_id=None, chat_id=None,
                        originator_user_id=None)
    with env.h.ctx.session() as s:
        out = spec.handler(s, env.h.ctx, ident, {"issue_id": f"ACM-{issue['number']}"})
    assert [p["number"] for p in out["pull_requests"]] == [5]
    assert out["auto_complete"]["summary"].startswith("Waiting for !5")


def test_gitlab_time_formats() -> None:
    assert vcs.gitlab_time("2017-09-20 08:31:45 UTC").isoformat() == "2017-09-20T08:31:45+00:00"
    assert vcs.gitlab_time("2017-09-20 16:31:45 +0800").hour == 16
    assert vcs.gitlab_time("2013-12-03T17:23:34Z").year == 2013
    assert vcs.gitlab_time("garbage") is None


def test_auto_complete_failure_is_best_effort(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_cp.team import issues as issues_svc

    issue = env.issue(status="in_progress")
    env.mr(iid=5, title=f"ACM-{issue['number']} x", branch="f/x")

    def boom(*_a: Any, **_kw: Any) -> None:
        raise RuntimeError("target status gone")

    monkeypatch.setattr(issues_svc, "update_issue", boom)
    env.mr(iid=5, title=f"ACM-{issue['number']} x", branch="f/x", state="merged", updated_at="2013-12-04 10:00:00 UTC")
    assert env.status(issue["id"]) == "in_progress"
    assert env.prs(issue["id"])["pull_requests"][0]["state"] == "merged"  # 关联 / webhook 本身照常落库
    with env.h.ctx.session() as s:
        assert "pr_auto_completed" not in {a.action for a in s.scalars(
            select(tm.TeamActivity).where(tm.TeamActivity.issue_id == issue["id"]))}
