"""Team GitHub App setup, repository grants and read-only PR projection."""
from __future__ import annotations

import asyncio
import hmac
import logging
import re
from datetime import timedelta
from html import escape
from typing import Any
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, Body, Depends, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from sqlalchemy import delete, or_, select, update
from sqlalchemy.orm import Session
from starlette.datastructures import QueryParams

from awb_common import json_codec
from awb_cp.team import github_app as gh, models as tm, project_access as access, vcs
from awb_cp.team.core import (
    TeamContext, TeamError, TeamNotFound, insert_if_absent, iso, new_id, new_token, now_dt, ok, publish,
    require_admin, require_member, sha256_hex, user_dependency, wake_job,
)

log = logging.getLogger(__name__)
NAME = re.compile(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+")
SHA = re.compile(r"[a-f0-9]{40,64}")
SETUP_LIFETIME = timedelta(minutes=15)
SETUP_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
_DELIVERY_JOB = "team-github-deliveries"


def unavailable() -> TeamError:
    return TeamError("GitHub App is not configured", "team_github_unconfigured", status=503)


def not_found() -> TeamNotFound:
    return TeamNotFound("GitHub connection or pull request not found", "team_vcs_pr_not_found")


def paused(space: tm.TeamSpace | None) -> bool:
    return space is None or (space.settings_json or {}).get("vcs_github_paused") is True


def active_grants(session: Session, space_id: str, repo_id: int | None) -> list[tm.TeamGitHubInstallation]:
    return [row for row in session.scalars(select(tm.TeamGitHubInstallation).where(
        tm.TeamGitHubInstallation.space_id == space_id).order_by(tm.TeamGitHubInstallation.id))
        if str(repo_id) in row.repositories]


def repository_grant(session: Session, space_id: str, repo_id: int | None) -> tm.TeamGitHubRepositoryConnection | None:
    C = tm.TeamGitHubRepositoryConnection
    return session.scalar(select(C).where(C.space_id == space_id, C.repository_id == repo_id, C.status == "connected"))


def can_refresh(session: Session, pr: tm.TeamPullRequest, *, checks: bool = False) -> bool:
    if paused(session.get(tm.TeamSpace, pr.space_id)):
        return False
    return bool(
        (gh.GitHubApp.configured() is not None and active_grants(session, pr.space_id, pr.github_repo_id))
        or (not checks and repository_grant(session, pr.space_id, pr.github_repo_id))
    )


def update_grants(session: Session, binding: tm.TeamGitHubInstallation,
                  repositories: dict[str, gh.RepositoryGrant]) -> None:
    binding.repositories = {repo_id: repositories[repo_id]
                            for repo_id in binding.approved_repo_ids if repo_id in repositories}
    binding.updated_at = iso()
    for private in (True, False):
        matching = [int(repo_id) for repo_id, repo in binding.repositories.items() if repo["private"] == private]
        if matching:
            session.execute(update(tm.TeamPullRequest).where(
                tm.TeamPullRequest.space_id == binding.space_id, tm.TeamPullRequest.github_repo_id.in_(matching)
            ).values(github_private=private))


def read_pr(app: gh.GitHubApp, installation: int, repo_id: int, repo: str, number: int) -> tuple[str, str, dict]:
    return read_pr_with_token(app.installation_token(installation), repo_id, repo, number)


def read_pr_with_token(token: str, repo_id: int, repo: str, number: int, *,
                       repository_token: bool = False) -> tuple[str, str, dict]:
    base = f"/repos/{quote(repo, safe='/')}"
    path = f"{base}/pulls/{number}"
    pr = (gh.request(gh.API, path, token, repository_token=True) if repository_token
          else gh.request(gh.API, path, token))
    if (not isinstance(pr, dict) or (pr.get("base", {}).get("repo") or {}).get("id") != repo_id
            or pr.get("number") != number or not SHA.fullmatch(str((pr.get("head") or {}).get("sha", "")))):
        raise not_found()
    return token, path, pr


def revision(pr: dict) -> tuple:
    base = pr["base"]
    return pr["head"]["sha"], base.get("ref"), base.get("sha"), pr.get("updated_at"), pr.get("state")


def check_state(checks: list[dict], statuses: list[dict]) -> str:
    latest: dict[tuple, dict] = {}
    for check in checks:
        key = ((check.get("app") or {}).get("id"), check.get("name"))
        if key not in latest or int(check.get("id", 0)) > int(latest[key].get("id", 0)):
            latest[key] = check
    results = [
        "pending" if check.get("status") != "completed" else
        "passed" if check.get("conclusion") in ("success", "neutral", "skipped") else "failed"
        for check in latest.values()
    ]
    results.extend({"success": "passed", "failure": "failed", "error": "failed"}.get(
        status.get("state"), "pending") for status in statuses)
    return next((state for state in ("failed", "pending", "passed") if state in results), "")


def snapshot(token: str, path: str, pr: dict) -> str | None:
    if pr.get("state") != "open":
        return ""
    sha = pr["head"]["sha"]
    repo_path = path.rsplit("/pulls/", 1)[0]
    try:
        checks = gh.paginate(f"{repo_path}/commits/{sha}/check-runs?filter=latest", token, "check_runs")
        statuses = gh.paginate(f"{repo_path}/commits/{sha}/status", token, "statuses")
    except TeamError:
        return None
    return check_state(checks, statuses)


def _refresh_event(session: Session, space_id: str) -> None:
    # An invalidation is sufficient. The data query rechecks visibility without broadcasting private metadata.
    publish(session, "pull_request:updated", {}, space_id=space_id)


def _mirror_row(session: Session, space_id: str, repo_id: int, number: int, data: dict,
                grant: gh.RepositoryGrant, stamp: str) -> tuple[tm.TeamPullRequest, bool]:
    key = sha256_hex(f"github:{space_id}:{repo_id}")
    pr_id = "tpr_" + sha256_hex(f"{key}:{number}")[:48]
    pr = session.get(tm.TeamPullRequest, pr_id, with_for_update=True)
    if pr is not None and (pr.updated_at > stamp or (pr.pr_updated_at or "") > (data.get("updated_at") or "")):
        return pr, False
    if pr is None:
        pr = tm.TeamPullRequest(id=pr_id, space_id=space_id, provider="github", connection_id=key,
                                github_repo_id=repo_id, number=number, created_at=stamp)
        session.add(pr)
    pr.repo = data["base"]["repo"]["full_name"]
    if not isinstance(pr.repo, str) or len(pr.repo) > 512 or not NAME.fullmatch(pr.repo):
        raise not_found()
    pr.github_private = grant["private"] or data["base"]["repo"].get("private") is not False
    pr.html_url = f"{gh.GITHUB}/{pr.repo}/pull/{number}"
    return pr, True


def resolve_url(session: Session, ctx: TeamContext, space_id: str, url: str, principals: access.Principals) -> tm.TeamPullRequest:
    """Import a PR by canonical URL, limited to an active repository grant in this space."""
    parsed = urlsplit(url)
    match = re.fullmatch(r"/([^/]+/[^/]+)/pull/([1-9][0-9]{0,9})/?", parsed.path)
    if parsed.netloc.lower() != "github.com" or parsed.scheme != "https" or match is None:
        raise not_found()
    repo, digits = match.groups()
    number = int(digits)
    if not NAME.fullmatch(repo) or number > 2**31 - 1:
        raise not_found()
    if paused(session.get(tm.TeamSpace, space_id)):
        raise not_found()
    app = gh.GitHubApp.configured()
    C = tm.TeamGitHubRepositoryConnection
    connection = session.scalar(select(C).where(
        C.space_id == space_id, C.status == "connected", C.repository == repo,
    ))
    if connection is not None and not (app and active_grants(session, space_id, connection.repository_id)):
        from awb_cp.team.github_repository import credentials

        stamp = iso()
        token, _ = credentials(ctx, connection)
        _, _, data = read_pr_with_token(token, connection.repository_id, connection.repository, number,
                                       repository_token=True)
        version = connection.updated_at
        space = session.get(tm.TeamSpace, space_id, with_for_update=True, populate_existing=True)
        live = session.get(C, connection.id, with_for_update=True, populate_existing=True)
        if paused(space) or live is None or live.status != "connected" or live.updated_at != version:
            raise not_found()
        pr, fresh = _mirror_row(session, space_id, live.repository_id, number, data,
                                {"name": live.repository, "private": True}, stamp)
        if fresh:
            _apply_snapshot(pr, data, "", stamp)
        session.flush()
        vcs.require_pull_request(session, pr, space_id, principals)
        return pr
    if app is None:
        raise not_found()
    bindings = session.scalars(select(tm.TeamGitHubInstallation).where(tm.TeamGitHubInstallation.space_id == space_id))
    for binding in bindings:
        for repo_id, grant in binding.repositories.items():
            if grant["name"].lower() != repo.lower():
                continue
            stamp = iso()
            binding_id, updated = binding.id, binding.updated_at
            token, path, data = read_pr(app, binding.installation_id, int(repo_id), grant["name"], number)
            ci = snapshot(token, path, data)
            if data["state"] == "open" and revision(gh.request(gh.API, path, token)) != revision(data):
                raise not_found()
            space = session.get(tm.TeamSpace, space_id, with_for_update=True, populate_existing=True)
            live = session.get(tm.TeamGitHubInstallation, binding_id, with_for_update=True, populate_existing=True)
            if paused(space) or live is None or live.updated_at != updated:
                raise not_found()
            pr, fresh = _mirror_row(session, space_id, int(repo_id), number, data, grant, stamp)
            if fresh:
                _apply_snapshot(pr, data, ci, stamp)
            session.flush()
            vcs.require_pull_request(session, pr, space_id, principals)
            return pr
    raise not_found()


def _allowed_issues(session: Session, spaces: dict, prs: list, data: dict) -> dict[str, set[str]]:
    head = data["head"]
    accepted: dict[str, set[str]] = {pr.space_id: set() for pr in prs}
    if (head.get("repo") or {}).get("id") != data["base"]["repo"]["id"]:
        return accepted
    identifiers, _ = vcs.claimed_identifiers(data.get("title") or "", data.get("body") or "", head.get("ref") or "")
    for identifier in identifiers:
        matches = []
        for pr in prs:
            space = spaces[pr.space_id]
            if not vcs.auto_link_enabled(space.settings_json):
                continue
            issue = vcs._issue_by_identifier(session, space, identifier)
            if issue and vcs.repository_projects(session, pr).intersection({issue.project_id}):
                matches.append(issue)
        if len(matches) == 1:
            accepted[matches[0].space_id].add(matches[0].id)
    return accepted


def _apply_snapshot(pr: tm.TeamPullRequest, data: dict, ci: str | None, stamp: str) -> bool:
    previous_state = pr.state
    sha, base_ref, base_sha, updated, _ = revision(data)
    base = f"{base_ref}:{base_sha}"[:640]
    same_revision = pr.head_sha == sha and pr.github_base == base
    pr.title = str(data.get("title") or "")[:1024]
    pr.body = str(data.get("body") or "")[:65535]
    pr.branch = str((data.get("head") or {}).get("ref") or "")[:512]
    pr.author_login = str((data.get("user") or {}).get("login") or "")[:256]
    pr.state = ("merged" if data.get("merged") else "closed") if data.get("state") == "closed" else (
        "draft" if data.get("draft") else "open")
    pr.head_sha, pr.github_base = sha, base
    pr.merged_at = data.get("merged_at")
    pr.pr_updated_at = updated
    pr.updated_at = stamp
    state = data.get("mergeable_state")
    pr.merge_status = {"clean": "mergeable", "behind": "need_rebase", "dirty": "blocked",
                       "blocked": "blocked", "unstable": "blocked"}.get(state, "")
    pr.conflicted = data.get("mergeable") is False or state == "dirty"
    pr.conflict_checked_at = stamp
    pr.conflict_sha = sha if pr.conflicted or pr.merge_status else None
    if ci is not None:
        pr.ci_state, pr.ci_sha, pr.ci_updated_at = ci, sha, stamp
        pr.ci_url = pr.html_url + "/checks" if ci else ""
    elif not same_revision:
        pr.ci_state, pr.ci_sha, pr.ci_url, pr.ci_updated_at = "", "", "", None
    pr.github_snapshot_stale = ci is None
    pr.changes_count = str(data["changed_files"])[:16] if isinstance(data.get("changed_files"), int) else ""
    pr.diff_line_stats = ({"head_sha": sha, "additions": data["additions"], "deletions": data["deletions"]}
                          if all(isinstance(data.get(k), int) and data[k] >= 0 for k in ("additions", "deletions")) else None)
    return previous_state != "merged" and pr.state == "merged"


def refresh_pull(ctx: TeamContext, app: gh.GitHubApp, installation: int, repo_id: int, repo: str, number: int) -> None:
    stamp = iso()
    with ctx.session() as session:
        candidates = [(row.space_id, row.id, row.updated_at) for row in session.scalars(
            select(tm.TeamGitHubInstallation).where(tm.TeamGitHubInstallation.installation_id == installation))
            if str(repo_id) in row.repositories and not paused(session.get(tm.TeamSpace, row.space_id))]
    if not candidates:
        return
    token, path, data = read_pr(app, installation, repo_id, repo, number)
    ci = snapshot(token, path, data)
    if data.get("state") == "open":
        latest = gh.request(gh.API, path, token)
        if not isinstance(latest, dict) or revision(latest) != revision(data):
            return
        data = latest
    apply_pull(ctx, candidates, repo_id, number, data, ci, stamp)


def apply_pull(ctx: TeamContext, candidates: list[tuple[str, str, str]], repo_id: int, number: int,
               data: dict, ci: str | None, stamp: str, *, repository_connection: bool = False) -> None:
    with ctx.session() as session:
        spaces: dict[str, tm.TeamSpace] = {}
        prs: list[tm.TeamPullRequest] = []
        eligible: list[tm.TeamPullRequest] = []
        merged_ids: set[str] = set()
        for space_id, binding_id, binding_updated in sorted(candidates):
            space = session.get(tm.TeamSpace, space_id, with_for_update=True)
            if paused(space):
                continue
            current_ci = ci
            if repository_connection:
                conn = session.get(tm.TeamGitHubRepositoryConnection, binding_id, with_for_update=True)
                if conn is None or conn.updated_at != binding_updated or conn.status != "connected":
                    continue
                app_grants = active_grants(session, space_id, repo_id) if gh.GitHubApp.configured() else []
                grant = app_grants[0].repositories[str(repo_id)] if app_grants else {
                    "name": conn.repository, "private": True,
                }
                current_ci = None if app_grants else ""
            else:
                binding = session.get(tm.TeamGitHubInstallation, binding_id, with_for_update=True)
                if binding is None or binding.updated_at != binding_updated or str(repo_id) not in binding.repositories:
                    continue
                grant = binding.repositories[str(repo_id)]
            spaces[space_id] = space
            pr, fresh = _mirror_row(session, space_id, repo_id, number, data, grant, stamp)
            if not fresh:
                eligible.append(pr)
                continue
            if _apply_snapshot(pr, data, current_ci, stamp):
                merged_ids.add(pr.id)
            prs.append(pr)
            eligible.append(pr)
        session.flush()
        allowed = _allowed_issues(session, spaces, eligible, data)
        for pr in prs:
            space = spaces[pr.space_id]
            touched: set[str] = set()
            if vcs.auto_link_enabled(space.settings_json):
                _, touched = vcs.reconcile_auto_links(session, space, pr, pr.body, allowed_issue_ids=allowed[pr.space_id])
                touched.intersection_update(allowed[pr.space_id])
            if pr.id in merged_ids:
                touched.update(link.issue_id for link in session.scalars(select(tm.TeamIssuePullRequest).where(
                    tm.TeamIssuePullRequest.pull_request_id == pr.id, tm.TeamIssuePullRequest.excluded.is_(False)))
                    if link.linked_by_type != "system" or link.issue_id in allowed[pr.space_id])
            for issue_id in touched:
                vcs.maybe_auto_complete(session, ctx, issue_id)
            vcs._pr_changed(session, pr)
            _refresh_event(session, pr.space_id)


def install_event(ctx: TeamContext, app: gh.GitHubApp, installation: int, action: str,
                  *, removed: set[str] | None = None, restricted: int | None = None) -> None:
    if action not in ("deleted", "suspend", "unsuspend", "added", "removed"):
        return
    with ctx.session() as session:
        bindings = [(row.space_id, row.id, row.updated_at) for row in session.scalars(
            select(tm.TeamGitHubInstallation).where(tm.TeamGitHubInstallation.installation_id == installation))]
    if not bindings:
        return
    # Apply authenticated revocation and visibility restrictions before GitHub is queried.
    if removed or restricted is not None or action == "suspend":
        pending_bindings = []
        with ctx.session() as session:
            for space_id, binding_id, _ in sorted(bindings):
                session.get(tm.TeamSpace, space_id, with_for_update=True)
                binding = session.get(tm.TeamGitHubInstallation, binding_id, with_for_update=True)
                if binding is None:
                    continue
                binding.repositories = {} if action == "suspend" else {
                    key: {**grant, "private": True} if key == str(restricted) else grant
                    for key, grant in binding.repositories.items() if key not in (removed or ())}
                binding.updated_at = iso()
                pending_bindings.append((space_id, binding_id, binding.updated_at))
                if restricted is not None:
                    session.execute(update(tm.TeamPullRequest).where(
                        tm.TeamPullRequest.space_id == space_id, tm.TeamPullRequest.github_repo_id == restricted,
                    ).values(github_private=True))
                _refresh_event(session, space_id)
        bindings = pending_bindings
        if not bindings:
            return

    repos = {} if action == "deleted" else app.current_repositories(installation)
    with ctx.session() as session:
        for space_id, binding_id, stamp in sorted(bindings):
            session.get(tm.TeamSpace, space_id, with_for_update=True)
            binding = session.get(tm.TeamGitHubInstallation, binding_id, with_for_update=True)
            if binding is None or binding.updated_at != stamp:
                continue
            if action == "deleted":
                session.delete(binding)
            else:
                update_grants(session, binding, repos)
            _refresh_event(session, space_id)


def webhook(ctx: TeamContext, app: gh.GitHubApp, event: str, payload: dict) -> None:
    installation = (payload.get("installation") or {}).get("id")
    if type(installation) is not int or installation <= 0:
        return
    if event == "repository" and payload.get("action") in ("privatized", "publicized", "renamed", "transferred"):
        private_id = (payload.get("repository") or {}).get("id") if payload["action"] == "privatized" else None
        install_event(ctx, app, installation, "added", restricted=private_id if type(private_id) is int else None)
        return
    if event in ("installation", "installation_repositories"):
        removed = {str(row["id"]) for row in payload.get("repositories_removed", [])
                   if isinstance(row, dict) and type(row.get("id")) is int}
        install_event(ctx, app, installation, str(payload.get("action")), removed=removed)
        return
    repository = payload.get("repository") or {}
    repo_id, repo = repository.get("id"), repository.get("full_name")
    if type(repo_id) is not int or repo_id <= 0 or not isinstance(repo, str) or not NAME.fullmatch(repo):
        return
    if event in ("pull_request", "check_suite", "check_run", "status"):
        if event == "pull_request":
            numbers = [payload.get("number")]
        else:
            details = payload.get(event) or payload
            sha = details.get("head_sha") or (details.get("check_suite") or {}).get("head_sha") or details.get("sha")
            if not isinstance(sha, str) or not SHA.fullmatch(sha):
                return
            with ctx.session() as session:
                numbers = list(session.scalars(select(tm.TeamPullRequest.number).where(
                    tm.TeamPullRequest.provider == "github", tm.TeamPullRequest.github_repo_id == repo_id,
                    tm.TeamPullRequest.head_sha == sha, tm.TeamPullRequest.state.in_(vcs.OPEN_STATES)).distinct()))
        for number in numbers:
            if type(number) is int and 0 < number <= 2**31 - 1:
                refresh_pull(ctx, app, installation, repo_id, repo, number)


def delivery_payload(event: str, payload: dict) -> dict | None:
    """Persist only lookup coordinates. PR bodies and author data are fetched when processing."""
    if event not in ("installation", "installation_repositories", "repository", "pull_request",
                     "check_suite", "check_run", "status"):
        return None
    installation = payload.get("installation")
    installation_id = installation.get("id") if isinstance(installation, dict) else None
    if type(installation_id) is not int or installation_id <= 0:
        return None
    repo = payload.get("repository")
    result: dict[str, Any] = {"installation": {"id": installation_id}}
    if isinstance(repo, dict) and type(repo.get("id")) is int:
        name = repo.get("full_name")
        if isinstance(name, str) and len(name) <= 512 and NAME.fullmatch(name):
            result["repository"] = {"id": repo["id"], "full_name": name}
    if isinstance(action := payload.get("action"), str):
        result["action"] = action[:32]
    if type(number := payload.get("number")) is int:
        result["number"] = number
    removed = payload.get("repositories_removed")
    if isinstance(removed, list):
        result["repositories_removed"] = [
            {"id": row["id"]} for row in removed[:2500] if isinstance(row, dict) and type(row.get("id")) is int]
    if event in ("check_run", "check_suite", "status"):
        details = payload.get(event) or payload
        if not isinstance(details, dict):
            return None
        suite = details.get("check_suite")
        sha = details.get("head_sha") or details.get("sha") or (suite.get("head_sha") if isinstance(suite, dict) else None)
        if not isinstance(sha, str) or not SHA.fullmatch(sha):
            return None
        result["sha"] = sha
    return result


def drain_deliveries(ctx: TeamContext) -> None:
    from awb_cp.team import github_repository

    app = gh.GitHubApp.configured()
    row_type = tm.TeamGitHubDelivery
    for _ in range(12):
        now = now_dt()
        with ctx.session() as session:
            session.execute(delete(row_type).where(row_type.expires_at < iso(now)))
            pending = select(row_type).where(row_type.next_attempt_at <= iso(now))
            if app is None:
                pending = pending.where(row_type.event == github_repository.PULL_EVENT)
            row = session.scalar(pending.order_by(row_type.next_attempt_at, row_type.id)
                                 .limit(1).with_for_update(skip_locked=True))
            if row is None:
                return
            row.attempts += 1
            delivery, attempts, event, payload = row.id, row.attempts, row.event, row.payload_json
            row.next_attempt_at = iso(now + timedelta(minutes=5))
        retry_at = None
        try:
            if event == github_repository.PULL_EVENT:
                github_repository.process_delivery(ctx, payload)
            elif app is not None:
                webhook(ctx, app, event, payload)
        except TeamError as error:
            if attempts < 8:
                retry_at = iso(now_dt() + timedelta(seconds=min(900, 15 * 2 ** (attempts - 1))))
            log.info("GitHub delivery %s attempt %s: %s", delivery, attempts, error.code)
        with ctx.session() as session:
            session.execute(update(row_type).where(row_type.id == delivery, row_type.attempts == attempts)
                            .values(next_attempt_at=retry_at))


def _visible_live_diff(ctx: TeamContext, pr_id: str, binding_id: str, stamp: str, data: dict,
                       principals: access.Principals) -> bool:
    with ctx.session() as session:
        pr = session.get(tm.TeamPullRequest, pr_id, with_for_update=True)
        grant = session.get(tm.TeamGitHubInstallation, binding_id)
        if grant is None:
            grant = session.get(tm.TeamGitHubRepositoryConnection, binding_id)
        if pr is None or grant is None or grant.updated_at != stamp or not can_refresh(session, pr):
            return False
        if data["base"]["repo"].get("private") is not False:
            pr.github_private = True
        return vcs.pull_request_visible(session, pr, principals)


def diff(ctx: TeamContext, pr_id: str, principals: access.Principals) -> dict:
    from awb_cp.team.github_repository import credentials

    app = gh.GitHubApp.configured()
    with ctx.session() as session:
        pr = session.get(tm.TeamPullRequest, pr_id)
        if pr is None or not vcs.pull_request_visible(session, pr, principals) or not can_refresh(session, pr):
            raise not_found()
        repo_id, number, web_url = pr.github_repo_id, pr.number, pr.html_url
        grants = active_grants(session, pr.space_id, repo_id) if app else []
        if grants:
            grant = grants[0]
            installation, binding_id, stamp = grant.installation_id, grant.id, grant.updated_at
            repo = grant.repositories[str(repo_id)]["name"]
        else:
            connection = repository_grant(session, pr.space_id, repo_id)
            if connection is None:
                raise not_found()
            installation, binding_id, stamp = None, connection.id, connection.updated_at
            repo = connection.repository
            token, _ = credentials(ctx, connection)
    if installation is not None and app is not None:
        token, path, data = read_pr(app, installation, repo_id, repo, number)
    else:
        token, path, data = read_pr_with_token(token, repo_id, repo, number, repository_token=True)
    if not _visible_live_diff(ctx, pr_id, binding_id, stamp, data, principals):
        raise not_found()
    files: list[dict] = []
    size = 0
    truncated = False
    for page in range(1, vcs.DIFF_MAX_PAGES + 1):
        batch = gh.request(gh.API, f"{path}/files?page={page}&per_page={vcs.DIFF_PER_PAGE}", token)
        if not isinstance(batch, list):
            raise not_found()
        for item in batch:
            patch = str(item.get("patch") or "")
            size += len(patch.encode())
            if size > vcs.DIFF_MAX_BYTES:
                truncated = True
                break
            status = item.get("status")
            name = item.get("filename") or ""
            files.append({"old_path": "" if status == "added" else item.get("previous_filename") or name,
                          "new_path": "" if status == "removed" else name,
                          "status": {"added": "added", "removed": "deleted", "renamed": "renamed"}.get(status, "modified"),
                          "diff": patch, "too_large": not patch})
        if truncated or len(batch) < vcs.DIFF_PER_PAGE:
            break
    else:
        truncated = True
    latest = gh.request(gh.API, path, token)
    if not _visible_live_diff(ctx, pr_id, binding_id, stamp, latest, principals) or revision(data) != revision(latest):
        raise not_found()
    return {"files": files, "truncated": truncated or len(files) < (data.get("changed_files") or 0), "web_url": web_url}


def sweep_uncertain_snapshots(ctx: TeamContext) -> None:
    """GitHub computes mergeability lazily. Recheck a bounded set of unfinished snapshots."""
    app = gh.GitHubApp.configured()
    if app is None:
        return
    with ctx.session() as session:
        pr = tm.TeamPullRequest
        retry_before = iso(now_dt() - timedelta(minutes=2))
        pending = select(pr).where(
            pr.provider == "github", pr.state.in_(vcs.OPEN_STATES),
            or_(pr.conflict_sha.is_(None), pr.github_snapshot_stale.is_(True)),
            or_(pr.conflict_checked_at.is_(None), pr.conflict_checked_at < retry_before),
        ).order_by(pr.id).limit(24)
        work: dict[tuple[int, int, str, int], str] = {}
        cursor = ""
        while len(work) < 6:
            batch = list(session.scalars(pending.where(pr.id > cursor)))
            if not batch:
                break
            cursor = batch[-1].id
            for row in batch:
                if paused(session.get(tm.TeamSpace, row.space_id)):
                    continue
                bindings = active_grants(session, row.space_id, row.github_repo_id)
                if not bindings:
                    continue
                grant = bindings[0]
                repo = grant.repositories[str(row.github_repo_id)]["name"]
                work[(grant.installation_id, row.github_repo_id, repo, row.number)] = row.id
                if len(work) == 6:
                    break
    for (installation, repo_id, repo, number), pr_id in work.items():
        attempt = iso()
        try:
            refresh_pull(ctx, app, installation, repo_id, repo, number)
        except TeamError as error:
            with ctx.session() as session:
                session.execute(update(tm.TeamPullRequest).where(
                    tm.TeamPullRequest.id == pr_id, tm.TeamPullRequest.updated_at < attempt,
                ).values(conflict_checked_at=iso(), github_snapshot_stale=True))
            log.info("GitHub pull request refresh failed: %s", error.code)


def retain_delivery(session: Session, delivery_id: str, event: str, data: dict) -> None:
    if insert_if_absent(session, tm.TeamGitHubDelivery(
            id=delivery_id, event=event, payload_json=data,
            next_attempt_at=iso(), expires_at=iso(now_dt() + timedelta(days=7)))):
        wake_job(session, _DELIVERY_JOB)


def _retain_delivery(ctx: TeamContext, delivery_id: str, event: str, data: dict) -> None:
    with ctx.session() as session:
        retain_delivery(session, delivery_id, event, data)


def register(router: APIRouter, ctx: TeamContext) -> None:
    from awb_cp.team import github_repository

    github_repository.register(router, ctx)
    current_user = user_dependency(ctx)
    ctx.jobs.add("team-github-snapshots", 120, lambda: sweep_uncertain_snapshots(ctx), threaded=True)
    ctx.jobs.add(_DELIVERY_JOB, 15, lambda: drain_deliveries(ctx), threaded=True)
    root = "/v1/spaces/{space_id}/github"

    def pending_setup(session: Session, state: str, *, lock: bool = False) -> tm.TeamGitHubSetup:
        query = select(tm.TeamGitHubSetup).where(tm.TeamGitHubSetup.state_hash == sha256_hex(state))
        if lock:
            query = query.with_for_update()
        row = session.scalar(query)
        if row is None or row.status != "pending" or row.expires_at < iso():
            raise not_found()
        require_admin(session, row.space_id, row.user_id)
        return row

    def start_authorization(app: gh.GitHubApp, state: str, *, installation: int | None = None,
                            repository: str | None = None) -> RedirectResponse:
        with ctx.session() as session:
            row = pending_setup(session, state, lock=True)
            oauth_state = new_token("ghst")
            row.state_hash = sha256_hex(oauth_state)
            row.installation_id = installation
            row.repository = repository
            row.status = "authorizing"
        return RedirectResponse(app.authorize_url(oauth_state), status_code=303, headers=SETUP_HEADERS)

    @router.get(root)
    def status(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.scalars(select(tm.TeamGitHubInstallation).where(
                tm.TeamGitHubInstallation.space_id == space_id).order_by(tm.TeamGitHubInstallation.account_login))
            C = tm.TeamGitHubRepositoryConnection
            repositories = list(session.scalars(select(C).where(C.space_id == space_id).order_by(C.repository)))
            return ok({"configured": gh.GitHubApp.configured() is not None,
                       "repositories": [{"id": row.id, "repository": row.repository, "status": row.status}
                                        for row in repositories],
                       "paused": paused(session.get(tm.TeamSpace, space_id)),
                       "connections": [{"id": row.id, "account_login": row.account_login,
                                        "connected_by": row.connected_by} for row in rows]})

    @router.post(root + "/connect")
    def connect(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            app = gh.GitHubApp.configured()
            if app is None:
                raise unavailable()
            state = new_token("ghst")
            row = tm.TeamGitHubSetup(id=new_id("tgha"), user_id=user["id"], space_id=space_id,
                                    state_hash=sha256_hex(state), status="pending",
                                    expires_at=iso(now_dt() + SETUP_LIFETIME))
            session.execute(delete(tm.TeamGitHubSetup).where(
                tm.TeamGitHubSetup.space_id == space_id, tm.TeamGitHubSetup.expires_at < iso()))
            session.add(row)
            return ok({"id": row.id, "url": app.setup_url(state)})

    @router.get(root + "/connect/{setup_id}")
    def connect_result(space_id: str, setup_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            row = session.get(tm.TeamGitHubSetup, setup_id)
            if row is None or row.space_id != space_id or row.user_id != user["id"]:
                raise not_found()
            if row.status in ("pending", "authorizing", "processing"):
                return ok({"status": "failed" if row.expires_at < iso() else "pending"})
            return ok({"status": row.status})

    @router.put(root + "/pause")
    def pause(space_id: str, body: dict = Body(...), user: dict = Depends(current_user)):
        if not isinstance(body.get("paused"), bool):
            raise TeamError("paused is required", "team_github_pause_required")
        desired = body["paused"]
        refreshed = {}
        if not desired:
            app = gh.GitHubApp.configured()
            with ctx.session() as session:
                require_admin(session, space_id, user["id"])
                current = [(row.id, row.installation_id, row.updated_at) for row in session.scalars(
                    select(tm.TeamGitHubInstallation).where(tm.TeamGitHubInstallation.space_id == space_id))]
            if app is None and current:
                raise unavailable()
            if app is not None:
                refreshed = {row_id: (stamp, app.current_repositories(installation)) for row_id, installation, stamp in current}
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            space = session.get(tm.TeamSpace, space_id, with_for_update=True)
            if not desired:
                rows = list(session.scalars(select(tm.TeamGitHubInstallation).where(
                    tm.TeamGitHubInstallation.space_id == space_id).with_for_update()))
                if {(row.id, row.updated_at) for row in rows} != {(key, value[0]) for key, value in refreshed.items()}:
                    raise TeamError("GitHub connections changed; try again", "team_github_changed", status=409)
                for row in rows:
                    update_grants(session, row, refreshed[row.id][1])
            space.settings_json = {**(space.settings_json or {}), "vcs_github_paused": desired}
            _refresh_event(session, space_id)
        return ok({"paused": body["paused"]})

    @router.delete(root + "/connections/{connection_id}")
    def disconnect(space_id: str, connection_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            session.get(tm.TeamSpace, space_id, with_for_update=True)
            row = session.get(tm.TeamGitHubInstallation, connection_id)
            if row is None or row.space_id != space_id:
                raise not_found()
            session.delete(row)
            _refresh_event(session, space_id)
        return ok({"id": connection_id})

    def setup_request(request: Request) -> tuple[gh.GitHubApp, str, QueryParams]:
        query = request.query_params
        state = query.get("state", "")
        # Uvicorn builds its access-log target from the ASGI scope after dispatch.
        request.scope["query_string"] = b""
        app = gh.GitHubApp.configured()
        if app is None:
            raise unavailable()
        if not state or len(state) > 256:
            raise not_found()
        return app, state, query

    @router.get("/hooks/github/start")
    def start(request: Request):
        app, state, _ = setup_request(request)
        with ctx.session() as session:
            pending_setup(session, state)
        return HTMLResponse(
            '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" '
            'content="width=device-width, initial-scale=1"><title>Connect GitHub to Beatrice</title>'
            '<main><h1>Connect GitHub to Beatrice</h1>'
            f'<p><a href="{escape(app.install_url(state))}">Install the GitHub App</a></p>'
            '<form action="existing" method="get">'
            f'<input type="hidden" name="state" value="{escape(state)}">'
            '<label>Repository in an existing installation '
            '<input name="repository" placeholder="owner/repository" maxlength="512" required></label> '
            '<button>Connect existing installation</button></form></main></html>', headers=SETUP_HEADERS)

    @router.get("/hooks/github/existing")
    def existing(request: Request):
        app, state, query = setup_request(request)
        repository = query.get("repository", "").strip()
        if not repository or len(repository) > 512 or not NAME.fullmatch(repository):
            with ctx.session() as session:
                pending_setup(session, state)
            return HTMLResponse(
                '<p>Enter a GitHub repository in the form owner/repository.</p>'
                f'<p><a href="{escape(app.setup_url(state))}">Try another repository</a></p>',
                status_code=404, headers=SETUP_HEADERS)
        return start_authorization(app, state, repository=repository)

    @router.get("/hooks/github/setup")
    def setup(request: Request):
        app, state, query = setup_request(request)
        installation = query.get("installation_id", "")
        if not re.fullmatch(r"[1-9][0-9]{0,17}", installation):
            raise not_found()
        return start_authorization(app, state, installation=int(installation))

    @router.get("/hooks/github/authorize")
    def authorize(request: Request):
        query = request.query_params
        state, code = query.get("state", ""), query.get("code", "")
        request.scope["query_string"] = b""
        app = gh.GitHubApp.configured()
        if app is None:
            raise unavailable()
        if not state or len(state) > 256:
            raise not_found()
        with ctx.session() as session:
            row = session.scalar(select(tm.TeamGitHubSetup).where(
                tm.TeamGitHubSetup.state_hash == sha256_hex(state)).with_for_update())
            if row is None or row.status != "authorizing" or row.expires_at < iso():
                raise not_found()
            setup_id, space_id, user_id = row.id, row.space_id, row.user_id
            installation_id, repository = row.installation_id, row.repository
            row.status = "processing"

        try:
            if not code or len(code) > 1024:
                raise gh.forbidden()
            with ctx.session() as session:
                require_admin(session, space_id, user_id)
            installation_id, account, repos = app.approve_installation(installation_id, code, repository=repository)
            with ctx.session() as session:
                session.get(tm.TeamSpace, space_id, with_for_update=True)
                require_admin(session, space_id, user_id)
                setup_row = session.get(tm.TeamGitHubSetup, setup_id, with_for_update=True)
                if setup_row is None or setup_row.expires_at < iso():
                    raise not_found()
                row = session.scalar(select(tm.TeamGitHubInstallation).where(
                    tm.TeamGitHubInstallation.space_id == space_id,
                    tm.TeamGitHubInstallation.installation_id == installation_id))
                if row is None:
                    row = tm.TeamGitHubInstallation(id=new_id("tghi"), space_id=space_id, installation_id=installation_id)
                    session.add(row)
                row.account_login, row.connected_by = account, user_id
                row.approved_repo_ids = sorted(repos)
                update_grants(session, row, repos)
                setup_row.status = "connected"
                _refresh_event(session, space_id)
        except TeamError as error:
            with ctx.session() as session:
                setup_row = session.get(tm.TeamGitHubSetup, setup_id, with_for_update=True)
                if setup_row is not None:
                    setup_row.status = "failed"
            log.info("GitHub App setup failed: %s", error.code)
            return HTMLResponse("GitHub authorization failed. Return to Beatrice and try again.",
                                headers=SETUP_HEADERS)
        return HTMLResponse("GitHub connected. Return to Beatrice.",
                            headers=SETUP_HEADERS)

    @router.post("/hooks/github", status_code=202)
    async def receive(request: Request):
        app = gh.GitHubApp.configured()
        if app is None:
            raise unavailable()
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > vcs.MAX_WEBHOOK_BYTES:
                raise TeamError("Webhook payload exceeds limit", "team_vcs_webhook_too_large", status=413)
            raw.extend(chunk)
        signature = "sha256=" + hmac.digest(app.webhook_secret.encode(), raw, "sha256").hex()
        sent = request.headers.get("x-hub-signature-256", "")
        if not sent.isascii() or not hmac.compare_digest(signature, sent):
            raise TeamError("Invalid GitHub webhook signature", "team_github_bad_signature", status=401)
        try:
            payload = json_codec.loads(raw)
        except ValueError as error:
            raise TeamError("Invalid GitHub webhook JSON", "team_github_bad_payload", status=400) from error
        if not isinstance(payload, dict):
            raise TeamError("Invalid GitHub webhook JSON", "team_github_bad_payload", status=400)
        event = request.headers.get("x-github-event", "")
        retained = delivery_payload(event, payload)
        if retained is not None:
            delivery_id = request.headers.get("x-github-delivery", "")
            if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", delivery_id):
                raise TeamError("GitHub delivery ID is required", "team_github_bad_delivery", status=400)
            await asyncio.to_thread(_retain_delivery, ctx, delivery_id, event, retained)
        return ok({"accepted": True})
