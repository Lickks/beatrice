"""任务依赖、重复关系、交付物、全局搜索、当前用户。

- ``GET    /team/v1/issues/{id}/dependencies``           → ``[{id, type, issue, created_by_type, created_by_id, created_at}]``，
  ``type`` 是从本任务看的关系：blocks（本任务阻塞对方）/ blocked_by / related
- ``POST   /team/v1/issues/{id}/dependencies`` ``{depends_on_issue_id, type}`` → 同上一条
- ``DELETE /team/v1/issues/{id}/dependencies/{dep_id}``
- ``GET    /team/v1/issues/{id}/duplicates``             → ``{duplicate_of, duplicates}``（照 Multica ListIssueDuplicates）
- ``GET    /team/v1/issues/{id}/deliverables``           → ``{files:[{key, latest, versions}], branches:[...]}``
- ``GET    /team/v1/spaces/{id}/search?q=&limit=``       → ``{issues, projects, employees, squads, skills, comments}``
- ``GET    /team/v1/me``                                 → ``{id, username, display_name}``

一对任务之间只存一条依赖（``A blocks B`` 与 ``B blocked_by A`` 是同一条）；两边各记一条动态
``dependency_added`` / ``dependency_removed``，并各发一次 ``issue:updated``（``changes: ["dependencies"]``）。
"""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_MEMBER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamNotFound,
    can_view_employee,
    iso,
    new_id,
    ok,
    publish,
    record_activity,
    require_member,
    user_dependency,
)
from awb_cp.team.issues import (
    attachment_view,
    get_issue,
    identifier,
    issue_view,
    issue_views,
    live_duplicate_of,
    load_issue_for_user,
    query_issues,
)
from awb_cp.team.statuses import CATEGORY_CLOSED, CATEGORY_DONE

DEPENDENCY_TYPES = ("blocks", "blocked_by", "related")
INVERSE = {"blocks": "blocked_by", "blocked_by": "blocks", "related": "related"}
SEARCH_LIMIT = 8
SNIPPET = 60


# ---------------------------------------------------------------------------
# 依赖
# ---------------------------------------------------------------------------


def dependency_views(session: Session, issue: tm.TeamIssue) -> list[dict[str, Any]]:
    D = tm.TeamIssueDependency
    rows = list(session.scalars(select(D).where(or_(D.issue_id == issue.id, D.depends_on_issue_id == issue.id))
                                .order_by(D.created_at)))
    others = {r.depends_on_issue_id if r.issue_id == issue.id else r.issue_id for r in rows}
    views = {v["id"]: v for v in issue_views(session, list(session.scalars(
        select(tm.TeamIssue).where(tm.TeamIssue.id.in_(others)))))}
    out = []
    for r in rows:
        mine = r.issue_id == issue.id
        other = views.get(r.depends_on_issue_id if mine else r.issue_id)
        if other is not None:
            out.append({"id": r.id, "type": r.type if mine else INVERSE[r.type], "issue": other,
                        "created_by_type": r.created_by_type, "created_by_id": r.created_by_id,
                        "created_at": r.created_at})
    return out


def _touch(session: Session, issue: tm.TeamIssue, actor_type: str, actor_id: str, action: str,
           details: dict[str, Any]) -> None:
    issue.revision = int(issue.revision) + 1
    record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=actor_type, actor_id=actor_id,
                    action=action, details=details)
    publish(session, "issue:updated", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision),
                                       "changes": ["dependencies"]},
            space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)


def _record_both(session: Session, a: tm.TeamIssue, b: tm.TeamIssue, dep_type: str, action: str,
                 actor_type: str, actor_id: str) -> None:
    """a 视角的关系是 dep_type；两边各记一条，details 写对方编号（对方删了也读得懂）。"""
    _touch(session, a, actor_type, actor_id, action,
           {"type": dep_type, "issue_id": b.id, "identifier": identifier(session, b)})
    _touch(session, b, actor_type, actor_id, action,
           {"type": INVERSE[dep_type], "issue_id": a.id, "identifier": identifier(session, a)})


