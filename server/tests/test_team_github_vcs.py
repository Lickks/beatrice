"""GitHub setup and event behavior through the public Team routes."""
from __future__ import annotations

import json
from urllib.parse import parse_qs, urlsplit

import pytest

from awb_cp.team import github_app as gh, github_vcs, models as tm, vcs
from test_team_vcs import Env

APP = gh.GitHubApp("beatrice-test", "123", "fixture", "client", "secret", "signing-test", "https://cp.example")
REPO = {"id": 812, "full_name": "acme/private", "private": True}
GRANT = {"812": {"name": "acme/private", "private": True}}
SHA = "a" * 40


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(gh.GitHubApp, "configured", lambda: APP)
    monkeypatch.setattr(gh.GitHubApp, "approve_installation", lambda _app, iid, code: ("acme", GRANT)
                        if (iid, code) == (99, "good") else (_ for _ in ()).throw(gh.forbidden()))
    e = Env(monkeypatch)
    yield e
    e.h.close()


def callback(env: Env, *, code: str = "good"):
    setup = env.call("POST", f"/spaces/{env.space}/github/connect")
    state = parse_qs(urlsplit(setup["url"]).query)["state"][0]
    callback_url = "/team/hooks/github/setup"
    params = {"installation_id": 99, "code": code, "state": state}
    response = env.h.client.get(callback_url, params=params)
    return setup, response, params


def hook(env: Env, event: str, payload: dict, *, valid: bool = True):
    import hmac

    raw = json.dumps({"installation": {"id": 99}, **payload}).encode()
    signature = "sha256=" + hmac.digest(APP.webhook_secret.encode(), raw, "sha256").hex()
    return env.h.client.post("/team/hooks/github", content=raw, headers={
        "X-GitHub-Event": event, "X-Hub-Signature-256": signature if valid else "sha256=bad",
    })


def sample_pr(identifier: str, *, merged: bool = False, number: int = 42, sha: str = SHA):
    return {
        "number": number, "title": f"{identifier} demo", "body": "", "state": "closed" if merged else "open",
        "merged": merged, "updated_at": "2026-12-01T00:01:00Z" if merged else "2026-12-01T00:00:00Z",
        "head": {"sha": sha, "ref": "task"},
        "base": {"repo": REPO, "sha": "b" * 40, "ref": "main"},
        "mergeable_state": "clean", "changed_files": 1, "additions": 4, "deletions": 2,
    }


def test_authorization_one_use_and_role(env: Env):
    root = f"/spaces/{env.space}/github"
    assert env.raw("POST", root + "/connect", env.bob).status_code == 403
    denied, failed, _ = callback(env, code="denied")
    assert "authorization failed" in failed.text
    assert env.call("GET", root + "/connect/" + denied["id"])["status"] == "failed"
    setup, response, params = callback(env)
    assert response.status_code == 200
    assert env.h.client.get("/team/hooks/github/setup", params=params).status_code == 404
    assert env.call("GET", root + "/connect/" + setup["id"])["status"] == "connected"
    [connection] = env.call("GET", root, env.bob)["connections"]
    assert set(connection) == {"id", "account_login", "connected_by"}
    assert hook(env, "ping", {}, valid=False).status_code == 401
    assert hook(env, "ping", {}).status_code == 202
    with env.h.ctx.session() as session:
        assert vcs.space_gitlab_hosts(session, env.space) == ["https://gitlab.example.com"]


