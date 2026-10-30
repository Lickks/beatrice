"""第 32 项：目标、关键结果、进展汇报的接口与数字员工工具；任务挂目标（issues.py 经 :func:`attach_issue_goal` 调进来）。

接口（团队空间成员；外人一律 404）：

- ``GET    /team/v1/spaces/{id}/goals?status=&parent_id=&project_id=&owner_type=&owner_id=`` 列表（``parent_id=none`` 只要顶层；
  ``project_id``：该项目下有任务挂着的目标）
- ``POST   /team/v1/spaces/{id}/goals``     新建；提出人 = 自己，要能让负责人干活（Access）
- ``GET    /team/v1/goals/{id}``             详情：关键结果（含 ``history``）、任务树、子目标、时间线、已花额度
- ``PATCH  /team/v1/goals/{id}``             提出人 / owner / admin：标题、描述、截止、复盘间隔、停滞阈值、负责人、开工前确认
- ``POST   /team/v1/goals/{id}/key-results``、``PATCH|DELETE /team/v1/key-results/{id}`` 同上；人改当前值可不带证据
- ``POST   /team/v1/goals/{id}/confirm-plan`` 只有提出人：planning → active
- ``POST   /team/v1/goals/{id}/achieve|reopen|cancel|unstall``、``DELETE /team/v1/goals/{id}`` 提出人 / owner / admin
- ``POST   /team/v1/goals/{id}/comments`` ``{content}`` 任何成员：时间线留言，解除停滞并唤醒负责人；目标因员工提问暂停时，
  这条留言就是回复，解除暂停
- ``POST   /team/v1/goals/{id}/checks``、``PATCH|DELETE /team/v1/goal-checks/{id}`` 管理者：完成条件里的检查；人工型
  ``PATCH {confirmed}`` 确认
- ``POST   /team/v1/goals/{id}/run-checks`` 管理者：请平台立即复核命令型检查（goal_checks.py 在节点上跑）
- ``GET    /team/v1/goals/{id}/contract-versions`` 成员：委托单历次版本
- ``POST   /team/v1/goals/{id}/resume`` ``{content?}`` 管理者：解除平台叫停的暂停

委托单 = 目标上的范围、约束（不许改的文件、额度上限、合并审批、SSH 主机名单是平台强制的，constraints 只提醒）、完成条件
（关键结果 + 检查）、停止条件（平台判断的额度 / 连续失败 / 截止 / 不许改的文件 + 员工自报的 stop_when）。改了就出一个新
版本；平台按停止条件暂停目标，暂停期间目标（含子目标）下的运行不派发（runs._claimable）。

唤醒负责人一律交给 ``ctx.services["goal_reviews"].wake``（复盘、停滞结算、截止提醒都在 goal_reviews.py）。
"""

from __future__ import annotations

import fnmatch
import math
import sys
from collections import defaultdict
from datetime import date
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team import tools as tl
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_invoke_employee,
    display_name,
    iso,
    new_id,
    now_dt,
    ok,
    publish,
    require_member,
    user_dependency,
)

STATUSES = ("planning", "active", "in_review", "achieved", "cancelled")
CLOSED = ("achieved", "cancelled")
COMPARATORS = ("gte", "lte", "eq")
DEFAULT_REVIEW_INTERVAL = 86400
DEFAULT_STALL_THRESHOLD = 3
DEFAULT_FAIL_LIMIT = 3
MIN_REVIEW_INTERVAL = 600
MAX_REVIEW_INTERVAL = 366 * 86400
MAX_STALL_THRESHOLD = 10000
#: 委托单字段：接口里的名字 → 列名
CONTRACT_COLUMNS = {
    "scope": "scope", "scope_project_ids": "scope_project_ids_json", "constraints": "constraints",
    "protected_paths": "protected_paths_json", "token_budget": "token_budget", "fail_limit": "fail_limit",
    "stop_when": "stop_when", "ssh_hosts": "ssh_hosts_json", "require_merge_approval": "require_merge_approval",
}
#: 这些列变了就出一个新的委托单版本（另有关键结果、检查的定义）
VERSIONED_COLUMNS = {"title": "title", "description": "description", "due_date": "due_date", **CONTRACT_COLUMNS}
PATCHABLE = ("title", "description", "due_date", "review_interval_seconds", "stall_threshold", "owner_type",
             "owner_id", "require_plan_confirm", *CONTRACT_COLUMNS)
#: 负责人起草计划时能填的委托单字段；额度、连续失败上限、合并审批、SSH 主机名单是人给的边界
DRAFTABLE = ("scope", "scope_project_ids", "constraints", "protected_paths", "stop_when")
CHECK_KINDS = ("command", "manual")
CHECK_TIMEOUT_DEFAULT = 600
CHECK_TIMEOUT_RANGE = (10, 3600)
PAUSE_REASONS = ("budget", "failures", "deadline", "protected_paths", "question")
MAX_LIST_ITEMS = 100


def _bad(message: str, code: str = "team_goal_invalid") -> TeamError:
    return TeamError(message, code)


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def met(kr: tm.TeamGoalKeyResult) -> bool:
    if kr.comparator == "lte":
        return kr.current_value <= kr.target_value
    if kr.comparator == "eq":
        return math.isclose(kr.current_value, kr.target_value, rel_tol=1e-9, abs_tol=1e-9)
    return kr.current_value >= kr.target_value


def kr_view(kr: tm.TeamGoalKeyResult) -> dict[str, Any]:
    return {"id": kr.id, "name": kr.name, "comparator": kr.comparator, "target_value": kr.target_value,
            "current_value": kr.current_value, "start_value": kr.start_value, "unit": kr.unit, "met": met(kr)}


def project_names(session: Session, ids: list[str]) -> dict[str, str]:
    if not ids:
        return {}
    return dict(session.execute(select(tm.TeamProject.id, tm.TeamProject.title)
                                .where(tm.TeamProject.id.in_(ids))).tuples().all())


def checks_of(session: Session, goal_ids: list[str]) -> dict[str, list[tm.TeamGoalCheck]]:
    out: dict[str, list[tm.TeamGoalCheck]] = defaultdict(list)
    if goal_ids:
        for c in session.scalars(select(tm.TeamGoalCheck).where(tm.TeamGoalCheck.goal_id.in_(goal_ids))
                                 .order_by(tm.TeamGoalCheck.position, tm.TeamGoalCheck.created_at)):
            out[c.goal_id].append(c)
    return out


def check_view(session: Session, c: tm.TeamGoalCheck, names: dict[str, str] | None = None) -> dict[str, Any]:
    if names is None:
        names = project_names(session, [c.project_id] if c.project_id else [])
    return {"id": c.id, "goal_id": c.goal_id, "kind": c.kind, "name": c.name, "command": c.command or "",
            "project_id": c.project_id, "project_name": names.get(c.project_id or "", ""),
            "timeout_seconds": int(c.timeout_seconds or CHECK_TIMEOUT_DEFAULT), "state": c.state,
            "exit_code": c.exit_code, "output": c.output or "", "ref": c.ref or "", "checked_at": c.checked_at,
            "confirmed_by": c.confirmed_by,
            "confirmed_by_name": display_name(session, c.confirmed_by) if c.confirmed_by else "",
            "confirmed_at": c.confirmed_at, "position": c.position, "created_at": c.created_at,
            "updated_at": c.updated_at}


def goal_views(session: Session, goals: list[tm.TeamGoal]) -> list[dict[str, Any]]:
    if not goals:
        return []
    ids = [g.id for g in goals]
    krs: dict[str, list[tm.TeamGoalKeyResult]] = defaultdict(list)
    for kr in session.scalars(select(tm.TeamGoalKeyResult).where(tm.TeamGoalKeyResult.goal_id.in_(ids))
                              .order_by(tm.TeamGoalKeyResult.position, tm.TeamGoalKeyResult.created_at)):
        krs[kr.goal_id].append(kr)
    checks = checks_of(session, ids)
    counts = dict(session.execute(select(tm.TeamIssue.goal_id, func.count()).where(tm.TeamIssue.goal_id.in_(ids))
                                  .group_by(tm.TeamIssue.goal_id)).tuples().all())
    names = project_names(session, sorted({p for g in goals for p in (g.scope_project_ids_json or [])}))
    out = []
    for g in goals:
        items = [kr_view(k) for k in krs[g.id]]
        met_krs = sum(1 for k in items if k["met"])
        scope_ids = list(g.scope_project_ids_json or [])
        out.append({
            "id": g.id, "space_id": g.space_id, "parent_id": g.parent_id, "title": g.title,
            "description": g.description, "status": g.status, "owner_type": g.owner_type, "owner_id": g.owner_id,
            "owner_name": tl._actor_name(session, g.owner_type, g.owner_id),  # noqa: SLF001
            "proposer_id": g.proposer_id, "proposer_name": display_name(session, g.proposer_id),
            "due_date": g.due_date, "review_interval_seconds": g.review_interval_seconds,
            "stall_threshold": int(g.stall_threshold), "require_plan_confirm": bool(g.require_plan_confirm),
            "plan": g.plan, "plan_submitted_at": g.plan_submitted_at, "plan_confirmed_at": g.plan_confirmed_at,
            "stalled": bool(g.stalled_at), "stalled_at": g.stalled_at, "unchanged_reviews": int(g.unchanged_reviews),
            "next_review_at": g.next_review_at, "last_review_at": g.last_review_at, "key_results": items,
            "progress": {"met": met_krs, "total": len(items)},
            "issue_count": int(counts.get(g.id, 0)), "created_at": g.created_at, "updated_at": g.updated_at,
            "scope": g.scope or "", "scope_project_ids": scope_ids,
            "scope_projects": [{"id": p, "name": names.get(p, "")} for p in scope_ids],
            "constraints": g.constraints or "", "protected_paths": list(g.protected_paths_json or []),
            "token_budget": g.token_budget, "fail_limit": g.fail_limit, "stop_when": g.stop_when or "",
            "ssh_hosts": None if g.ssh_hosts_json is None else list(g.ssh_hosts_json),
            "require_merge_approval": g.require_merge_approval is not False,
            "paused": bool(g.paused_at), "paused_at": g.paused_at, "pause_reason": g.pause_reason,
            "pause_detail": g.pause_detail_json, "consecutive_failures": int(g.consecutive_failures or 0),
            "contract_version": int(g.contract_version or 1), "checks_running": bool(g.checks_requested_at),
            "done_progress": {"met": met_krs + sum(1 for c in checks[g.id] if c.state == "passed"),
                              "total": len(items) + len(checks[g.id])},
        })
    return out