def add_dependency(session: Session, ctx: TeamContext, issue_id: str, *, depends_on_issue_id: Any, dep_type: Any,
                   actor_type: str, actor_id: str) -> tm.TeamIssueDependency:
    issue = get_issue(session, issue_id)
    if dep_type not in DEPENDENCY_TYPES:
        raise TeamError(f"type must be one of {', '.join(DEPENDENCY_TYPES)}", "team_dependency_invalid")
    if not depends_on_issue_id or depends_on_issue_id == issue.id:
        raise TeamError("an issue cannot depend on itself", "team_dependency_invalid")
    other = session.get(tm.TeamIssue, str(depends_on_issue_id))
    if other is None or other.space_id != issue.space_id:
        raise TeamError("issue not found in this team space", "team_dependency_invalid")
    D = tm.TeamIssueDependency
    if session.scalar(select(D.id).where(or_((D.issue_id == issue.id) & (D.depends_on_issue_id == other.id),
                                             (D.issue_id == other.id) & (D.depends_on_issue_id == issue.id)))):
        raise TeamConflict("these issues are already linked; remove the existing link first",
                           "team_dependency_exists")
    row = D(id=new_id("tdep"), space_id=issue.space_id, issue_id=issue.id, depends_on_issue_id=other.id,
            type=dep_type, created_by_type=actor_type, created_by_id=actor_id, created_at=iso())
    session.add(row)
    _record_both(session, issue, other, dep_type, "dependency_added", actor_type, actor_id)
    return row


def remove_dependency(session: Session, ctx: TeamContext, issue_id: str, dep_id: str, *, actor_type: str,
                      actor_id: str) -> None:
    row = session.get(tm.TeamIssueDependency, dep_id)
    if row is None or issue_id not in (row.issue_id, row.depends_on_issue_id):
        raise TeamNotFound("dependency not found", "team_dependency_not_found")
    a, b = session.get(tm.TeamIssue, row.issue_id), session.get(tm.TeamIssue, row.depends_on_issue_id)
    session.delete(row)
    if a is not None and b is not None:
        _record_both(session, a, b, row.type, "dependency_removed", actor_type, actor_id)


# ---------------------------------------------------------------------------
# 重复、交付物
# ---------------------------------------------------------------------------


def duplicates(session: Session, issue: tm.TeamIssue) -> dict[str, Any]:
    original = session.get(tm.TeamIssue, live_duplicate_of(issue) or "")
    rows = list(session.scalars(select(tm.TeamIssue).where(
        tm.TeamIssue.duplicate_of_issue_id == issue.id, tm.TeamIssue.status == "cancelled")
        .order_by(tm.TeamIssue.created_at)))
    return {"duplicate_of": issue_view(session, original) if original else None,
            "duplicates": issue_views(session, rows)}


def deliverables(session: Session, issue: tm.TeamIssue) -> dict[str, Any]:
    """照 Multica collectDeliverableFiles：评论（type=comment、没删）里上传的文件，同名同类型算同一文件的多个版本，
    按最新版本倒序。另加本任务运行推出的分支（每个分支取最近一次运行）。"""
    rows = session.scalars(
        select(tm.TeamAttachment).join(tm.TeamComment, tm.TeamComment.id == tm.TeamAttachment.comment_id)
        .where(tm.TeamAttachment.issue_id == issue.id, tm.TeamComment.type == "comment",
               tm.TeamComment.deleted_at.is_(None))
        .order_by(tm.TeamAttachment.created_at, tm.TeamAttachment.id))
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for a in rows:
        groups[f"{a.content_type.split(';')[0].strip().lower()}\u0000{a.filename.strip()}"].append(attachment_view(a))
    files = sorted(({"key": k, "versions": v, "latest": v[-1]} for k, v in groups.items()),
                   key=lambda f: f["latest"]["created_at"], reverse=True)
    branches: dict[str, dict[str, Any]] = {}
    for run in session.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue.id,
                                                        tm.TeamRun.branch_name.is_not(None),
                                                        tm.TeamRun.branch_name != "")
                               .order_by(tm.TeamRun.created_at.desc())):
        if run.branch_name not in branches:
            emp = session.get(tm.TeamEmployee, run.employee_id)
            branches[run.branch_name] = {"branch_name": run.branch_name, "run_id": run.id, "status": run.status,
                                         "employee_id": run.employee_id, "employee_name": emp.name if emp else "",
                                         "at": run.completed_at or run.started_at or run.created_at}
    return {"files": files, "branches": list(branches.values())}


# ---------------------------------------------------------------------------
# 搜索
# ---------------------------------------------------------------------------


def _like(col: Any, q: str) -> Any:
    return func.lower(col).contains(q.lower(), autoescape=True)


