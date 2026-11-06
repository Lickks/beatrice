"""合并进主分支走平台：数字员工 ``merge_request_create`` → 平台用团队空间的 GitLab 连接开 MR →
目标的判据在这个项目上有命令检查时，平台在 MR 源分支上跑它们（goal_checks.run_merge_gate），之前在默认分支上过了的都还过
才合并，有退步就不合、叫醒负责人；没有命令检查（平台验不了）就推提出人收件箱，批准后平台合并；不在任何目标下的只开 MR、
交给 GitLab 上的人。

真正拦住员工自己推主分支的是 GitLab 的分支保护：``GET /team/v1/goals/{id}/merge-protection`` 按判据和任务涉及的项目现查
主分支是否受保护、负责人自己的 GitLab 账号（它的 ``GITLAB_TOKEN``）能不能推 / 合并，没生效就如实标出来。

- ``POST /team/v1/merge-requests/{id}/approve`` 管理者：pending → merging → merged / failed
- ``POST /team/v1/merge-requests/{id}/reject`` ``{reason}`` 管理者：pending → rejected，唤醒负责人
"""

from __future__ import annotations

from typing import Any
from urllib.parse import quote, urlparse

from fastapi import APIRouter, Body, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team import tools as tl
from awb_cp.team import vcs
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SYSTEM,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamNotFound,
    display_name,
    iso,
    new_id,
    ok,
    publish,
    user_dependency,
)

OPEN_STATES = ("pending", "verifying", "merging", "open")


def _ident(session: Session, issue: tm.TeamIssue | None) -> str:
    if issue is None:
        return ""
    space = session.get(tm.TeamSpace, issue.space_id)
    return f"{space.issue_prefix}-{issue.number}" if space else str(issue.number)


def mr_view(session: Session, row: tm.TeamMergeRequest) -> dict[str, Any]:
    issue = session.get(tm.TeamIssue, row.issue_id) if row.issue_id else None
    project = session.get(tm.TeamProject, row.project_id)
    employee = session.get(tm.TeamEmployee, row.employee_id)
    return {"id": row.id, "goal_id": row.goal_id, "issue_id": row.issue_id, "issue_identifier": _ident(session, issue),
            "issue_title": issue.title if issue else "", "project_id": row.project_id,
            "project_name": project.title if project else "", "employee_id": row.employee_id,
            "employee_name": employee.name if employee else "", "source_branch": row.source_branch,
            "target_branch": row.target_branch, "title": row.title, "description": row.description,
            "mr_iid": row.mr_iid, "mr_url": row.mr_url, "state": row.state, "error": row.error or "",
            "reason": row.reason or "", "decided_by": row.decided_by,
            "decided_by_name": display_name(session, row.decided_by) if row.decided_by else "",
            "decided_at": row.decided_at, "created_at": row.created_at, "updated_at": row.updated_at}


def goal_merge_requests(session: Session, goal_id: str) -> list[dict[str, Any]]:
    rows = session.scalars(select(tm.TeamMergeRequest).where(tm.TeamMergeRequest.goal_id == goal_id)
                           .order_by(tm.TeamMergeRequest.created_at.desc()))
    return [mr_view(session, r) for r in rows]


def _git_resource(session: Session, project_id: str | None) -> tm.TeamProjectResource | None:
    from awb_cp.team.projects import project_resources

    if not project_id:
        return None
    return next((r for r in project_resources(session, project_id)
                 if r.kind == "awb" and (r.ref_json or {}).get("source") == "git"), None)


def _connection(session: Session, space_id: str, host: str) -> tm.TeamVcsConnection | None:
    for conn in session.scalars(select(tm.TeamVcsConnection).where(tm.TeamVcsConnection.space_id == space_id)):
        if (urlparse(conn.instance_url).hostname or "").lower() == host:
            return conn
    return None


def _pid(path: str) -> str:
    return quote(path, safe="")