def goal_view(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    return goal_views(session, [goal])[0]


def change_view(session: Session, row: tm.TeamGoalKeyResultChange) -> dict[str, Any]:
    return {"id": row.id, "goal_id": row.goal_id, "key_result_id": row.key_result_id, "prev_value": row.prev_value,
            "value": row.value, "evidence": row.evidence_json or [], "note": row.note, "actor_type": row.actor_type,
            "actor_id": row.actor_id, "actor_name": tl._actor_name(session, row.actor_type, row.actor_id),  # noqa: SLF001
            "run_id": row.run_id, "created_at": row.created_at}


def update_view(session: Session, row: tm.TeamGoalUpdate) -> dict[str, Any]:
    return {"id": row.id, "goal_id": row.goal_id, "kind": row.kind, "event": row.event,
            "author_type": row.author_type, "author_id": row.author_id,
            "author_name": tl._actor_name(session, row.author_type, row.author_id),  # noqa: SLF001
            "run_id": row.run_id, "content": row.content, "achievements": row.achievements,
            "next_steps": row.next_steps, "risks": row.risks, "abandoned": row.abandoned or "",
            "decisions": row.decisions_json or [], "kr_changes": row.kr_changes_json or [],
            "created_at": row.created_at}


def goal_tree_ids(session: Session, goal: tm.TeamGoal) -> list[str]:
    """这个目标和它所有层级的子目标。"""
    ids, frontier = [goal.id], [goal.id]
    while frontier:
        frontier = [i for i in session.scalars(select(tm.TeamGoal.id).where(tm.TeamGoal.parent_id.in_(frontier)))
                    if i not in ids]
        ids += frontier
    return ids


def issue_tree(session: Session, goal: tm.TeamGoal) -> list[dict[str, Any]]:
    """挂在目标上的任务及其各级子任务（子任务挂没挂目标都算），带创建者、负责人名字。"""
    from awb_cp.team.issues import issue_views

    rows = list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id)))
    seen = {r.id for r in rows}
    frontier = list(seen)
    while frontier:
        kids = [r for r in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.parent_id.in_(frontier)))
                if r.id not in seen]
        seen |= {r.id for r in kids}
        rows += kids
        frontier = [r.id for r in kids]
    rows.sort(key=lambda r: r.number)
    out = []
    for view in issue_views(session, rows):
        view.pop("description", None)
        view["creator_name"] = tl._actor_name(session, view["creator_type"], view["creator_id"])  # noqa: SLF001
        view["assignee_name"] = tl._actor_name(session, view["assignee_type"], view["assignee_id"])  # noqa: SLF001
        out.append(view)
    return out