def test_repository_scoped_pr_and_revocation(env: Env, monkeypatch: pytest.MonkeyPatch):
    callback(env)
    root = f"/spaces/{env.space}"
    project = env.call("POST", root + "/projects", json={"title": "Private", "visibility": "private"})
    env.call("POST", f"/projects/{project['id']}/resources", json={
        "kind": "awb", "ref": {"source": "git", "git_url": "https://github.com/acme/private"},
    })
    issue = env.issue(project_id=project["id"])
    public_issue = env.issue()
    data = sample_pr(issue["identifier"])
    data["body"] = f"Closes {public_issue['identifier']}"
    monkeypatch.setattr(github_vcs, "read_pr", lambda *_args: ("token", "/repos/acme/private/pulls/42", data))
    monkeypatch.setattr(github_vcs, "snapshot", lambda *_args: "passed")
    monkeypatch.setattr(gh, "request", lambda *_args, **_kw: data)
    assert hook(env, "pull_request", {"repository": REPO, "number": 42}).status_code == 202
    assert hook(env, "pull_request", {"repository": REPO, "number": 42}).status_code == 202
    [pr] = env.prs(issue["id"])["pull_requests"]
    assert (pr["provider"], pr["ci_state"], pr["merge_status"]) == ("github", "passed", "mergeable")
    assert not env.prs(public_issue["id"])["pull_requests"]
    env.call("POST", f"/issues/{public_issue['id']}/pull-requests", json={"url": pr["html_url"]})
    visible = env.call("GET", f"/issues/{public_issue['id']}", env.bob)
    assert visible["merge_request_count"] == 0 and not visible["merge_requests"]
    assert not env.call("GET", f"/issues/{public_issue['id']}/pull-requests", env.bob)["pull_requests"]
    data.update(sample_pr(issue["identifier"], merged=True))
    assert hook(env, "pull_request", {"repository": REPO, "number": 42}).status_code == 202
    assert env.status(issue["id"]) == "done"
    assert env.status(public_issue["id"]) != "done"
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == ""

    [connection] = env.call("GET", root + "/github")["connections"]
    env.call("DELETE", root + "/github/connections/" + connection["id"])
    assert not env.prs(issue["id"])["pull_requests"]
    with env.h.ctx.session() as session:
        assert session.get(tm.TeamPullRequest, pr["id"]).state == "merged"
        assert session.get(tm.TeamIssuePullRequest, (issue["id"], pr["id"])) is not None


def test_ci_empty_old_and_replaced_runs():
    assert github_vcs.check_state([], []) == ""
    assert github_vcs.check_state([
        {"id": 12, "name": "Tests", "app": {"id": 7}, "status": "completed", "conclusion": "cancelled"},
        {"id": 13, "name": "Tests", "app": {"id": 7}, "status": "completed", "conclusion": "success"},
    ], []) == "passed"
    assert github_vcs.check_state([], [{"state": "failure"}, {"state": "success"}]) == "failed"


def test_github_provider_columns_upgrade_old_rows():
    from sqlalchemy import create_engine, text
    from awb_cp.control_store import ControlStore
    from awb_cp.team.core import iso

    engine = create_engine("sqlite://", future=True)
    control = ControlStore(engine=engine)
    stamp = iso()
    with control._session() as session:
        session.add(tm.TeamPullRequest(id="old", connection_id="conn", space_id="space", repo="old/repo",
                                       number=42, created_at=stamp, updated_at=stamp))
    with engine.begin() as db:
        for name in ("provider", "github_repo_id", "github_private", "github_base", "github_snapshot_stale"):
            db.execute(text(f"ALTER TABLE team_pull_requests DROP COLUMN {name}"))
    control = ControlStore(engine=engine)
    with control._session() as session:
        row = session.get(tm.TeamPullRequest, "old")
        assert row.provider == "gitlab" and not row.github_private and row.github_repo_id is None


def test_installation_requires_git_hub_repository_admin(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(gh.GitHubApp, "jwt", lambda _app: "jwt")
    replies = {
        "/login/oauth/access_token": {"access_token": "oauth-read"},
        "/app/installations/99": {"id": 99, "account": {"id": 12, "login": "acme", "type": "Organization"}},
        "/user": {"id": 22, "login": "admin"},
    }
    monkeypatch.setattr(gh, "request", lambda _host, path, *_args, **_kwargs: replies[path])
    monkeypatch.setattr(gh.GitHubApp, "repositories", lambda _app, _iid: GRANT)
    managed = [{"id": 812, "permissions": {"admin": False}}]
    monkeypatch.setattr(gh, "paginate", lambda *_args, **_kwargs: managed)
    with pytest.raises(github_vcs.TeamError, match="permission"):
        APP.approve_installation(99, "code")
    managed[0]["permissions"]["admin"] = True
    assert APP.approve_installation(99, "code") == ("acme", GRANT)
