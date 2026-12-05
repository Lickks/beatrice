"""GitHub setup and event behavior through the public Team routes."""
from __future__ import annotations

import json
from uuid import uuid4
from urllib.parse import parse_qs, urlsplit

import pytest

from awb_cp.team import github_app as gh, github_vcs, models as tm, vcs
from test_team_vcs import Env

APP = gh.GitHubApp("beatrice-test", "123", "fixture", "client", "secret", "signing-test", "https://cp.example")
APPROVE_INSTALLATION = gh.GitHubApp.approve_installation
REPO = {"id": 812, "full_name": "acme/private", "private": True}
GRANT = {"812": {"name": "acme/private", "private": True}}
SHA = "a" * 40


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(gh.GitHubApp, "configured", lambda: APP)
    monkeypatch.setattr(gh.GitHubApp, "approve_installation", lambda _app, iid, code, **_kw: (iid, "acme", GRANT)
                        if (iid, code) == (99, "good") else (_ for _ in ()).throw(gh.forbidden()))
    e = Env(monkeypatch)
    yield e
    e.h.close()


def callback(env: Env, *, code: str = "good"):
    setup = env.call("POST", f"/spaces/{env.space}/github/connect")
    state = parse_qs(urlsplit(setup["url"]).query)["state"][0]
    install_params = {"installation_id": 99, "state": state}
    install = env.h.client.get("/team/hooks/github/setup", params=install_params, follow_redirects=False)
    assert install.status_code == 303
    assert env.h.client.get("/team/hooks/github/setup", params=install_params, follow_redirects=False).status_code == 404
    oauth = urlsplit(install.headers["location"])
    assert (oauth.netloc, oauth.path) == ("github.com", "/login/oauth/authorize")
    args = parse_qs(oauth.query)
    assert args["redirect_uri"] == ["https://cp.example/team/hooks/github/authorize"]
    assert args["state"] != [state]
    assert env.call("GET", f"/spaces/{env.space}/github/connect/{setup['id']}")["status"] == "pending"
    params = {"code": code, "state": args["state"][0], "installation_id": 100}
    response = env.h.client.get("/team/hooks/github/authorize", params=params)
    return setup, response, params


def hook(env: Env, event: str, payload: dict, *, valid: bool = True):
    import hmac

    raw = json.dumps({"installation": {"id": 99}, **payload}).encode()
    signature = "sha256=" + hmac.digest(APP.webhook_secret.encode(), raw, "sha256").hex()
    reply = env.h.client.post("/team/hooks/github", content=raw, headers={
        "X-GitHub-Event": event, "X-Hub-Signature-256": signature if valid else "sha256=bad",
        "X-GitHub-Delivery": str(uuid4()),
    })
    if reply.status_code == 202:
        github_vcs.drain_deliveries(env.h.ctx)
    return reply