def _target_branch(conn: tm.TeamVcsConnection, repo: str, resource: tm.TeamProjectResource) -> str:
    ref = str((resource.ref_json or {}).get("ref") or "").strip()
    if ref:
        return ref
    data = vcs.gitlab_request(conn.instance_url, conn.access_token, "GET", f"/projects/{_pid(repo)}")
    branch = str((data or {}).get("default_branch") or "") if isinstance(data, dict) else ""
    if not branch:
        raise TeamError(f"GitLab project {repo} has no default branch", "team_merge_request_invalid")
    return branch


def _publish(session: Session, row: tm.TeamMergeRequest, actor_type: str, actor_id: str) -> None:
    publish(session, "merge_request:updated", {"merge_request": mr_view(session, row)}, space_id=row.space_id,
            actor_type=actor_type, actor_id=actor_id)


def _timeline(session: Session, row: tm.TeamMergeRequest, event: str, content: str, *, actor_type: str,
              actor_id: str) -> None:
    from awb_cp.team.goals import add_timeline

    goal = session.get(tm.TeamGoal, row.goal_id) if row.goal_id else None
    if goal is not None:
        add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id, event=event,
                     content=content)


def _wake_owner(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest, reason: str, note: str) -> None:
    """记一个目标事件；原因说明已经记在时间线上（``_timeline``），下一轮的提示词会带上。"""
    from awb_cp.team.goals import event

    goal = session.get(tm.TeamGoal, row.goal_id) if row.goal_id else None
    if goal is not None:
        event(session, ctx, goal, reason)


def gate_done(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest, worse: list[str]) -> None:
    """合并门跑完：没退步就合并；有退步不合并（state=rejected），把退步的检查和输出记进时间线、叫醒负责人。"""
    if not worse:
        merge(session, ctx, row, actor_type=ACTOR_SYSTEM, actor_id="")
        return
    detail = "\n\n".join(worse)
    row.state, row.reason, row.decided_at, row.updated_at = "rejected", f"merge gate: checks got worse\n{detail}"[:8000], \
        iso(), iso()
    _timeline(session, row, "merge_gate_failed", f"{row.source_branch} → {row.target_branch}: checks got worse on "
              f"the branch, not merged.\n{detail}"[:8000], actor_type=ACTOR_SYSTEM, actor_id="")
    _publish(session, row, ACTOR_SYSTEM, "")
    _wake_owner(session, ctx, row, "merge_gate_failed", detail)


def merge(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest, *, actor_type: str, actor_id: str) -> None:
    """平台在 GitLab 上合并这个 MR，成败都唤醒负责人：合进去了接着推进或提交达成，没合进去看原因。"""
    conn = session.get(tm.TeamVcsConnection, row.connection_id)
    row.state, row.updated_at = "merging", iso()
    try:
        if conn is None:
            raise TeamError("the team space's GitLab connection was removed", "team_vcs_not_connected")
        vcs.gitlab_request(conn.instance_url, conn.access_token, "PUT",
                           f"/projects/{_pid(row.repo)}/merge_requests/{row.mr_iid}/merge",
                           {"should_remove_source_branch": False})
    except TeamError as error:
        row.state, row.error, row.updated_at = "failed", error.message[:2000], iso()
        _timeline(session, row, "merge_failed", f"{row.source_branch} → {row.target_branch}: {error.message}",
                  actor_type=actor_type, actor_id=actor_id)
        _publish(session, row, actor_type, actor_id)
        _wake_owner(session, ctx, row, "merge_failed",
                    f"Merge request {row.mr_url or row.source_branch} could not be merged: {error.message}")
        return
    row.state, row.error, row.updated_at = "merged", "", iso()
    _timeline(session, row, "merged", f"{row.source_branch} → {row.target_branch} ({row.mr_url})",
              actor_type=actor_type, actor_id=actor_id)
    _publish(session, row, actor_type, actor_id)
    _wake_owner(session, ctx, row, "merged",
                f"Merge request {row.mr_url or row.source_branch} was merged into {row.target_branch}.")