def goal_usage(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    """已花额度：goal_id 是本目标或其子目标的运行，加上挂在这些目标上的任务里 goal_id 为空的旧运行。"""
    from awb_cp.team.usage import TOKEN_FIELDS, totals, unpriced_models

    ids = goal_tree_ids(session, goal)
    issue_ids = select(tm.TeamIssue.id).where(tm.TeamIssue.goal_id.in_(ids))
    runs = list(session.scalars(select(tm.TeamRun).where(or_(
        tm.TeamRun.goal_id.in_(ids), and_(tm.TeamRun.goal_id.is_(None), tm.TeamRun.issue_id.in_(issue_ids))))))
    out = {**totals(runs), "unpriced_models": unpriced_models(runs)}
    out["total_tokens"] = sum(int(out.get(f) or 0) for f in TOKEN_FIELDS)
    return out


def goal_chain(session: Session, goal: tm.TeamGoal) -> list[tm.TeamGoal]:
    """这个目标和它的各级上级目标（近的在前）。"""
    chain, seen = [goal], {goal.id}
    while chain[-1].parent_id and chain[-1].parent_id not in seen:
        parent = session.get(tm.TeamGoal, chain[-1].parent_id)
        if parent is None:
            break
        chain.append(parent)
        seen.add(parent.id)
    return chain


def paused_goal_for(session: Session, goal_id: str | None) -> tm.TeamGoal | None:
    """运行所属目标或它的上级被暂停了就返回那个被暂停的目标（runs._claimable 用）。"""
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is None:
        return None
    return next((g for g in goal_chain(session, goal) if g.paused_at and g.status not in CLOSED), None)


def effective_ssh_hosts(session: Session, goal_id: str | None) -> list[str] | None:
    """离运行最近的设了 SSH 主机名单的目标；都没设返回 None（不限）。"""
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is None:
        return None
    for g in goal_chain(session, goal):
        if g.ssh_hosts_json is not None:
            return [str(h) for h in g.ssh_hosts_json]
    return None


def goal_detail(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    from awb_cp.team.merge_requests import goal_merge_requests

    view = goal_view(session, goal)
    history: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in session.scalars(select(tm.TeamGoalKeyResultChange).where(tm.TeamGoalKeyResultChange.goal_id == goal.id)
                               .order_by(tm.TeamGoalKeyResultChange.created_at)):
        history[row.key_result_id].append(change_view(session, row))
    for kr in view["key_results"]:
        kr["history"] = history.get(kr["id"], [])
    view["issues"] = issue_tree(session, goal)
    view["sub_goals"] = goal_views(session, list(session.scalars(
        select(tm.TeamGoal).where(tm.TeamGoal.parent_id == goal.id).order_by(tm.TeamGoal.created_at))))
    view["updates"] = [update_view(session, u) for u in session.scalars(
        select(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.goal_id == goal.id).order_by(tm.TeamGoalUpdate.created_at))]
    view["usage"] = goal_usage(session, goal)
    rows = checks_of(session, [goal.id])[goal.id]
    names = project_names(session, sorted({c.project_id for c in rows if c.project_id}))
    view["checks"] = [check_view(session, c, names) for c in rows]
    view["merge_requests"] = goal_merge_requests(session, goal.id)
    return view


# ---------------------------------------------------------------------------
# 读取与校验
# ---------------------------------------------------------------------------


def get_goal(session: Session, goal_id: str, space_id: str | None = None) -> tm.TeamGoal:
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is None or (space_id is not None and goal.space_id != space_id):
        raise TeamNotFound("goal not found", "team_goal_not_found")
    return goal


def load_goal_for_user(session: Session, goal_id: str, user_id: str) -> tuple[tm.TeamGoal, str]:
    """取目标并校验成员资格；外人与不存在同样 404。返回 (目标, 角色)。"""
    goal = get_goal(session, goal_id)
    return goal, require_member(session, goal.space_id, user_id)


def _require_manager(goal: tm.TeamGoal, user_id: str, role: str) -> None:
    if user_id != goal.proposer_id and role not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("only the proposer or a team-space owner / admin can do this", "team_goal_forbidden")


def _num(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise _bad(f"{field} must be a number")
    return float(value)


def _kr_fields(raw: Any, *, partial: bool = False) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise _bad("each key result must be an object")
    out: dict[str, Any] = {}
    if "name" in raw or not partial:
        name = str(raw.get("name") or "").strip()
        if not name:
            raise _bad("key result name is required")
        out["name"] = name[:256]
    if "comparator" in raw or not partial:
        comparator = raw.get("comparator") or "gte"
        if comparator not in COMPARATORS:
            raise _bad("comparator must be gte, lte or eq")
        out["comparator"] = comparator
    if "target_value" in raw or not partial:
        out["target_value"] = _num(raw.get("target_value"), "target_value")
    if "unit" in raw:
        out["unit"] = str(raw.get("unit") or "")[:32]
    if raw.get("current_value") is not None:
        out["current_value"] = _num(raw["current_value"], "current_value")
    return out


def _parse_krs(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or not raw:
        raise _bad("at least one key result is required", "team_goal_key_result_required")
    return [_kr_fields(item) for item in raw]


def _add_krs(session: Session, goal: tm.TeamGoal, items: list[dict[str, Any]]) -> None:
    now = iso()
    base = session.scalar(select(func.max(tm.TeamGoalKeyResult.position))
                          .where(tm.TeamGoalKeyResult.goal_id == goal.id)) or 0
    for i, item in enumerate(items, start=1):
        current = item.get("current_value", 0.0)
        session.add(tm.TeamGoalKeyResult(
            id=new_id("tgkr"), goal_id=goal.id, space_id=goal.space_id, name=item["name"],
            comparator=item["comparator"], target_value=item["target_value"], current_value=current,
            start_value=current, unit=item.get("unit", ""), position=float(base) + i, created_at=now, updated_at=now))
    session.flush()


def _check_owner(session: Session, space_id: str, owner_type: Any, owner_id: Any, proposer_id: str) -> None:
    """负责人是本团队空间的数字员工或小队（看 leader），且提出人能让它干活（Access）。"""
    if owner_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, str(owner_id or ""))
        if emp is None or emp.space_id != space_id or emp.archived_at:
            raise _bad("owner must be an active digital employee of this team space", "team_goal_owner_invalid")
    elif owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, str(owner_id or ""))
        if squad is None or squad.space_id != space_id or squad.archived_at:
            raise _bad("owner must be an active squad of this team space", "team_goal_owner_invalid")
        emp = session.get(tm.TeamEmployee, squad.leader_id)
        if emp is None or emp.archived_at:
            raise _bad("squad leader is archived", "team_goal_owner_invalid")
    else:
        raise _bad("owner_type must be 'employee' or 'squad'", "team_goal_owner_invalid")
    if not can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=proposer_id):
        raise TeamForbidden("the proposer cannot assign work to this owner", "team_invoke_forbidden")


def _settings(body: dict[str, Any], *, create: bool) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if "title" in body or create:
        title = str(body.get("title") or "").strip()
        if not title:
            raise _bad("title is required")
        out["title"] = title[:512]
    if "description" in body or create:
        out["description"] = str(body.get("description") or "")
    if body.get("due_date") not in (None, ""):
        try:
            out["due_date"] = date.fromisoformat(str(body["due_date"])).isoformat()
        except ValueError as error:
            raise _bad("invalid due_date format, expected YYYY-MM-DD") from error
    elif "due_date" in body or create:
        out["due_date"] = None
    if "review_interval_seconds" in body:
        value = body["review_interval_seconds"]
        if value is not None and (isinstance(value, bool) or not isinstance(value, int)
                                  or not MIN_REVIEW_INTERVAL <= value <= MAX_REVIEW_INTERVAL):
            raise _bad(f"review_interval_seconds must be null or an integer between {MIN_REVIEW_INTERVAL} "
                       f"and {MAX_REVIEW_INTERVAL}")
        out["review_interval_seconds"] = value
    elif create:
        out["review_interval_seconds"] = DEFAULT_REVIEW_INTERVAL
    if "stall_threshold" in body:
        value = body["stall_threshold"]
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_STALL_THRESHOLD:
            raise _bad(f"stall_threshold must be an integer between 1 and {MAX_STALL_THRESHOLD}")
        out["stall_threshold"] = value
    elif create:
        out["stall_threshold"] = DEFAULT_STALL_THRESHOLD
    if "require_plan_confirm" in body:
        if not isinstance(body["require_plan_confirm"], bool):
            raise _bad("require_plan_confirm must be a boolean")
        out["require_plan_confirm"] = body["require_plan_confirm"]
    elif create:
        out["require_plan_confirm"] = True
    return out


def _str_list(value: Any, field: str, *, size: int = 512) -> list[str]:
    if not isinstance(value, list) or len(value) > MAX_LIST_ITEMS:
        raise _bad(f"{field} must be a list of at most {MAX_LIST_ITEMS} strings")
    out = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise _bad(f"{field} items must be non-empty strings")
        out.append(item.strip()[:size])
    return list(dict.fromkeys(out))


def _opt_positive(value: Any, field: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise _bad(f"{field} must be null or an integer >= 1")
    return value


def _contract(session: Session, space_id: str, body: dict[str, Any], *, create: bool,
              only: tuple[str, ...] = tuple(CONTRACT_COLUMNS)) -> dict[str, Any]:
    """委托单字段 → 列值（只取 ``only`` 里的；新建时没给的填默认）。"""
    def given(key: str) -> bool:
        return key in only and key in body

    out: dict[str, Any] = {}
    for key in ("scope", "constraints", "stop_when"):
        if given(key) or create:
            out[key] = str(body.get(key) or "")
    if given("scope_project_ids") or create:
        ids = _str_list(body.get("scope_project_ids") or [], "scope_project_ids", size=64)
        for pid in ids:
            project = session.get(tm.TeamProject, pid)
            if project is None or project.space_id != space_id:
                raise _bad(f"project {pid} is not in this team space", "team_goal_project_invalid")
        out["scope_project_ids_json"] = ids
    if given("protected_paths") or create:
        out["protected_paths_json"] = [p.removeprefix("./") for p in
                                       _str_list(body.get("protected_paths") or [], "protected_paths")]
    if given("token_budget"):
        out["token_budget"] = _opt_positive(body["token_budget"], "token_budget")
    elif create:
        out["token_budget"] = None
    if given("fail_limit"):
        out["fail_limit"] = _opt_positive(body["fail_limit"], "fail_limit")
    elif create:
        out["fail_limit"] = DEFAULT_FAIL_LIMIT
    if given("ssh_hosts"):
        hosts = body["ssh_hosts"]
        out["ssh_hosts_json"] = None if hosts is None else _str_list(hosts, "ssh_hosts", size=256)
    elif create:
        out["ssh_hosts_json"] = None
    if given("require_merge_approval"):
        if not isinstance(body["require_merge_approval"], bool):
            raise _bad("require_merge_approval must be a boolean")
        out["require_merge_approval"] = body["require_merge_approval"]
    elif create:
        out["require_merge_approval"] = True
    return out


def _check_fields(session: Session, space_id: str, raw: Any, *, kind: str | None = None) -> dict[str, Any]:
    """一条检查的字段。``kind`` 给了表示改已有的那条（部分字段）。"""
    if not isinstance(raw, dict):
        raise _bad("each check must be an object", "team_goal_check_invalid")
    partial = kind is not None
    out: dict[str, Any] = {}
    if not partial:
        kind = raw.get("kind")
        if kind not in CHECK_KINDS:
            raise _bad("check kind must be 'command' or 'manual'", "team_goal_check_invalid")
        out["kind"] = kind
    if "name" in raw or not partial:
        name = str(raw.get("name") or "").strip()
        if not name:
            raise _bad("check name is required", "team_goal_check_invalid")
        out["name"] = name[:256]
    if kind != "command":
        return out
    if "command" in raw or not partial:
        command = str(raw.get("command") or "").strip()
        if not command:
            raise _bad("a command check needs a command", "team_goal_check_invalid")
        out["command"] = command
    if "project_id" in raw or not partial:
        pid = str(raw.get("project_id") or "")
        project = session.get(tm.TeamProject, pid) if pid else None
        if project is None or project.space_id != space_id:
            raise _bad("a command check needs a project of this team space", "team_goal_check_invalid")
        out["project_id"] = pid
    if "timeout_seconds" in raw:
        value, (low, high) = raw["timeout_seconds"], CHECK_TIMEOUT_RANGE
        if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
            raise _bad(f"timeout_seconds must be an integer between {low} and {high}", "team_goal_check_invalid")
        out["timeout_seconds"] = value
    return out


def _parse_checks(session: Session, space_id: str, raw: Any) -> list[dict[str, Any]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise _bad("checks must be a list", "team_goal_check_invalid")
    return [_check_fields(session, space_id, item) for item in raw]


def _add_checks(session: Session, goal: tm.TeamGoal, items: list[dict[str, Any]]) -> None:
    now = iso()
    base = session.scalar(select(func.max(tm.TeamGoalCheck.position)).where(tm.TeamGoalCheck.goal_id == goal.id)) or 0
    for i, item in enumerate(items, start=1):
        session.add(tm.TeamGoalCheck(
            id=new_id("tgck"), goal_id=goal.id, space_id=goal.space_id, kind=item["kind"], name=item["name"],
            command=item.get("command", ""), project_id=item.get("project_id"),
            timeout_seconds=item.get("timeout_seconds", CHECK_TIMEOUT_DEFAULT), position=float(base) + i,
            state="pending", output="", ref="", created_at=now, updated_at=now))
    session.flush()


def _drop_checks(session: Session, goal_id: str) -> None:
    session.execute(delete(tm.TeamGoalCheck).where(tm.TeamGoalCheck.goal_id == goal_id))


def done_condition_count(session: Session, goal_id: str) -> int:
    krs = session.scalar(select(func.count()).select_from(tm.TeamGoalKeyResult)
                         .where(tm.TeamGoalKeyResult.goal_id == goal_id)) or 0
    checks = session.scalar(select(func.count()).select_from(tm.TeamGoalCheck)
                            .where(tm.TeamGoalCheck.goal_id == goal_id)) or 0
    return int(krs) + int(checks)


def _require_done_condition(session: Session, goal_id: str) -> None:
    if not done_condition_count(session, goal_id):
        raise _bad("define at least one done condition: a key result or a check",
                   "team_goal_done_condition_required")


# ---------------------------------------------------------------------------
# 委托单版本
# ---------------------------------------------------------------------------


def contract_snapshot(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    view = goal_view(session, goal)
    snap = {key: view[key] for key in VERSIONED_COLUMNS}
    snap["key_results"] = [{k: kr[k] for k in ("name", "comparator", "target_value", "unit")}
                           for kr in view["key_results"]]
    snap["checks"] = [{"kind": c.kind, "name": c.name, "command": c.command or "", "project_id": c.project_id,
                       "timeout_seconds": int(c.timeout_seconds or CHECK_TIMEOUT_DEFAULT)}
                      for c in checks_of(session, [goal.id])[goal.id]]
    return snap


def _record_contract(session: Session, goal: tm.TeamGoal, changed: list[str], *, actor_type: str,
                     actor_id: str) -> None:
    session.add(tm.TeamGoalContractVersion(
        id=new_id("tgcv"), goal_id=goal.id, space_id=goal.space_id, version=int(goal.contract_version or 1),
        snapshot_json=contract_snapshot(session, goal), changed_json=sorted(changed), author_type=actor_type,
        author_id=actor_id or "", created_at=iso()))
    session.flush()


def contract_changed(session: Session, ctx: TeamContext, goal: tm.TeamGoal, changed: set[str], *,
                     actor_type: str, actor_id: str) -> None:
    """委托单变了：版本 +1、存快照、记时间线；人改的、目标在推进中就唤醒负责人按新版干活。调用方负责 ``_save``。"""
    if not changed:
        return
    goal.contract_version = int(goal.contract_version or 1) + 1
    _record_contract(session, goal, sorted(changed), actor_type=actor_type, actor_id=actor_id)
    fields = ", ".join(sorted(changed))
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id,
                 event="contract_updated", content=f"v{goal.contract_version}: {fields}")
    if actor_type == ACTOR_MEMBER and goal.status == "active":
        _wake(session, ctx, goal, "contract_changed", actor_type=actor_type, actor_id=actor_id,
              note=f"The goal's contract is now v{goal.contract_version}; changed: {fields}. Follow the new version.")


def contract_versions(session: Session, goal: tm.TeamGoal) -> list[dict[str, Any]]:
    rows = session.scalars(select(tm.TeamGoalContractVersion).where(tm.TeamGoalContractVersion.goal_id == goal.id)
                           .order_by(tm.TeamGoalContractVersion.version.desc(),
                                     tm.TeamGoalContractVersion.created_at.desc()))
    return [{"id": r.id, "version": int(r.version), "snapshot": r.snapshot_json or {}, "changed": r.changed_json or [],
             "author_type": r.author_type, "author_id": r.author_id,
             "author_name": tl._actor_name(session, r.author_type, r.author_id),  # noqa: SLF001
             "created_at": r.created_at} for r in rows]


# ---------------------------------------------------------------------------
# 平台叫停（停止条件）
# ---------------------------------------------------------------------------


def tokens_used(session: Session, goal: tm.TeamGoal) -> int:
    return int(goal_usage(session, goal)["total_tokens"])


def overdue(goal: tm.TeamGoal) -> bool:
    try:
        return bool(goal.due_date) and date.fromisoformat(goal.due_date or "") < now_dt().date()
    except ValueError:
        return False


def protected_hits(patterns: list[str], files: list[str]) -> list[str]:
    """改动文件里命中「不许改」的；``dir/`` 结尾的模式管整个目录，其余按 glob（``*`` 跨目录）。"""
    hits = []
    for path in files:
        name = str(path).removeprefix("./")
        for pattern in patterns:
            if (pattern.endswith("/") and name.startswith(pattern)) or name == pattern or \
                    fnmatch.fnmatchcase(name, pattern):
                hits.append(name)
                break
    return hits


def pause_text(reason: str, detail: dict[str, Any]) -> str:
    if reason == "budget":
        return f"Paused: token budget used up ({detail.get('used')} of {detail.get('budget')} tokens)."
    if reason == "failures":
        return (f"Paused: {detail.get('count')} runs in a row failed for good (limit {detail.get('limit')}); "
                f"last failure: {detail.get('last_failure') or 'unknown'}.")
    if reason == "deadline":
        return f"Paused: past the due date {detail.get('due_date')}."
    if reason == "protected_paths":
        files = ", ".join(detail.get("files") or [])
        where = f" in {detail['issue_identifier']}" if detail.get("issue_identifier") else ""
        return f"Paused: protected files were changed{where}: {files}."
    if reason == "question":
        return f"The owner stopped to ask: {detail.get('question') or ''}"
    return f"Paused: {reason}."


def cancel_queued_goal_runs(session: Session, ctx: TeamContext, goal: tm.TeamGoal) -> None:
    """作废排队中、还没开跑的目标运行（复盘）；正在跑的让它跑完。暂停、停滞、关闭、删除目标时调。"""
    runs = ctx.services.get("runs")
    if runs is None:
        return
    for run in list(session.scalars(select(tm.TeamRun).where(
            tm.TeamRun.goal_id == goal.id, tm.TeamRun.kind == "goal", tm.TeamRun.status.in_(("queued", "deferred"))))):
        runs.cancel(session, run.id, actor_type=ACTOR_SYSTEM, actor_id="")


def pause_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, reason: str, detail: dict[str, Any], *,
               actor_type: str = ACTOR_SYSTEM, actor_id: str = "") -> bool:
    """平台叫停：记时间线、作废排队中的复盘、推提出人（和负责人所有者）收件箱。已暂停或已关闭时不动，返回 False。"""
    from awb_cp.team.goal_reviews import owner_owners

    if goal.paused_at or goal.status in CLOSED:
        return False
    prev = _snapshot(goal)
    changes = _assign(goal, {"paused_at": iso(), "pause_reason": reason, "pause_detail_json": detail})
    text = pause_text(reason, detail)
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id,
                 event="question" if reason == "question" else "paused", content=text)
    cancel_queued_goal_runs(session, ctx, goal)
    inbox = ctx.services.get("inbox")
    if inbox is not None:
        if reason == "question":
            recipients, kind, title = [goal.proposer_id], "goal_question", f"Goal \"{goal.title}\": the owner has a question"
            body = str(detail.get("question") or "")
        else:
            recipients = [goal.proposer_id, *owner_owners(session, goal)]
            kind, title, body = "goal_paused", f"Goal \"{goal.title}\" was paused", text
        for user_id in dict.fromkeys(r for r in recipients if r):
            inbox.notify(session, space_id=goal.space_id, recipient_id=user_id, type=kind, severity="action_required",
                         title=title, body=body, actor_type=actor_type, actor_id=actor_id or None,
                         details={"goal_id": goal.id, "reason": reason, "detail": detail,
                                  **({"question": detail.get("question")} if reason == "question" else {})})
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    return True


def _unpause(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_id: str, content: str) -> None:
    reason = goal.pause_reason
    prev = _snapshot(goal)
    values: dict[str, Any] = {"paused_at": None, "pause_reason": None, "pause_detail_json": None}
    if reason == "failures":
        values["consecutive_failures"] = 0
    changes = _assign(goal, values)
    add_timeline(session, goal, kind="system", author_type=ACTOR_MEMBER, author_id=actor_id, event="resumed",
                 content=content)
    _save(session, ctx, goal, prev, changes, actor_type=ACTOR_MEMBER, actor_id=actor_id)
    if goal.status not in CLOSED:
        _wake(session, ctx, goal, "resumed", actor_type=ACTOR_MEMBER, actor_id=actor_id, note=content)


def resume_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_id: str, content: str = "") -> None:
    if not goal.paused_at:
        raise TeamConflict("goal is not paused", "team_goal_not_paused")
    if goal.pause_reason == "budget" and goal.token_budget and tokens_used(session, goal) >= goal.token_budget:
        raise TeamConflict("the goal is still over its token budget: raise token_budget first",
                           "team_goal_budget_exceeded")
    if goal.pause_reason == "deadline" and overdue(goal):
        raise TeamConflict("the goal is still past its due date: change due_date first", "team_goal_overdue")
    _unpause(session, ctx, goal, actor_id=actor_id, content=content)


