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
- ``POST   /team/v1/goals/{id}/comments`` ``{content}`` 任何成员：时间线留言，解除停滞并唤醒负责人

唤醒负责人一律交给 ``ctx.services["goal_reviews"].wake``（复盘、停滞结算、截止提醒都在 goal_reviews.py）。
"""

from __future__ import annotations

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
MIN_REVIEW_INTERVAL = 600
PATCHABLE = ("title", "description", "due_date", "review_interval_seconds", "stall_threshold", "owner_type",
             "owner_id", "require_plan_confirm")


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


def goal_views(session: Session, goals: list[tm.TeamGoal]) -> list[dict[str, Any]]:
    if not goals:
        return []
    ids = [g.id for g in goals]
    krs: dict[str, list[tm.TeamGoalKeyResult]] = defaultdict(list)
    for kr in session.scalars(select(tm.TeamGoalKeyResult).where(tm.TeamGoalKeyResult.goal_id.in_(ids))
                              .order_by(tm.TeamGoalKeyResult.position, tm.TeamGoalKeyResult.created_at)):
        krs[kr.goal_id].append(kr)
    counts = dict(session.execute(select(tm.TeamIssue.goal_id, func.count()).where(tm.TeamIssue.goal_id.in_(ids))
                                  .group_by(tm.TeamIssue.goal_id)).tuples().all())
    out = []
    for g in goals:
        items = [kr_view(k) for k in krs[g.id]]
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
            "progress": {"met": sum(1 for k in items if k["met"]), "total": len(items)},
            "issue_count": int(counts.get(g.id, 0)), "created_at": g.created_at, "updated_at": g.updated_at,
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
            "next_steps": row.next_steps, "risks": row.risks, "decisions": row.decisions_json or [],
            "kr_changes": row.kr_changes_json or [], "created_at": row.created_at}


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
    from awb_cp.team.usage import totals, unpriced_models

    ids = goal_tree_ids(session, goal)
    issue_ids = select(tm.TeamIssue.id).where(tm.TeamIssue.goal_id.in_(ids))
    runs = list(session.scalars(select(tm.TeamRun).where(or_(
        tm.TeamRun.goal_id.in_(ids), and_(tm.TeamRun.goal_id.is_(None), tm.TeamRun.issue_id.in_(issue_ids))))))
    return {**totals(runs), "unpriced_models": unpriced_models(runs)}


def goal_detail(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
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
        if value is not None and (isinstance(value, bool) or not isinstance(value, int) or value < MIN_REVIEW_INTERVAL):
            raise _bad(f"review_interval_seconds must be null or an integer >= {MIN_REVIEW_INTERVAL}")
        out["review_interval_seconds"] = value
    elif create:
        out["review_interval_seconds"] = DEFAULT_REVIEW_INTERVAL
    if "stall_threshold" in body:
        value = body["stall_threshold"]
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise _bad("stall_threshold must be an integer >= 1")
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
    publish(session, "goal:updated", {"goal": goal_view(session, goal), "changes": sorted(changes)},
            space_id=goal.space_id, actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "goal.updated", goal=goal, prev=prev, changes=changes, actor_type=actor_type,
                 actor_id=actor_id)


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
    """新建目标（人、负责人拆子目标、模板安装共用）。``status`` 不给时按 ``require_plan_confirm`` 定 planning / active。"""
    fields = _settings(body, create=True)
    owner_type, owner_id = body.get("owner_type"), body.get("owner_id")
    _check_owner(session, space_id, owner_type, owner_id, proposer_id)
    parent_id = body.get("parent_id") or None
    if parent_id:
        get_goal(session, str(parent_id), space_id)
    krs = _parse_krs(body.get("key_results"))
    now = iso()
    goal = tm.TeamGoal(
        id=new_id("tgoal"), space_id=space_id, parent_id=parent_id, owner_type=owner_type, owner_id=owner_id,
        proposer_id=proposer_id, created_by_type=actor_type, created_by_id=actor_id,
        status=status or ("planning" if fields["require_plan_confirm"] else "active"), plan="", unchanged_reviews=0,
        revision=1, created_at=now, updated_at=now, **fields)
    session.add(goal)
    session.flush()
    _add_krs(session, goal, krs)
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
    if "owner_type" in body or "owner_id" in body:
        owner = (body.get("owner_type", goal.owner_type), body.get("owner_id", goal.owner_id))
        if owner != (goal.owner_type, goal.owner_id):
            _check_owner(session, goal.space_id, owner[0], owner[1], goal.proposer_id)
        values["owner_type"], values["owner_id"] = owner
    prev = _snapshot(goal)
    _save(session, ctx, goal, prev, _assign(goal, values), actor_type=ACTOR_MEMBER, actor_id=actor_id)


def transition(session: Session, ctx: TeamContext, goal: tm.TeamGoal, status: str, *, allowed: tuple[str, ...],
               event: str, actor_type: str, actor_id: str, content: str = "", run_id: str | None = None,
               **extra: Any) -> None:
    """改状态：校验起点、记一条 system 时间线、发 goal:updated / goal.updated。"""
    if goal.status not in allowed:
        raise TeamConflict(f"goal is {goal.status}; this needs it to be {' or '.join(allowed)}",
                           "team_goal_status_invalid", data={"status": goal.status})
    prev = _snapshot(goal)
    changes = _assign(goal, {"status": status, **extra})
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id, event=event,
                 content=content, run_id=run_id)
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)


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


def _krs_changed(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str) -> None:
    """关键结果定义变了（增删改名、目标值）：当作目标字段 ``key_results`` 变了。"""
    _save(session, ctx, goal, _snapshot(goal), {"key_results"}, actor_type=actor_type, actor_id=actor_id)


def _drop_krs(session: Session, goal_id: str, kr_ids: list[str] | None = None) -> None:
    KR, KC = tm.TeamGoalKeyResult, tm.TeamGoalKeyResultChange
    session.execute(delete(KC).where(KC.goal_id == goal_id, *([KC.key_result_id.in_(kr_ids)] if kr_ids else [])))
    session.execute(delete(KR).where(KR.goal_id == goal_id, *([KR.id.in_(kr_ids)] if kr_ids else [])))


def delete_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str) -> None:
    """删目标：子目标变顶层、任务摘掉目标，连同关键结果、变更、时间线一起删。"""
    from awb_cp.team.issues import issue_view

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
    session.execute(delete(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.goal_id == goal.id))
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

    @tool("goal_plan_submit", "While the goal is planning: submit your plan (Markdown) for the proposer to confirm; "
          "optionally replace the whole set of key results. Work starts once the proposer confirms.", {
              "goal_id": goal_ref, "plan": p("string", "The plan, Markdown"),
              "key_results": p("array", "Replaces all key results when given (at least one)", items=_KR_ITEM)},
          ("plan",))
    def goal_plan_submit(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status != "planning":
            raise TeamConflict(f"goal is {goal.status}; a plan can only be submitted while planning",
                               "team_goal_status_invalid", data={"status": goal.status})
        plan = str(args["plan"]).strip()
        if not plan:
            raise TeamError("plan is required", "INVALID_ARGS")
        if "key_results" in args:
            krs = _parse_krs(args["key_results"])
            _drop_krs(session, goal.id)
            _add_krs(session, goal, krs)
        prev = _snapshot(goal)
        changes = _assign(goal, {"plan": plan, "plan_submitted_at": iso()})
        if "key_results" in args:
            changes.add("key_results")
        add_timeline(session, goal, kind="system", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
                     event="plan_submitted", content=plan, run_id=ident.run_id)
        _save(session, ctx_, goal, prev, changes, **me(ident))
        return goal_view(session, goal)

    @tool("goal_report_create", "Write a structured progress report on the goal. Key-result changes since the last "
          "report are filled in by the server; decisions are pushed to the proposer's inbox.", {
              "goal_id": goal_ref, "summary": p("string", "Short summary"),
              "achievements": p("string", "What this round achieved"), "next_steps": p("string", "What comes next"),
              "risks": p("string", "Risks; write 'none' if there are none"),
              "decisions": p("array", "Things the proposer must decide; [] if none", items={"type": "string"})},
          ("achievements", "next_steps", "risks", "decisions"))
    def goal_report_create(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        row = add_timeline(
            session, goal, kind="report", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
            run_id=ident.run_id, content=str(args.get("summary") or ""), achievements=args["achievements"],
            next_steps=args["next_steps"], risks=args["risks"],
            decisions=[str(d).strip() for d in args["decisions"] if str(d).strip()],
            kr_changes=report_kr_changes(session, goal))
        ctx_.bus.emit(session, "goal.reported", goal=goal, update=row, run_id=ident.run_id, **me(ident))
        return update_view(session, row)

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

    @tool("goal_submit", "Submit an active goal you own for the proposer's review when every key result is met. "
          "Only a human can mark it achieved.", {"goal_id": goal_ref, "content": p("string", "Why it is done")})
    def goal_submit(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        transition(session, ctx_, goal, "in_review", allowed=("active",), event="submitted",
                   content=str(args.get("content") or ""), run_id=ident.run_id, submitted_at=iso(), **me(ident))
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
            left = session.scalar(select(func.count()).select_from(tm.TeamGoalKeyResult)
                                  .where(tm.TeamGoalKeyResult.goal_id == goal.id))
            if int(left or 0) <= 1:
                raise _bad("a goal needs at least one key result", "team_goal_key_result_required")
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

    @router.post("/v1/goals/{goal_id}/comments")
    def comment_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(update_view(session, add_comment(session, ctx, goal, body.get("content"), user_id=user["id"])))