def create_merge_request(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]
                         ) -> dict[str, Any]:
    from awb_cp.team.goals import merge_needs_approval, paused_goal_for

    issue_id = str(args.get("issue_id") or ident.issue_id or "")
    issue = session.get(tm.TeamIssue, issue_id) if issue_id else None
    if issue is None or issue.space_id != ident.space_id:
        raise TeamNotFound("issue not found; pass issue_id when this run is not on an issue", "team_issue_not_found")
    resource = _git_resource(session, issue.project_id)
    if resource is None:
        raise TeamError("only issues in a project with a Git repository can be merged this way",
                        "team_merge_request_invalid")
    parsed = vcs.git_url_project(str((resource.ref_json or {}).get("git_url") or ""))
    if parsed is None:
        raise TeamError("the project's Git URL is not a GitLab repository address", "team_merge_request_invalid")
    host, repo = parsed
    conn = _connection(session, issue.space_id, host)
    if conn is None:
        raise TeamError(f"this team space has no GitLab connection for {host}; ask an owner to connect it",
                        "team_vcs_not_connected")
    source = str(args.get("source_branch") or "").strip()
    if not source:
        source = session.scalar(select(tm.TeamRun.branch_name).where(
            tm.TeamRun.issue_id == issue.id, tm.TeamRun.employee_id == ident.employee_id,
            tm.TeamRun.branch_name.is_not(None)).order_by(tm.TeamRun.created_at.desc()).limit(1)) or ""
    if not source:
        raise TeamError("no branch of yours for this issue yet; pass source_branch", "team_merge_request_invalid")
    goal_id = issue.goal_id or ident.goal_id
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is not None and paused_goal_for(session, goal.id) is not None:
        raise TeamConflict("the goal is paused; stop and wait for a human", "goal_paused", data={"goal_id": goal.id})
    existing = session.scalar(select(tm.TeamMergeRequest).where(
        tm.TeamMergeRequest.issue_id == issue.id, tm.TeamMergeRequest.source_branch == source,
        tm.TeamMergeRequest.state.in_(OPEN_STATES)))
    if existing is not None:
        return {**mr_view(session, existing), "message": "A merge request for this branch is already open."}
    target = str(args.get("target_branch") or "").strip() or _target_branch(conn, repo, resource)
    title = str(args.get("title") or "").strip() or f"{_ident(session, issue)} {issue.title}"
    description = str(args.get("description") or "")
    try:
        data = vcs.gitlab_request(conn.instance_url, conn.access_token, "POST", f"/projects/{_pid(repo)}/merge_requests",
                                  {"source_branch": source, "target_branch": target, "title": title[:255],
                                   "description": description})
    except vcs.GitLabHTTPError as error:
        if error.http_status != 409:
            raise
        found = vcs.gitlab_request(
            conn.instance_url, conn.access_token, "GET",
            f"/projects/{_pid(repo)}/merge_requests?state=opened&source_branch={quote(source, safe='')}"
            f"&target_branch={quote(target, safe='')}")
        data = found[0] if isinstance(found, list) and found else None
        if data is None:
            raise
    need = goal is not None and merge_needs_approval(session, goal, issue.project_id)
    now = iso()
    row = tm.TeamMergeRequest(
        id=new_id("tmr"), space_id=issue.space_id, goal_id=goal.id if goal else None, issue_id=issue.id,
        project_id=issue.project_id, employee_id=ident.employee_id, run_id=ident.run_id, connection_id=conn.id,
        repo=repo, source_branch=source, target_branch=target, title=title[:512], description=description,
        mr_iid=int((data or {}).get("iid") or 0) or None, mr_url=str((data or {}).get("web_url") or ""),
        state="pending" if need else ("verifying" if goal is not None else "open"), error="", reason="",
        created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    _timeline(session, row, "merge_requested", f"{_ident(session, issue)}: {source} → {target} ({row.mr_url})",
              actor_type=ACTOR_EMPLOYEE, actor_id=ident.employee_id)
    _publish(session, row, ACTOR_EMPLOYEE, ident.employee_id)
    if need:
        inbox = ctx.services.get("inbox")
        if inbox is not None:
            inbox.notify(session, space_id=row.space_id, recipient_id=goal.proposer_id, type="merge_approval",
                         severity="action_required", issue_id=issue.id,
                         title=f"Merge {source} → {target} for goal \"{goal.title}\"?",
                         body=f"{title}\n{row.mr_url}", actor_type=ACTOR_EMPLOYEE, actor_id=ident.employee_id,
                         details={"goal_id": goal.id, "merge_request_id": row.id, "issue_id": issue.id})
        return {**mr_view(session, row), "message": "Merge request opened; it waits for the proposer's approval. "
                                                    "Do not merge it yourself."}
    if row.state == "verifying":
        return {**mr_view(session, row), "message": "Merge request opened. The platform now runs the goal's checks on "
                "your branch and merges it if nothing got worse; you will hear back in a later iteration. Do not merge "
                "it yourself."}
    return {**mr_view(session, row), "message": "Merge request opened in GitLab; humans merge it there."}


# ---------------------------------------------------------------------------
# 主分支保护核对
# ---------------------------------------------------------------------------


def _can(levels: Any, user_id: int, level: int) -> bool:
    for entry in levels or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("user_id") == user_id:
            return True
        need = entry.get("access_level")
        if isinstance(need, int) and need > 0 and level >= need:
            return True
    return False


def merge_protection(session: Session, goal: tm.TeamGoal) -> list[dict[str, Any]]:
    from awb_cp.team.goal_engine import owner_target

    from awb_cp.team.goals import checks_of

    ids = list(dict.fromkeys([c.project_id for c in checks_of(session, [goal.id])[goal.id] if c.project_id] + list(
        session.scalars(select(tm.TeamIssue.project_id).where(
            tm.TeamIssue.goal_id == goal.id, tm.TeamIssue.project_id.is_not(None)).distinct()))))
    target = owner_target(session, goal)
    employee = session.get(tm.TeamEmployee, target[0]) if target else None
    token = str((employee.custom_env_json or {}).get("GITLAB_TOKEN") or "") if employee else ""
    out = []
    for pid in ids:
        project = session.get(tm.TeamProject, pid)
        item: dict[str, Any] = {"project_id": pid, "project_name": project.title if project else "", "detail": ""}
        resource = _git_resource(session, pid)
        parsed = vcs.git_url_project(str((resource.ref_json or {}).get("git_url") or "")) if resource else None
        conn = _connection(session, goal.space_id, parsed[0]) if parsed else None
        if parsed is None:
            out.append({**item, "state": "not_git", "detail": "no GitLab repository in this project"})
            continue
        if conn is None:
            out.append({**item, "state": "no_connection", "detail": f"no GitLab connection for {parsed[0]}"})
            continue
        repo = parsed[1]
        try:
            branch = _target_branch(conn, repo, resource)
            try:
                prot = vcs.gitlab_request(conn.instance_url, conn.access_token, "GET",
                                          f"/projects/{_pid(repo)}/protected_branches/{quote(branch, safe='')}")
            except vcs.GitLabHTTPError as error:
                if error.http_status != 404:
                    raise
                out.append({**item, "state": "unprotected", "detail": f"{branch} is not a protected branch"})
                continue
            if not token:
                out.append({**item, "state": "unknown",
                            "detail": "the owner has no GITLAB_TOKEN, so its GitLab rights cannot be checked"})
                continue
            me = vcs.gitlab_request(conn.instance_url, token, "GET", "/user")
            uid = int((me or {}).get("id") or 0)
            try:
                member = vcs.gitlab_request(conn.instance_url, conn.access_token, "GET",
                                            f"/projects/{_pid(repo)}/members/all/{uid}")
                level = int((member or {}).get("access_level") or 0)
            except vcs.GitLabHTTPError as error:
                if error.http_status != 404:
                    raise
                level = 0
            prot = prot if isinstance(prot, dict) else {}
            if _can(prot.get("push_access_levels"), uid, level) or _can(prot.get("merge_access_levels"), uid, level):
                out.append({**item, "state": "unprotected",
                            "detail": f"the owner's GitLab account can push or merge to {branch}"})
            else:
                out.append({**item, "state": "protected", "detail": f"{branch} is protected from the owner"})
        except TeamError as error:
            out.append({**item, "state": "unknown", "detail": error.message})
    return out


# ---------------------------------------------------------------------------
# 路由与工具
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    from awb_cp.team import goals as g

    current_user = user_dependency(ctx)
    p = tl._p  # noqa: SLF001
    schema = {"type": "object", "additionalProperties": False, "properties": {
        "issue_id": p("string", "Issue whose branch to merge; defaults to the issue of your current run"),
        "source_branch": p("string", "Defaults to your latest branch for that issue"),
        "target_branch": p("string", "Defaults to the project's default branch"),
        "title": p("string", "Merge request title"), "description": p("string", "What changed and why")}}

    def tool(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return create_merge_request(session, tctx, ident, args)

    ctx.tools.register("merge_request_create", category="goal", input_schema=schema, description=(
        "Ask to merge your issue branch into the project's default branch. The platform opens the GitLab merge "
        "request; if the goal requires approval it waits for the proposer, otherwise the platform merges it. Never "
        "merge or push to the default branch yourself."))(tl._checked(schema, tool))  # noqa: SLF001

    def managed_mr(session: Session, mr_id: str, user: dict) -> tm.TeamMergeRequest:
        row = session.get(tm.TeamMergeRequest, mr_id)
        if row is None:
            raise TeamNotFound("merge request not found", "team_merge_request_not_found")
        if not row.goal_id:
            g.require_member(session, row.space_id, user["id"])
            raise TeamConflict("this merge request is not under a goal; handle it in GitLab",
                               "team_merge_request_unmanaged")
        goal, role = g.load_goal_for_user(session, row.goal_id, user["id"])
        g._require_manager(goal, user["id"], role)  # noqa: SLF001
        if row.state != "pending":
            raise TeamConflict(f"merge request is {row.state}", "team_merge_request_status_invalid",
                               data={"state": row.state})
        return row

    @router.post("/v1/merge-requests/{mr_id}/approve")
    def approve_route(mr_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = managed_mr(session, mr_id, user)
            row.decided_by, row.decided_at = user["id"], iso()
            _timeline(session, row, "merge_approved", f"{row.source_branch} → {row.target_branch}",
                      actor_type=ACTOR_MEMBER, actor_id=user["id"])
            merge(session, ctx, row, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(mr_view(session, row))

    @router.post("/v1/merge-requests/{mr_id}/reject")
    def reject_route(mr_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = managed_mr(session, mr_id, user)
            reason = str(body.get("reason") or "").strip()
            row.state, row.reason, row.decided_by, row.decided_at, row.updated_at = (
                "rejected", reason, user["id"], iso(), iso())
            _timeline(session, row, "merge_rejected", f"{row.source_branch} → {row.target_branch}: {reason}",
                      actor_type=ACTOR_MEMBER, actor_id=user["id"])
            _publish(session, row, ACTOR_MEMBER, user["id"])
            _wake_owner(session, ctx, row, "merge_rejected",
                        f"Merge request {row.mr_url or row.source_branch} was rejected"
                        + (f": {reason}" if reason else "."))
            return ok(mr_view(session, row))

    @router.get("/v1/goals/{goal_id}/merge-protection")
    def protection_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = g.load_goal_for_user(session, goal_id, user["id"])
            return ok(merge_protection(session, goal))