def _snippet(text: str, q: str) -> str:
    at = text.lower().find(q.lower())
    start = max(0, at - SNIPPET // 2)
    body = " ".join(text[start:start + SNIPPET + len(q)].split())
    return ("…" if start else "") + body + ("…" if start + SNIPPET + len(q) < len(text) else "")


def search(session: Session, space_id: str, user_id: str, q: str, limit: int = SEARCH_LIMIT) -> dict[str, Any]:
    """Cmd-K：任务（编号或标题；已完成 / 已取消排在后面）、项目、数字员工（看得见的）、小队、Skills、评论片段。"""
    q = q.strip()
    empty: dict[str, Any] = {"issues": [], "projects": [], "employees": [], "squads": [], "skills": [], "comments": []}
    if not q:
        return empty
    found = query_issues(session, space_id, {"q": q, "sort": "updated_at", "direction": "desc", "limit": 50})["issues"]
    closed = (CATEGORY_DONE, CATEGORY_CLOSED)
    issues = sorted(found, key=lambda i: i["status_category"] in closed)[:limit]
    keys = ("id", "identifier", "title", "status", "status_category", "status_name", "priority")
    out = {**empty, "issues": [{k: i[k] for k in keys} for i in issues]}
    out["projects"] = [{"id": p.id, "title": p.title, "icon": p.icon, "status": p.status} for p in session.scalars(
        select(tm.TeamProject).where(tm.TeamProject.space_id == space_id, _like(tm.TeamProject.title, q))
        .order_by(tm.TeamProject.updated_at.desc()).limit(limit))]
    emps = session.scalars(select(tm.TeamEmployee).where(
        tm.TeamEmployee.space_id == space_id, tm.TeamEmployee.archived_at.is_(None), _like(tm.TeamEmployee.name, q))
        .order_by(tm.TeamEmployee.name))
    out["employees"] = [{"id": e.user_id, "name": e.name, "avatar": e.avatar}
                        for e in emps if can_view_employee(session, e, user_id)][:limit]
    out["squads"] = [{"id": s.id, "name": s.name, "avatar": s.avatar} for s in session.scalars(
        select(tm.TeamSquad).where(tm.TeamSquad.space_id == space_id, tm.TeamSquad.archived_at.is_(None),
                                   _like(tm.TeamSquad.name, q)).order_by(tm.TeamSquad.name).limit(limit))]
    out["skills"] = [{"id": s.id, "name": s.name, "description": s.description} for s in session.scalars(
        select(tm.TeamSkill).where(tm.TeamSkill.space_id == space_id, or_(
            _like(tm.TeamSkill.name, q), _like(tm.TeamSkill.description, q))).order_by(tm.TeamSkill.name).limit(limit))]
    rows = session.execute(
        select(tm.TeamComment, tm.TeamIssue).join(tm.TeamIssue, tm.TeamIssue.id == tm.TeamComment.issue_id)
        .where(tm.TeamComment.space_id == space_id, tm.TeamComment.deleted_at.is_(None),
               _like(tm.TeamComment.content, q))
        .order_by(tm.TeamComment.created_at.desc()).limit(limit))
    out["comments"] = [{"id": c.id, "issue_id": i.id, "issue_identifier": identifier(session, i),
                        "issue_title": i.title, "author_type": c.author_type, "author_id": c.author_id,
                        "snippet": _snippet(c.content, q), "created_at": c.created_at} for c, i in rows]
    return out


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/me")
    def me(user: dict = Depends(current_user)):
        return ok({"id": user["id"], "username": user["username"],
                   "display_name": user.get("display_name") or user["username"]})

    @router.get("/v1/issues/{issue_id}/dependencies")
    def list_dependencies(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(dependency_views(session, issue))

    @router.post("/v1/issues/{issue_id}/dependencies")
    def create_dependency(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            row = add_dependency(session, ctx, issue.id, depends_on_issue_id=body.get("depends_on_issue_id"),
                                 dep_type=body.get("type"), actor_type=ACTOR_MEMBER, actor_id=user["id"])
            session.flush()
            return ok(next(d for d in dependency_views(session, issue) if d["id"] == row.id))

    @router.delete("/v1/issues/{issue_id}/dependencies/{dep_id}")
    def delete_dependency(issue_id: str, dep_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            load_issue_for_user(session, issue_id, user["id"])
            remove_dependency(session, ctx, issue_id, dep_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    @router.get("/v1/issues/{issue_id}/duplicates")
    def list_duplicates(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(duplicates(session, issue))

    @router.get("/v1/issues/{issue_id}/deliverables")
    def list_deliverables(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(deliverables(session, issue))

    @router.get("/v1/spaces/{space_id}/search")
    def search_route(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            try:
                limit = max(1, min(int(request.query_params.get("limit") or SEARCH_LIMIT), 50))
            except ValueError as error:
                raise TeamError("limit must be an integer", "team_search_invalid") from error
            return ok(search(session, space_id, user["id"], request.query_params.get("q") or "", limit))