def sample_pr(identifier: str, *, merged: bool = False, number: int = 42, sha: str = SHA):
    return {
        "number": number, "title": f"{identifier} demo", "body": "", "state": "closed" if merged else "open",
        "merged": merged, "updated_at": "2026-12-01T00:01:00Z" if merged else "2026-12-01T00:00:00Z",
        "head": {"sha": sha, "ref": "task", "repo": REPO},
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
    assert env.h.client.get("/team/hooks/github/authorize", params=params).status_code == 404
    assert env.call("GET", root + "/connect/" + setup["id"])["status"] == "connected"
    [connection] = env.call("GET", root, env.bob)["connections"]
    assert set(connection) == {"id", "account_login", "connected_by"}
    assert hook(env, "ping", {}, valid=False).status_code == 401
    assert hook(env, "ping", {}).status_code == 202
    with env.h.ctx.session() as session:
        assert vcs.space_gitlab_hosts(session, env.space) == ["https://gitlab.example.com"]


def test_connect_existing_installation_without_github_setup_callback(env: Env, monkeypatch: pytest.MonkeyPatch):
    path = f"/spaces/{env.space}/github"
    setup = env.call("POST", path + "/connect")
    start = urlsplit(setup["url"])
    state = parse_qs(start.query)["state"][0]
    assert (start.netloc, start.path) == ("cp.example", "/team/hooks/github/start")
    page = env.h.client.get(start.path, params={"state": state})
    assert page.status_code == 200 and "/installations/new?" in page.text and 'action="existing"' in page.text
    calls = []

    def installation(_app, repository):
        calls.append(repository)
        return 99

    monkeypatch.setattr(gh.GitHubApp, "repository_installation", installation)
    monkeypatch.setattr(gh.GitHubApp, "approve_installation", APPROVE_INSTALLATION)
    monkeypatch.setattr(gh.GitHubApp, "jwt", lambda _app: "jwt")
    replies = {
        "/login/oauth/access_token": {"access_token": "oauth-read"},
        "/app/installations/99": {"id": 99, "account": {"id": 22, "login": "acme", "type": "User"}},
        "/user": {"id": 22, "login": "acme"},
    }
    monkeypatch.setattr(gh, "request", lambda _host, target, *_args, **_kw: replies[target])
    monkeypatch.setattr(gh.GitHubApp, "repositories", lambda *_args: GRANT)
    address = "/team/hooks/github/existing"
    assert env.h.client.get(address, params={"state": state, "repository": "https://elsewhere.example/a/b"}).status_code == 404
    assert not calls
    selected = env.h.client.get(address, params={"state": state, "repository": REPO["full_name"]},
                                follow_redirects=False)
    assert selected.status_code == 303 and not calls
    oauth_state = parse_qs(urlsplit(selected.headers["location"]).query)["state"][0]
    reply = env.h.client.get("/team/hooks/github/authorize", params={"state": oauth_state, "code": "good"})
    assert reply.status_code == 200 and calls == [REPO["full_name"]]
    assert env.call("GET", path + "/connect/" + setup["id"])["status"] == "connected"
    assert len(env.call("GET", path)["connections"]) == 1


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
    assert APP.approve_installation(99, "code") == (99, "acme", GRANT)


def test_diff_uses_live_private_visibility_before_reading_files(env: Env, monkeypatch: pytest.MonkeyPatch):
    public_repo = {**REPO, "private": False}
    monkeypatch.setattr(gh.GitHubApp, "approve_installation", lambda _app, iid, _code, **_kw: (
        iid, "acme", {"812": {"name": REPO["full_name"], "private": False}}))
    callback(env)
    issue = env.issue()
    data = sample_pr(issue["identifier"])
    data["base"]["repo"] = public_repo
    monkeypatch.setattr(github_vcs, "read_pr", lambda *_args: ("read", "/pr", data))
    monkeypatch.setattr(github_vcs, "snapshot", lambda *_args: "")
    monkeypatch.setattr(gh, "request", lambda *_args, **_kw: data)
    issue_path = f"/issues/{issue['id']}/pull-requests"
    [pr] = env.call("POST", issue_path, json={"url": "https://github.com/acme/private/pull/42"})["pull_requests"]
    assert len(env.call("GET", issue_path, env.bob)["pull_requests"]) == 1
    # No provider webhook has reached Beatrice yet.
    data["base"]["repo"] = REPO
    monkeypatch.setattr(gh, "request", lambda *_args, **_kw: (_ for _ in ()).throw(
        AssertionError("must reject before fetching any files")))
    assert env.raw("GET", f"{issue_path}/{pr['id']}/diff", env.bob).status_code == 404
    assert not env.call("GET", issue_path, env.bob)["pull_requests"]


def test_reconcile_does_not_complete_after_repository_binding_removed(env: Env, monkeypatch: pytest.MonkeyPatch):
    callback(env)
    project = env.call("POST", f"/spaces/{env.space}/projects", json={"title": "Mixed"})
    resource = env.call("POST", f"/projects/{project['id']}/resources", json={
        "kind": "awb", "ref": {"source": "git", "git_url": "https://github.com/acme/private"},
    })
    issue = env.issue(project_id=project["id"])
    data = sample_pr(issue["identifier"])
    monkeypatch.setattr(github_vcs, "read_pr", lambda *_args: ("token", "/pr", data))
    monkeypatch.setattr(github_vcs, "snapshot", lambda *_args: "")
    monkeypatch.setattr(gh, "request", lambda *_args, **_kw: data)
    assert hook(env, "pull_request", {"repository": REPO, "number": 42}).status_code == 202
    env.mr(iid=42, title=issue["identifier"], state="merged")
    assert env.status(issue["id"]) != "done"
    env.call("DELETE", f"/project-resources/{resource['id']}")
    assert hook(env, "pull_request", {"repository": REPO, "number": 42}).status_code == 202
    assert env.status(issue["id"]) != "done"
    with env.h.ctx.session() as session:
        github = session.query(tm.TeamPullRequest).filter_by(provider="github", number=42).one()
        assert session.get(tm.TeamIssuePullRequest, (issue["id"], github.id)) is not None
    env.mr(iid=43, title=issue["identifier"], state="opened")
    env.mr(iid=43, title=issue["identifier"], state="merged")
    assert env.status(issue["id"]) != "done"


def test_missing_first_ci_snapshot_is_retried(env: Env, monkeypatch: pytest.MonkeyPatch):
    from datetime import timedelta

    from awb_cp.team.core import iso, now_dt

    callback(env)
    data = sample_pr("XX-1")
    monkeypatch.setattr(github_vcs, "read_pr", lambda *_args: ("token", "/pr", data))
    monkeypatch.setattr(gh, "request", lambda *_args, **_kw: data)
    monkeypatch.setattr(github_vcs, "snapshot", lambda *_args: None)
    assert hook(env, "pull_request", {"repository": REPO, "number": 42}).status_code == 202
    with env.h.ctx.session() as session:
        pr = session.query(tm.TeamPullRequest).filter_by(provider="github", number=42).one()
        assert not pr.ci_state and pr.github_snapshot_stale
        pr.conflict_checked_at = iso(now_dt() - timedelta(minutes=3))
    monkeypatch.setattr(github_vcs, "snapshot", lambda *_args: "passed")
    github_vcs.sweep_uncertain_snapshots(env.h.ctx)
    with env.h.ctx.session() as session:
        pr = session.query(tm.TeamPullRequest).filter_by(provider="github", number=42).one()
        assert pr.ci_state == "passed" and not pr.github_snapshot_stale


def test_installation_grants_reconcile_out_of_order_and_after_resume(env: Env, monkeypatch: pytest.MonkeyPatch):
    callback(env)
    ctx = env.h.ctx
    current = GRANT
    monkeypatch.setattr(gh.GitHubApp, "current_repositories", lambda *_args: current)
    github_vcs.install_event(ctx, APP, 99, "removed", removed={"812"})
    with ctx.session() as session:
        assert github_vcs.active_grants(session, env.space, 812)
    current = {}
    github_vcs.install_event(ctx, APP, 99, "suspend")
    with ctx.session() as session:
        assert not github_vcs.active_grants(session, env.space, 812)
        assert session.query(tm.TeamGitHubInstallation).count() == 1
    current = GRANT
    github_vcs.install_event(ctx, APP, 99, "unsuspend")
    # A retransmitted suspend must use GitHub's current installation state.
    github_vcs.install_event(ctx, APP, 99, "suspend")
    with ctx.session() as session:
        assert github_vcs.active_grants(session, env.space, 812)


def test_upstream_grant_expansion_needs_explicit_space_reauthorization(env: Env, monkeypatch: pytest.MonkeyPatch):
    from awb_cp.team.github_app import GitHubApp

    callback(env)
    expanded = {**GRANT, "813": {"name": "acme/new-private", "private": True}}
    monkeypatch.setattr(GitHubApp, "current_repositories", lambda *_args: expanded)
    github_vcs.install_event(env.h.ctx, APP, 99, "added")
    path = f"/spaces/{env.space}/github/pause"
    assert env.call("PUT", path, json={"paused": True}) == {"paused": True}
    assert env.call("PUT", path, json={"paused": False}) == {"paused": False}
    with env.h.ctx.session() as session:
        assert github_vcs.active_grants(session, env.space, 812)
        assert not github_vcs.active_grants(session, env.space, 813)

    monkeypatch.setattr(GitHubApp, "approve_installation", lambda _app, iid, _code, **_kw: (iid, "acme", expanded))
    _setup, result, _params = callback(env)
    assert result.status_code == 200
    with env.h.ctx.session() as session:
        assert github_vcs.active_grants(session, env.space, 813)
        assert session.query(tm.TeamGitHubInstallation).count() == 1


def test_delivery_ack_after_durable_write_and_retry(env: Env, monkeypatch: pytest.MonkeyPatch):
    import hmac

    from awb_cp.team.core import iso

    callback(env)
    raw = json.dumps({"installation": {"id": 99}, "repository": REPO, "number": 42,
                      "pull_request": {"body": "must not be retained"}}).encode()
    sign = "sha256=" + hmac.digest(APP.webhook_secret.encode(), raw, "sha256").hex()
    headers = {"X-GitHub-Event": "pull_request", "X-Hub-Signature-256": sign, "X-GitHub-Delivery": "delivery-1"}
    data = sample_pr("XX-1", merged=True)
    calls = []
    def read(*_args):
        calls.append(1)
        if len(calls) == 1:
            raise github_vcs.TeamError("temporary", "test_github_unavailable")
        return "token", "/pr", data
    monkeypatch.setattr(github_vcs, "read_pr", read)
    for _ in range(2):
        assert env.h.client.post("/team/hooks/github", content=raw, headers=headers).status_code == 202
    assert not calls
    github_vcs.drain_deliveries(env.h.ctx)
    with env.h.ctx.session() as session:
        row = session.get(tm.TeamGitHubDelivery, "delivery-1")
        assert row.attempts == 1 and row.next_attempt_at > iso()
        assert "pull_request" not in row.payload_json
        row.next_attempt_at = iso()
    github_vcs.drain_deliveries(env.h.ctx)
    with env.h.ctx.session() as session:
        row = session.get(tm.TeamGitHubDelivery, "delivery-1")
        assert row.attempts == 2 and row.next_attempt_at is None
        assert session.query(tm.TeamPullRequest).filter_by(provider="github", number=42).count() == 1


def test_legacy_github_feature_preserves_gitlab_wakeup_fingerprint(env: Env):
    from awb_cp.team.wakeups import _newly_met
    issue = env.issue()
    env.mr(iid=42, title=issue["identifier"], state="merged")
    with env.h.ctx.session() as s:
        rule = tm.TeamWakeup(space_id=env.space, issue_id=issue["id"],
                             created_by=env.alice["id"], condition_json={"type": "pull_request", "event": "merged"})
        _met, fingerprint, _obs, _diagnostic = env.h.ctx.services["wakeups"].evaluate(s, rule)
        assert fingerprint == "pr:42"
        assert not _newly_met("pr:42", fingerprint)


def test_space_repository_webhook_without_app(env: Env, monkeypatch: pytest.MonkeyPatch):
    import hmac

    from awb_cp.team import github_repository

    monkeypatch.setattr(gh.GitHubApp, "configured", lambda: None)
    root = f"/spaces/{env.space}"
    project = env.call("POST", root + "/projects", json={"title": "Private", "visibility": "private"})
    env.call("POST", f"/projects/{project['id']}/resources", json={
        "kind": "awb", "ref": {"source": "git", "git_url": "https://github.com/acme/private"},
    })
    issue = env.issue(project_id=project["id"])
    manual = env.issue(project_id=project["id"])
    data = sample_pr(issue["identifier"])
    request_body = {"repository_url": "https://github.com/acme/private", "access_token": "github_pat_test"}
    rejected = False

    def github_request(host, path, token, **options):
        assert host == gh.API and token == request_body["access_token"]
        if rejected:
            raise github_repository.token_rejected()
        if path == "/repos/acme/private":
            return REPO
        if path == "/repos/acme/private/pulls?per_page=1":
            return [data]
        if path == "/repos/acme/private/pulls/43":
            return {**data, "number": 43}
        assert path == "/repos/acme/private/pulls/42"
        return data

    monkeypatch.setattr(gh, "request", github_request)
    endpoint = root + "/github/repositories"
    assert env.raw("POST", endpoint, env.bob, json=request_body).status_code == 403
    assert env.raw("POST", endpoint, json=request_body).json()["code"] == "team_github_repository_https"
    response = env.h.client.post("https://cp.example/team/v1" + endpoint, json=request_body, headers=env.alice["headers"])
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    repo_route = endpoint + "/" + result["id"]
    view = lambda: env.call("GET", root + "/github", env.bob)["repositories"][0]
    assert view() == {"id": result["id"], "repository": "acme/private", "status": "pending"}
    with env.h.ctx.session() as session:
        row = session.get(tm.TeamGitHubRepositoryConnection, result["id"])
        assert request_body["access_token"] not in row.credentials and result["webhook_secret"] not in row.credentials

    def deliver(event, *, secret=None, repository=REPO):
        raw = json.dumps({"repository": repository, "number": 42}).encode()
        signed = "sha256=" + hmac.digest((secret or result["webhook_secret"]).encode(), raw, "sha256").hex()
        reply = env.h.client.post(urlsplit(result["webhook_url"]).path, content=raw, headers={
            "X-GitHub-Event": event, "X-GitHub-Delivery": str(uuid4()), "X-Hub-Signature-256": signed,
        })
        github_vcs.drain_deliveries(env.h.ctx)
        return reply.status_code

    assert deliver("ping", secret="wrong") == 401 and view()["status"] == "pending"
    assert deliver("ping", repository={**REPO, "id": 813}) == 422
    assert deliver("ping") == 202 and view()["status"] == "connected"
    env.call("POST", f"/issues/{manual['id']}/pull-requests", json={"url": "https://github.com/acme/private/pull/43"})
    assert env.prs(manual["id"])["pull_requests"][0]["number"] == 43
    assert deliver("pull_request") == 202
    [pr] = env.prs(issue["id"])["pull_requests"]
    assert (pr["provider"], pr["ci_state"], pr["merge_status"]) == ("github", "", "mergeable")
    assert env.raw("GET", f"/issues/{issue['id']}/pull-requests", env.bob).status_code == 404
    data.update(sample_pr(issue["identifier"], merged=True))
    assert deliver("pull_request") == 202 and env.status(issue["id"]) == "done"
    rejected = True
    assert deliver("pull_request") == 202 and view()["status"] == "token_invalid"
    assert not env.prs(issue["id"])["pull_requests"]
    rejected = False
    env.call("PUT", repo_route + "/token", json={"access_token": request_body["access_token"]})
    assert view()["status"] == "connected"
    env.call("DELETE", repo_route)
    assert deliver("pull_request") == 404
    with env.h.ctx.session() as session:
        assert session.get(tm.TeamIssuePullRequest, (issue["id"], pr["id"])) is not None