def enforce_after_run(session: Session, ctx: TeamContext, run: tm.TeamRun) -> None:
    """一次运行结束后按停止条件判：改了不许改的文件、连续最终失败、额度用完（本目标或上级的上限）。"""
    from awb_cp.team.runs import will_retry

    goal = session.get(tm.TeamGoal, run.goal_id) if run.goal_id else None
    if goal is None or goal.status in CLOSED:
        return
    chain = goal_chain(session, goal)
    patterns = [p for g in chain for p in (g.protected_paths_json or [])]
    hits = protected_hits(patterns, list(run.changed_files_json or [])) if patterns else []
    if hits:
        issue = session.get(tm.TeamIssue, run.issue_id) if run.issue_id else None
        space = session.get(tm.TeamSpace, goal.space_id)
        ident = f"{space.issue_prefix}-{issue.number}" if issue is not None and space is not None else ""
        pause_goal(session, ctx, goal, "protected_paths",
                   {"files": hits[:50], "issue_id": run.issue_id, "issue_identifier": ident, "run_id": run.id})
    if run.status == "failed" and not will_retry(run):
        count = int(goal.consecutive_failures or 0) + 1
        prev = _snapshot(goal)
        _save(session, ctx, goal, prev, _assign(goal, {"consecutive_failures": count}), actor_type=ACTOR_SYSTEM,
              actor_id="")
        if goal.fail_limit and count >= int(goal.fail_limit):
            pause_goal(session, ctx, goal, "failures",
                       {"count": count, "limit": int(goal.fail_limit), "last_failure": run.failure_reason or ""})
    elif run.status == "completed" and goal.consecutive_failures:
        prev = _snapshot(goal)
        _save(session, ctx, goal, prev, _assign(goal, {"consecutive_failures": 0}), actor_type=ACTOR_SYSTEM,
              actor_id="")
    for g in chain:
        if g.token_budget and g.status not in CLOSED and not g.paused_at:
            used = tokens_used(session, g)
            if used >= int(g.token_budget):
                pause_goal(session, ctx, g, "budget", {"used": used, "budget": int(g.token_budget)})


def request_checks(session: Session, ctx: TeamContext, goal: tm.TeamGoal, purpose: str, *, actor_type: str,
                   actor_id: str) -> bool:
    """请平台跑一遍命令型检查（goal_checks.py 异步跑）。没有命令型检查返回 False；已在排队时把用途升级成 submit。"""
    if not any(c.kind == "command" for c in checks_of(session, [goal.id])[goal.id]):
        return False
    prev = _snapshot(goal)
    purpose = "submit" if "submit" in (purpose, goal.checks_purpose) else purpose
    changes = _assign(goal, {"checks_requested_at": goal.checks_requested_at or iso(), "checks_purpose": purpose})
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    return True


# ---------------------------------------------------------------------------
# 写入（服务函数）
# ---------------------------------------------------------------------------


def _snapshot(goal: tm.TeamGoal) -> dict[str, Any]:
    return {c.key: getattr(goal, c.key) for c in tm.TeamGoal.__table__.columns}


def _assign(goal: tm.TeamGoal, values: dict[str, Any]) -> set[str]:
    changes = {k for k, v in values.items() if getattr(goal, k) != v}
    for k in changes:
        setattr(goal, k, values[k])
    return changes


def _save(session: Session, ctx: TeamContext, goal: tm.TeamGoal, prev: dict[str, Any], changes: set[str], *,
          actor_type: str, actor_id: str) -> None:
    if not changes:
        return
    goal.revision = int(goal.revision) + 1
    goal.updated_at = iso()
    # 先 emit：订阅者（on_goal_updated）会改 next_review_at 等派生字段，publish 的载荷要带上新值
    ctx.bus.emit(session, "goal.updated", goal=goal, prev=prev, changes=changes, actor_type=actor_type,
                 actor_id=actor_id)
    publish(session, "goal:updated", {"goal": goal_view(session, goal), "changes": sorted(changes)},
            space_id=goal.space_id, actor_type=actor_type, actor_id=actor_id)


def _wake(session: Session, ctx: TeamContext, goal: tm.TeamGoal, reason: str, *, actor_type: str, actor_id: str,
          note: str = "") -> None:
    reviews = ctx.services.get("goal_reviews")
    if reviews is not None:
        reviews.wake(session, goal, reason, actor_type=actor_type, actor_id=actor_id, note=note)


def add_timeline(session: Session, goal: tm.TeamGoal, *, kind: str, author_type: str, author_id: str,
                 event: str = "", content: str = "", run_id: str | None = None, **report: Any) -> tm.TeamGoalUpdate:
    row = tm.TeamGoalUpdate(
        id=new_id("tgup"), goal_id=goal.id, space_id=goal.space_id, kind=kind, author_type=author_type,
        author_id=author_id or "", run_id=run_id, content=content, achievements=report.get("achievements", ""),
        next_steps=report.get("next_steps", ""), risks=report.get("risks", ""),
        decisions_json=report.get("decisions", []), kr_changes_json=report.get("kr_changes", []), event=event,
        created_at=iso())
    session.add(row)
    session.flush()
    publish(session, "goal_update:created", {"goal_id": goal.id, "update": update_view(session, row)},
            space_id=goal.space_id, actor_type=author_type, actor_id=author_id)
    return row


def create_goal(session: Session, ctx: TeamContext, *, space_id: str, actor_type: str, actor_id: str,
                proposer_id: str, body: dict[str, Any], status: str | None = None) -> tm.TeamGoal:
    """新建目标（人、负责人拆子目标、模板安装共用）。``status`` 不给时按 ``require_plan_confirm`` 定 planning / active。

    以 planning 开始的目标可以先不给完成条件（负责人起草计划时补）；直接开工的至少要一条关键结果或检查。"""
    fields = _settings(body, create=True)
    fields.update(_contract(session, space_id, body, create=True))
    owner_type, owner_id = body.get("owner_type"), body.get("owner_id")
    _check_owner(session, space_id, owner_type, owner_id, proposer_id)
    parent_id = body.get("parent_id") or None
    if parent_id:
        get_goal(session, str(parent_id), space_id)
    status = status or ("planning" if fields["require_plan_confirm"] else "active")
    krs = _parse_krs(body["key_results"]) if body.get("key_results") else []
    checks = _parse_checks(session, space_id, body.get("checks"))
    if status != "planning" and not krs and not checks:
        raise _bad("define at least one done condition: a key result or a check",
                   "team_goal_done_condition_required")
    now = iso()
    goal = tm.TeamGoal(
        id=new_id("tgoal"), space_id=space_id, parent_id=parent_id, owner_type=owner_type, owner_id=owner_id,
        proposer_id=proposer_id, created_by_type=actor_type, created_by_id=actor_id, status=status, plan="",
        unchanged_reviews=0, revision=1, contract_version=1, consecutive_failures=0, created_at=now, updated_at=now,
        **fields)
    session.add(goal)
    session.flush()
    _add_krs(session, goal, krs)
    _add_checks(session, goal, checks)
    _record_contract(session, goal, [], actor_type=actor_type, actor_id=actor_id)
    publish(session, "goal:created", {"goal": goal_view(session, goal)}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id)
    ctx.bus.emit(session, "goal.created", goal=goal, actor_type=actor_type, actor_id=actor_id)
    _wake(session, ctx, goal, "created", actor_type=actor_type, actor_id=actor_id)
    return goal


def update_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, body: dict[str, Any], *, actor_id: str) -> None:
    unknown = set(body) - set(PATCHABLE)
    if unknown:
        raise _bad(f"unknown fields: {', '.join(sorted(unknown))}")
    values = _settings(body, create=False)
    values.update(_contract(session, goal.space_id, body, create=False))
    if "owner_type" in body or "owner_id" in body:
        owner = (body.get("owner_type", goal.owner_type), body.get("owner_id", goal.owner_id))
        if owner != (goal.owner_type, goal.owner_id):
            _check_owner(session, goal.space_id, owner[0], owner[1], goal.proposer_id)
        values["owner_type"], values["owner_id"] = owner
    prev = _snapshot(goal)
    changes = _assign(goal, values)
    contract_changed(session, ctx, goal, {k for k, col in VERSIONED_COLUMNS.items() if col in changes},
                     actor_type=ACTOR_MEMBER, actor_id=actor_id)
    if goal.contract_version != prev["contract_version"]:
        changes.add("contract_version")
    _save(session, ctx, goal, prev, changes, actor_type=ACTOR_MEMBER, actor_id=actor_id)


def transition(session: Session, ctx: TeamContext, goal: tm.TeamGoal, status: str, *, allowed: tuple[str, ...],
               event: str, actor_type: str, actor_id: str, content: str = "", run_id: str | None = None,
               **extra: Any) -> None:
    """改状态：先锁行再校验起点（并发的两次确认 / 取消只有一次能过）、记一条 system 时间线、发 goal:updated / goal.updated。
    改到已达成 / 已取消时，排队中的目标运行一并作废。"""
    session.flush()
    session.refresh(goal, with_for_update=True)
    if goal.status not in allowed:
        raise TeamConflict(f"goal is {goal.status}; this needs it to be {' or '.join(allowed)}",
                           "team_goal_status_invalid", data={"status": goal.status})
    prev = _snapshot(goal)
    changes = _assign(goal, {"status": status, **extra})
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id, event=event,
                 content=content, run_id=run_id)
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    if status in CLOSED:
        cancel_queued_goal_runs(session, ctx, goal)


def clear_stall(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str) -> bool:
    """清停滞和复盘计数；原本停滞时记 system ``unstalled``。返回原本是否停滞。"""
    was_stalled = bool(goal.stalled_at)
    prev = _snapshot(goal)
    changes = _assign(goal, {"stalled_at": None, "unchanged_reviews": 0})
    for kr in session.scalars(select(tm.TeamGoalKeyResult).where(tm.TeamGoalKeyResult.goal_id == goal.id)):
        kr.unchanged_reviews = 0
    if was_stalled:
        add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id, event="unstalled")
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    return was_stalled


def add_comment(session: Session, ctx: TeamContext, goal: tm.TeamGoal, content: Any, *, user_id: str
                ) -> tm.TeamGoalUpdate:
    text = str(content or "").strip()
    if not text:
        raise _bad("content is required")
    row = add_timeline(session, goal, kind="comment", author_type=ACTOR_MEMBER, author_id=user_id, content=text)
    ctx.bus.emit(session, "goal.commented", goal=goal, update=row, actor_type=ACTOR_MEMBER, actor_id=user_id)
    # 只在已经停滞时解除；平时留言不清复盘计数——停滞数的是复盘次数，不管是谁叫醒的
    if goal.stalled_at:
        clear_stall(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user_id)
    if goal.paused_at and goal.pause_reason == "question":
        # 员工停下来问的，这条留言就是回答
        _unpause(session, ctx, goal, actor_id=user_id, content=text)
        return row
    if goal.status not in CLOSED:
        _wake(session, ctx, goal, "comment", actor_type=ACTOR_MEMBER, actor_id=user_id, note=text)
    return row


def set_kr_value(session: Session, ctx: TeamContext, kr: tm.TeamGoalKeyResult, value: float, *, actor_type: str,
                 actor_id: str, evidence: list[dict[str, Any]], note: str = "", run_id: str | None = None
                 ) -> tm.TeamGoalKeyResultChange | None:
    """改关键结果当前值：记一行变更（走势 + 证据），发 goal_kr:changed / goal.kr_changed。值没变返回 None。"""
    if value == kr.current_value:
        return None
    now = iso()
    change = tm.TeamGoalKeyResultChange(
        id=new_id("tgkc"), goal_id=kr.goal_id, key_result_id=kr.id, prev_value=kr.current_value, value=value,
        evidence_json=evidence, note=note, actor_type=actor_type, actor_id=actor_id, run_id=run_id, created_at=now)
    kr.current_value, kr.updated_at = value, now
    session.add(change)
    session.flush()
    goal = get_goal(session, kr.goal_id)
    goal.updated_at = now
    publish(session, "goal_kr:changed", {"goal": goal_view(session, goal), "key_result": kr_view(kr),
                                         "change": change_view(session, change)},
            space_id=goal.space_id, actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "goal.kr_changed", goal=goal, key_result=kr, change=change, actor_type=actor_type,
                 actor_id=actor_id, run_id=run_id)
    return change


def _krs_changed(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str,
                 field: str = "key_results") -> None:
    """完成条件的定义变了（关键结果 / 检查的增删改）：当作目标字段 ``field`` 变了，委托单出新版本。"""
    prev = _snapshot(goal)
    contract_changed(session, ctx, goal, {field}, actor_type=actor_type, actor_id=actor_id)
    _save(session, ctx, goal, prev, {field, "contract_version"}, actor_type=actor_type, actor_id=actor_id)


def _drop_krs(session: Session, goal_id: str, kr_ids: list[str] | None = None) -> None:
    KR, KC = tm.TeamGoalKeyResult, tm.TeamGoalKeyResultChange
    session.execute(delete(KC).where(KC.goal_id == goal_id, *([KC.key_result_id.in_(kr_ids)] if kr_ids else [])))
    session.execute(delete(KR).where(KR.goal_id == goal_id, *([KR.id.in_(kr_ids)] if kr_ids else [])))


def delete_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str) -> None:
    """删目标：子目标变顶层、任务摘掉目标，连同关键结果、变更、时间线一起删。"""
    from awb_cp.team.issues import issue_view

    cancel_queued_goal_runs(session, ctx, goal)
    for child in list(session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.parent_id == goal.id))):
        prev = _snapshot(child)
        _save(session, ctx, child, prev, _assign(child, {"parent_id": None}), actor_type=actor_type,
              actor_id=actor_id)
    now = iso()
    for issue in list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id))):
        issue.goal_id = None
        issue.revision = int(issue.revision) + 1
        issue.updated_at = now
        publish(session, "issue:updated", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision),
                                           "changes": ["goal_id"]},
                space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    _drop_krs(session, goal.id)
    _drop_checks(session, goal.id)
    session.execute(delete(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.goal_id == goal.id))
    session.execute(delete(tm.TeamGoalContractVersion).where(tm.TeamGoalContractVersion.goal_id == goal.id))
    for mr in session.scalars(select(tm.TeamMergeRequest).where(tm.TeamMergeRequest.goal_id == goal.id)):
        mr.goal_id = None
    space_id, goal_id = goal.space_id, goal.id
    session.delete(goal)
    publish(session, "goal:deleted", {"goal_id": goal_id}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id)


# ---------------------------------------------------------------------------
# 任务挂目标（issues.create_issue / update_issue 写入前调）
# ---------------------------------------------------------------------------


def attach_issue_goal(session: Session, issue: tm.TeamIssue, f: dict[str, Any], *, is_create: bool,
                      actor_type: str, actor_id: str, run_id: str | None = None) -> bool:
    """从 ``f`` 取走 ``goal_id`` 并定下任务所属目标，返回 ``issue.goal_id`` 是否变了。

    显式 ``goal_id`` 优先（``null`` = 不挂）；新建时否则继承父任务的目标，再否则数字员工在带目标的运行里建的挂上
    运行的目标。自动挂不挂到 achieved / cancelled 的目标；数字员工建会挂到停滞目标的任务 → ``goal_stalled``。"""
    explicit = "goal_id" in f
    goal_id = f.pop("goal_id", None) or None
    if explicit:
        goal = get_goal(session, str(goal_id), issue.space_id) if goal_id else None
    elif is_create:
        parent = session.get(tm.TeamIssue, f.get("parent_id") or "") if f.get("parent_id") else None
        source = parent.goal_id if parent is not None and parent.space_id == issue.space_id else None
        if source is None and actor_type == ACTOR_EMPLOYEE and run_id:
            run = session.get(tm.TeamRun, run_id)
            source = run.goal_id if run is not None else None
        goal = session.get(tm.TeamGoal, source) if source else None
        if goal is not None and (goal.space_id != issue.space_id or goal.status in CLOSED):
            goal = None
    else:
        return False
    if goal is not None and goal.stalled_at and is_create and actor_type == ACTOR_EMPLOYEE:
        raise TeamConflict(
            f"goal {goal.title!r} is stalled: its key results have not moved for {goal.unchanged_reviews} reviews. "
            "Do not create new issues for it; write a progress report (goal_report_create) and wait until the "
            "proposer comments on the goal or unstalls it.", "goal_stalled", data={"goal_id": goal.id})
    new = goal.id if goal is not None else None
    if new == issue.goal_id:
        return False
    issue.goal_id = new
    return True


# ---------------------------------------------------------------------------
# 数字员工工具（category goal）
# ---------------------------------------------------------------------------


def on_owner_side(session: Session, goal: tm.TeamGoal, employee_id: str) -> bool:
    """负责人一方：负责人是这名数字员工，或负责小队的 leader / 成员。"""
    if goal.owner_type == ACTOR_EMPLOYEE:
        return goal.owner_id == employee_id
    squad = session.get(tm.TeamSquad, goal.owner_id)
    if squad is None:
        return False
    return squad.leader_id == employee_id or \
        session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, employee_id)) is not None


def _tool_goal(session: Session, ident: RunIdentity, ref: Any, *, owner_only: bool) -> tm.TeamGoal:
    goal_id = str(ref or "").strip() or ident.goal_id
    if not goal_id:
        raise TeamError("goal_id is required (this run has no goal)", "INVALID_ARGS")
    goal = get_goal(session, goal_id, ident.space_id)
    if on_owner_side(session, goal, ident.employee_id) or (not owner_only and goal.id == ident.goal_id):
        return goal
    raise TeamForbidden("you can only " + ("do this on goals you or your squad own" if owner_only else
                        "work on goals you or your squad own, or the goal of your current run"),
                        "team_goal_forbidden")


def _evidence(session: Session, space_id: str, raw: Any, *, required: bool) -> list[dict[str, Any]]:
    """证据：本团队空间的附件（附件 id 或 blob id）/ 评论，或 http(s) 的 CI 链接；缺了或不对 → ``evidence_required``。"""
    if raw is None and not required:
        return []
    if not isinstance(raw, list) or (required and not raw):
        raise TeamError("updating a key result needs evidence: an attachment, a comment, or a CI link",
                        "evidence_required")
    out = []
    for item in raw:
        kind = item.get("type") if isinstance(item, dict) else None
        ref = str(item.get("id") or "") if isinstance(item, dict) else ""
        if kind == "ci":
            url = str(item.get("url") or "").strip()
            parsed = urlparse(url)
            if parsed.scheme in ("http", "https") and parsed.netloc:
                out.append({"type": "ci", "url": url})
                continue
        elif kind == "attachment" and ref:
            row = session.get(tm.TeamAttachment, ref) or session.get(tm.TeamBlob, ref)
            if row is not None and row.space_id == space_id:
                out.append({"type": "attachment", "id": ref})
                continue
        elif kind == "comment" and ref:
            row = session.get(tm.TeamComment, ref)
            if row is not None and row.space_id == space_id:
                out.append({"type": "comment", "id": ref})
                continue
        raise TeamError(f"evidence {item!r} is not an attachment / comment of this team space or an http(s) CI link",
                        "evidence_required", data={"evidence": item})
    return out


def report_kr_changes(session: Session, goal: tm.TeamGoal) -> list[dict[str, Any]]:
    """上次进展汇报以来每条关键结果的净变化（没动的不列）。"""
    last = session.scalar(select(func.max(tm.TeamGoalUpdate.created_at)).where(
        tm.TeamGoalUpdate.goal_id == goal.id, tm.TeamGoalUpdate.kind == "report"))
    KC = tm.TeamGoalKeyResultChange
    rows = session.scalars(select(KC).where(KC.goal_id == goal.id, *([KC.created_at > last] if last else []))
                           .order_by(KC.created_at))
    agg: dict[str, dict[str, Any]] = {}
    for row in rows:
        entry = agg.setdefault(row.key_result_id, {"key_result_id": row.key_result_id, "prev_value": row.prev_value,
                                                   "evidence": []})
        entry["value"] = row.value
        entry["evidence"] += row.evidence_json or []
    names = dict(session.execute(select(tm.TeamGoalKeyResult.id, tm.TeamGoalKeyResult.name).where(
        tm.TeamGoalKeyResult.id.in_(list(agg)))).tuples().all()) if agg else {}
    return [{**e, "name": names.get(k, "")} for k, e in agg.items() if e["value"] != e["prev_value"]]


_KR_ITEM = {"type": "object", "properties": {
    "name": {"type": "string"}, "comparator": {"type": "string", "enum": list(COMPARATORS)},
    "target_value": {"type": "number"}, "current_value": {"type": "number"}, "unit": {"type": "string"}},
    "required": ["name", "target_value"], "additionalProperties": False}


def register_tools(ctx: TeamContext) -> None:
    p = tl._p  # noqa: SLF001
    goal_ref = p("string", "Goal id; defaults to the goal of your current run")

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...] = ()) -> Any:
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Any) -> Any:
            ctx.tools.register(name, category="goal", description=description, input_schema=schema)(
                tl._checked(schema, fn))  # noqa: SLF001
            return fn

        return deco

    def me(ident: RunIdentity) -> dict[str, Any]:
        return {"actor_type": ACTOR_EMPLOYEE, "actor_id": ident.employee_id}

    @tool("goal_list", "Goals you can work on: owned by you or a squad you lead / belong to, plus the goal of your "
          "current run.", {"status": p("string", "Statuses, comma-separated (planning, active, in_review, achieved, "
                                                 "cancelled)")})
    def goal_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        G, S, SM = tm.TeamGoal, tm.TeamSquad, tm.TeamSquadMember
        squads = select(S.id).where(S.space_id == ident.space_id, or_(
            S.leader_id == ident.employee_id,
            S.id.in_(select(SM.squad_id).where(SM.member_type == ACTOR_EMPLOYEE, SM.member_id == ident.employee_id))))
        conds = [G.space_id == ident.space_id, or_(
            (G.owner_type == ACTOR_EMPLOYEE) & (G.owner_id == ident.employee_id),
            (G.owner_type == ACTOR_SQUAD) & G.owner_id.in_(squads), G.id == (ident.goal_id or ""))]
        if statuses := [s.strip() for s in str(args.get("status") or "").split(",") if s.strip()]:
            conds.append(G.status.in_(statuses))
        return {"goals": goal_views(session, list(session.scalars(select(G).where(*conds).order_by(G.created_at))))}

    @tool("goal_get", "One goal: key results with history, the issue tree, sub-goals, the progress-report timeline "
          "and the usage spent so far.", {"goal_id": goal_ref})
    def goal_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return goal_detail(session, _tool_goal(session, ident, args.get("goal_id"), owner_only=False))

    _CHECK_ITEM = {"type": "object", "properties": {
        "kind": {"type": "string", "enum": list(CHECK_KINDS)}, "name": {"type": "string"},
        "command": {"type": "string", "description": "command checks: run with sh -c in a clean copy of the project"},
        "project_id": {"type": "string", "description": "command checks: the project to run it in"},
        "timeout_seconds": {"type": "integer"}}, "required": ["kind", "name"], "additionalProperties": False}

    @tool("goal_plan_submit", "While the goal is planning: submit your plan (Markdown) and draft the goal's contract "
          "for the proposer to confirm. Done conditions are key results and/or checks; the goal needs at least one. "
          "Fields you leave out keep their current value. Work starts once the proposer confirms.", {
              "goal_id": goal_ref, "plan": p("string", "The plan, Markdown"),
              "key_results": p("array", "Replaces all key results when given", items=_KR_ITEM),
              "checks": p("array", "Replaces all checks when given. command = the platform runs it in a clean copy "
                                   "of the project and needs exit code 0; manual = a human confirms it",
                          items=_CHECK_ITEM),
              "scope": p("string", "What is in scope (and what is not)"),
              "scope_project_ids": p("array", "Projects in scope", items={"type": "string"}),
              "constraints": p("string", "Rules to follow that the platform cannot check"),
              "protected_paths": p("array", "Files that must not change (globs relative to the repo root; a trailing "
                                            "/ covers a directory). The platform pauses the goal if they change",
                                   items={"type": "string"}),
              "stop_when": p("string", "When you must stop and ask the proposer instead of going on")},
          ("plan",))
    def goal_plan_submit(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status != "planning":
            raise TeamConflict(f"goal is {goal.status}; a plan can only be submitted while planning",
                               "team_goal_status_invalid", data={"status": goal.status})
        plan = str(args["plan"]).strip()
        if not plan:
            raise TeamError("plan is required", "INVALID_ARGS")
        prev = _snapshot(goal)
        changed: set[str] = set()
        if "key_results" in args:
            krs = [_kr_fields(item) for item in args["key_results"]]
            _drop_krs(session, goal.id)
            _add_krs(session, goal, krs)
            changed.add("key_results")
        if "checks" in args:
            checks = _parse_checks(session, goal.space_id, args["checks"])
            _drop_checks(session, goal.id)
            _add_checks(session, goal, checks)
            changed.add("checks")
        _require_done_condition(session, goal.id)
        values = _contract(session, goal.space_id, args, create=False, only=DRAFTABLE)
        changes = _assign(goal, {**values, "plan": plan, "plan_submitted_at": iso()})
        changed |= {k for k, col in CONTRACT_COLUMNS.items() if col in changes}
        if changed:
            goal.contract_version = int(goal.contract_version or 1) + 1
            _record_contract(session, goal, sorted(changed), **me(ident))
            changes |= changed | {"contract_version"}
        add_timeline(session, goal, kind="system", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
                     event="plan_submitted", content=plan, run_id=ident.run_id)
        _save(session, ctx_, goal, prev, changes, **me(ident))
        return goal_view(session, goal)

    @tool("goal_report_create", "Write a structured progress report on the goal. Key-result changes since the last "
          "report are filled in by the server; decisions are pushed to the proposer's inbox.", {
              "goal_id": goal_ref, "summary": p("string", "Short summary"),
              "achievements": p("string", "What this round achieved"), "next_steps": p("string", "What comes next"),
              "risks": p("string", "Risks; write 'none' if there are none"),
              "abandoned": p("string", "Approaches you tried and dropped, and why, so later reviews do not retry "
                                       "them; write 'none' if there are none"),
              "decisions": p("array", "Things the proposer must decide; [] if none", items={"type": "string"})},
          ("achievements", "next_steps", "risks", "decisions"))
    def goal_report_create(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        abandoned = str(args.get("abandoned") or "").strip()
        row = add_timeline(
            session, goal, kind="report", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
            run_id=ident.run_id, content=str(args.get("summary") or ""), achievements=args["achievements"],
            next_steps=args["next_steps"], risks=args["risks"],
            decisions=[str(d).strip() for d in args["decisions"] if str(d).strip()],
            kr_changes=report_kr_changes(session, goal))
        if abandoned and abandoned.lower() != "none":
            row.abandoned = abandoned
        ctx_.bus.emit(session, "goal.reported", goal=goal, update=row, run_id=ident.run_id, **me(ident))
        return update_view(session, row)

    @tool("goal_question_ask", "Stop and ask the goal's proposer. Use it when a stop condition of the goal's contract "
          "is hit, when you are unsure about direction, or before anything you cannot undo. The goal is paused: no "
          "more runs start for it until the proposer answers. End your run right after calling this.", {
              "goal_id": goal_ref, "question": p("string", "The question, with the options you see")},
          ("question",))
    def goal_question_ask(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        question = str(args["question"]).strip()
        if not question:
            raise TeamError("question is required", "INVALID_ARGS")
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        employee = session.get(tm.TeamEmployee, ident.employee_id)
        paused = pause_goal(session, ctx_, goal, "question",
                            {"question": question[:4000], "run_id": ident.run_id, "employee_id": ident.employee_id,
                             "employee_name": employee.name if employee else ""}, **me(ident))
        if not paused:
            return {"paused": bool(goal.paused_at),
                    "message": "The goal is already paused; your question was not sent. Stop now and wait."}
        return {"paused": True, "message": "Question sent to the proposer and the goal is paused. Stop working now; "
                                           "you will be woken with the answer."}

    @tool("goal_checks_run", "Ask the platform to run the goal's command checks now (each in a clean copy of its "
          "project). Results arrive in a while; read them with goal_get.", {"goal_id": goal_ref})
    def goal_checks_run(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        return {"requested": request_checks(session, ctx_, goal, "manual", **me(ident))}

    @tool("goal_key_result_update", "Set a key result's current value. Evidence is required: an attachment id "
          "(attachment_upload), a comment id, or a CI link.", {
              "key_result_id": p("string", "Key result id"), "value": p("number", "New current value"),
              "evidence": p("array", "At least one", items={"type": "object", "properties": {
                  "type": {"type": "string", "enum": ["attachment", "ci", "comment"]},
                  "id": {"type": "string"}, "url": {"type": "string"}}, "required": ["type"]}),
              "note": p("string", "What changed and why")},
          ("key_result_id", "value", "evidence"))
    def goal_key_result_update(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        kr = session.get(tm.TeamGoalKeyResult, args["key_result_id"])
        if kr is None or kr.space_id != ident.space_id:
            raise TeamNotFound("key result not found", "team_goal_key_result_not_found")
        goal = _tool_goal(session, ident, kr.goal_id, owner_only=False)
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        evidence = _evidence(session, ident.space_id, args["evidence"], required=True)
        change = set_kr_value(session, ctx_, kr, _num(args["value"], "value"), evidence=evidence,
                              note=str(args.get("note") or ""), run_id=ident.run_id, **me(ident))
        return {"key_result": kr_view(kr), "change": change_view(session, change) if change else None}

    @tool("goal_create", "Split a goal you own into a sub-goal for another digital employee or squad. It starts "
          "active, keeps the proposer, review interval and stall threshold of the parent.", {
              "parent_id": p("string", "Parent goal id (must be yours)"), "title": p("string", "Title"),
              "description": p("string", "Description"),
              "key_results": p("array", "At least one", items=_KR_ITEM),
              "owner": p("string", "Digital employee or squad (id or name)"),
              "due_date": p(["string", "null"], "YYYY-MM-DD")},
          ("parent_id", "title", "key_results", "owner"))
    def goal_create(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        parent = _tool_goal(session, ident, args["parent_id"], owner_only=True)
        if parent.status != "active":
            raise TeamConflict(f"parent goal is {parent.status}; sub-goals can only be added to an active goal",
                               "team_goal_status_invalid", data={"status": parent.status})
        if parent.stalled_at:
            raise TeamConflict("parent goal is stalled; wait until the proposer comments on it or unstalls it",
                               "goal_stalled", data={"goal_id": parent.id})
        owner_type, owner_id = tl._resolve_actor(session, ident.space_id, args["owner"])  # noqa: SLF001
        goal = create_goal(session, ctx_, space_id=ident.space_id, proposer_id=parent.proposer_id, status="active",
                           body={**{k: args[k] for k in ("title", "description", "key_results", "due_date")
                                    if k in args},
                                 "owner_type": owner_type, "owner_id": owner_id, "parent_id": parent.id,
                                 "review_interval_seconds": parent.review_interval_seconds,
                                 "stall_threshold": int(parent.stall_threshold), "require_plan_confirm": False},
                           **me(ident))
        return goal_view(session, goal)

    @tool("goal_submit", "Submit an active goal you own for the proposer's review when every done condition is met. "
          "If the goal has command checks, the platform runs them first: the goal goes to review only if they all "
          "pass, otherwise you are woken with the failures. Only a human can mark it achieved.",
          {"goal_id": goal_ref, "content": p("string", "Why it is done")})
    def goal_submit(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status != "active":
            raise TeamConflict(f"goal is {goal.status}; this needs it to be active", "team_goal_status_invalid",
                               data={"status": goal.status})
        content = str(args.get("content") or "")
        if any(c.kind == "command" for c in checks_of(session, [goal.id])[goal.id]):
            add_timeline(session, goal, kind="system", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
                         event="submitted", content=content, run_id=ident.run_id)
            request_checks(session, ctx_, goal, "submit", **me(ident))
            return {**goal_view(session, goal), "message": "The platform is running the goal's checks now. The goal "
                    "goes to the proposer's review only if they all pass; otherwise you will be woken."}
        transition(session, ctx_, goal, "in_review", allowed=("active",), event="submitted", content=content,
                   run_id=ident.run_id, submitted_at=iso(), **me(ident))
        return goal_view(session, goal)


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _csv(value: str | None) -> list[str]:
    return [v.strip() for v in (value or "").split(",") if v.strip()]


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["goals"] = sys.modules[__name__]
    register_tools(ctx)
    current_user = user_dependency(ctx)

    def managed(session: Session, goal_id: str, user: dict) -> tm.TeamGoal:
        goal, role = load_goal_for_user(session, goal_id, user["id"])
        _require_manager(goal, user["id"], role)
        return goal

    def managed_kr(session: Session, kr_id: str, user: dict) -> tuple[tm.TeamGoalKeyResult, tm.TeamGoal]:
        kr = session.get(tm.TeamGoalKeyResult, kr_id)
        if kr is None:
            raise TeamNotFound("key result not found", "team_goal_key_result_not_found")
        return kr, managed(session, kr.goal_id, user)

    @router.get("/v1/spaces/{space_id}/goals")
    def list_goals(space_id: str, request: Request, user: dict = Depends(current_user)):
        G, q = tm.TeamGoal, request.query_params
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            conds: list[Any] = [G.space_id == space_id]
            if v := _csv(q.get("status")):
                conds.append(G.status.in_(v))
            if (parent := q.get("parent_id")) == "none":
                conds.append(G.parent_id.is_(None))
            elif parent:
                conds.append(G.parent_id == parent)
            if q.get("owner_type"):
                conds.append(G.owner_type == q["owner_type"])
            if q.get("owner_id"):
                conds.append(G.owner_id == q["owner_id"])
            if q.get("project_id"):
                conds.append(G.id.in_(select(tm.TeamIssue.goal_id).where(
                    tm.TeamIssue.space_id == space_id, tm.TeamIssue.project_id == q["project_id"])))
            rows = list(session.scalars(select(G).where(*conds).order_by(G.created_at.desc(), G.id)))
            return ok(goal_views(session, rows))

    @router.post("/v1/spaces/{space_id}/goals")
    def create_goal_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            goal = create_goal(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                               proposer_id=user["id"], body=body)
            return ok(goal_detail(session, goal))

    @router.get("/v1/goals/{goal_id}")
    def get_goal_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(goal_detail(session, goal))

    @router.patch("/v1/goals/{goal_id}")
    def update_goal_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            update_goal(session, ctx, goal, body, actor_id=user["id"])
            return ok(goal_view(session, goal))

    @router.delete("/v1/goals/{goal_id}")
    def delete_goal_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            delete_goal(session, ctx, managed(session, goal_id, user), actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    # ---- 关键结果 ----

    @router.post("/v1/goals/{goal_id}/key-results")
    def add_kr_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            _add_krs(session, goal, [_kr_fields(body)])
            _krs_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(goal_view(session, goal))

    @router.patch("/v1/key-results/{kr_id}")
    def update_kr_route(kr_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            kr, goal = managed_kr(session, kr_id, user)
            fields = _kr_fields(body, partial=True)
            value = fields.pop("current_value", None)
            if fields:
                if any(getattr(kr, k) != v for k, v in fields.items()):
                    for k, v in fields.items():
                        setattr(kr, k, v)
                    kr.updated_at = iso()
                    _krs_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            if value is not None:
                set_kr_value(session, ctx, kr, value, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                             evidence=_evidence(session, goal.space_id, body.get("evidence"), required=False),
                             note=str(body.get("note") or ""))
            return ok(kr_view(kr))

    @router.delete("/v1/key-results/{kr_id}")
    def delete_kr_route(kr_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            kr, goal = managed_kr(session, kr_id, user)
            if goal.status != "planning" and done_condition_count(session, goal.id) <= 1:
                raise _bad("a goal needs at least one done condition: a key result or a check",
                           "team_goal_done_condition_required")
            _drop_krs(session, goal.id, [kr.id])
            _krs_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(goal_view(session, goal))

    # ---- 状态 ----

    @router.post("/v1/goals/{goal_id}/confirm-plan")
    def confirm_plan_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            if user["id"] != goal.proposer_id:
                raise TeamForbidden("only the proposer can confirm the plan", "team_goal_forbidden")
            _require_done_condition(session, goal.id)
            transition(session, ctx, goal, "active", allowed=("planning",), event="plan_confirmed",
                       actor_type=ACTOR_MEMBER, actor_id=user["id"], plan_confirmed_at=iso(),
                       plan_confirmed_by=user["id"])
            _wake(session, ctx, goal, "plan_confirmed", actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/achieve")
    def achieve_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            transition(session, ctx, goal, "achieved", allowed=("in_review", "active"), event="achieved",
                       actor_type=ACTOR_MEMBER, actor_id=user["id"], achieved_at=iso(), achieved_by=user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/reopen")
    def reopen_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            transition(session, ctx, goal, "active", allowed=("in_review",), event="reopened",
                       actor_type=ACTOR_MEMBER, actor_id=user["id"])
            note = str(body.get("content") or "").strip()
            if note:
                row = add_timeline(session, goal, kind="comment", author_type=ACTOR_MEMBER, author_id=user["id"],
                                   content=note)
                ctx.bus.emit(session, "goal.commented", goal=goal, update=row, actor_type=ACTOR_MEMBER,
                             actor_id=user["id"])
            _wake(session, ctx, goal, "reopened", actor_type=ACTOR_MEMBER, actor_id=user["id"], note=note)
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/cancel")
    def cancel_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            transition(session, ctx, goal, "cancelled", allowed=("planning", "active", "in_review"),
                       event="cancelled", actor_type=ACTOR_MEMBER, actor_id=user["id"], cancelled_at=iso(),
                       cancelled_by=user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/unstall")
    def unstall_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            if not goal.stalled_at:
                raise TeamConflict("goal is not stalled", "team_goal_not_stalled")
            clear_stall(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            if goal.status not in CLOSED:
                _wake(session, ctx, goal, "unstalled", actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/resume")
    def resume_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            resume_goal(session, ctx, goal, actor_id=user["id"], content=str(body.get("content") or "").strip())
            return ok(goal_view(session, goal))

    # ---- 委托单：检查、版本 ----

    def managed_check(session: Session, check_id: str, user: dict) -> tuple[tm.TeamGoalCheck, tm.TeamGoal]:
        check = session.get(tm.TeamGoalCheck, check_id)
        if check is None:
            raise TeamNotFound("check not found", "team_goal_check_not_found")
        return check, managed(session, check.goal_id, user)

    @router.post("/v1/goals/{goal_id}/checks")
    def add_check_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            _add_checks(session, goal, [_check_fields(session, goal.space_id, body)])
            _krs_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"], field="checks")
            return ok(goal_detail(session, goal))

    @router.patch("/v1/goal-checks/{check_id}")
    def update_check_route(check_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            check, goal = managed_check(session, check_id, user)
            confirmed = body.pop("confirmed", None)
            fields = _check_fields(session, goal.space_id, body, kind=check.kind) if body else {}
            if any(getattr(check, k) != v for k, v in fields.items()):
                for k, v in fields.items():
                    setattr(check, k, v)
                check.state, check.exit_code, check.output, check.ref, check.checked_at = "pending", None, "", "", None
                check.updated_at = iso()
                _krs_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"], field="checks")
            if confirmed is not None:
                if check.kind != "manual" or not isinstance(confirmed, bool):
                    raise _bad("only manual checks can be confirmed, with confirmed: true|false",
                               "team_goal_check_invalid")
                check.state = "passed" if confirmed else "pending"
                check.confirmed_by, check.confirmed_at = (user["id"], iso()) if confirmed else (None, None)
                check.updated_at = iso()
                publish(session, "goal_check:updated", {"goal_id": goal.id, "check": check_view(session, check)},
                        space_id=goal.space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
                _save(session, ctx, goal, _snapshot(goal), {"checks"}, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(check_view(session, check))

    @router.delete("/v1/goal-checks/{check_id}")
    def delete_check_route(check_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            check, goal = managed_check(session, check_id, user)
            if goal.status != "planning" and done_condition_count(session, goal.id) <= 1:
                raise _bad("a goal needs at least one done condition: a key result or a check",
                           "team_goal_done_condition_required")
            session.delete(check)
            session.flush()
            _krs_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"], field="checks")
            return ok(goal_detail(session, goal))

    @router.post("/v1/goals/{goal_id}/run-checks")
    def run_checks_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            if not request_checks(session, ctx, goal, "manual", actor_type=ACTOR_MEMBER, actor_id=user["id"]):
                raise _bad("this goal has no command checks", "team_goal_no_command_checks")
            return ok(goal_view(session, goal))

    @router.get("/v1/goals/{goal_id}/contract-versions")
    def contract_versions_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(contract_versions(session, goal))

    @router.post("/v1/goals/{goal_id}/comments")
    def comment_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(update_view(session, add_comment(session, ctx, goal, body.get("content"), user_id=user["id"])))
