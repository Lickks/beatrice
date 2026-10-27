"""第 20 项：收件箱与订阅。行为照 Multica（notification_listeners.go / subscriber_listeners.go / handler/inbox.go）。

收件箱只给团队空间里的真人：自己的动作不通知自己，数字员工不收，非成员不收，按偏好组静音。
同一任务的多条通知由客户端合并成一行；归档是任务级的（同组一起归档 / 恢复）。

- ``GET  /team/v1/spaces/{id}/inbox``                    未归档通知（新在前）
- ``GET  /team/v1/spaces/{id}/inbox/archived``           已归档（该任务还有未归档通知的整组不出现）
- ``GET  /team/v1/inbox/unread-summary``                 ``{space_id: 未读任务组数}``（切换器、侧栏）
- ``GET  /team/v1/spaces/{id}/inbox/unread-count``       ``{count}``
- ``POST /team/v1/inbox/{id}/read|unread|archive|unarchive`` → 通知视图
- ``POST /team/v1/spaces/{id}/inbox/mark-all-read|archive-all|archive-all-read|archive-completed`` → ``{count}``
- ``GET  /team/v1/issues/{id}/subscribers``；``POST .../subscribe|unsubscribe|unsubscribe/subtree`` ``{user_id?}``
- ``GET|PUT /team/v1/spaces/{id}/notification-preferences`` ``{preferences: {组 | system_notifications: all|muted}}``

用数字员工创建（``quick_create`` 运行）结束时给发起人写 ``quick_create_done`` / ``quick_create_failed``。

服务对象 ``ctx.services["inbox"]``：:func:`notify`、:func:`subscribe`（自动订阅，不复活退订墓碑）。
数字员工工具：``issue_subscriber_list|add|remove``。
"""

from __future__ import annotations

import sys
from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    RunIdentity,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    display_name,
    iso,
    member_role,
    new_id,
    ok,
    publish,
    require_member,
    space_member_ids,
    user_dependency,
    user_space_ids,
)
from awb_cp.team.mentions import Mention, parse_mentions
from awb_cp.team.runs import will_retry
from awb_cp.team.statuses import CATEGORY_CLOSED, CATEGORY_DONE, CATEGORY_STARTED, status_category

#: 可配置的 6 个偏好组；不在表里的类型（表情、快速创建结果、自动化暂停、子任务全部结束……）始终投递
NOTIF_GROUP = {
    "issue_assigned": "assignments", "unassigned": "assignments", "assignee_changed": "assignments",
    "status_changed": "status_changes",
    "new_comment": "comments",
    "mentioned": "mentions",
    "priority_changed": "updates", "start_date_changed": "updates", "due_date_changed": "updates",
    "task_completed": "agent_activity", "task_failed": "agent_activity", "agent_blocked": "agent_activity",
    "agent_completed": "agent_activity",
}
PREF_GROUPS = ("assignments", "status_changes", "comments", "mentions", "updates", "agent_activity")
#: 偏好里还能存的键：``system_notifications`` 只管桌面系统横幅（客户端读），不影响收件箱
PREF_KEYS = (*PREF_GROUPS, "system_notifications")
#: 只有状态变化会冒泡到父任务的订阅者
PARENT_BUBBLE = {"status_changed"}
#: 「代理人」订阅（数字员工替某人建的任务）只收这几类 + 进入交接状态的状态变化
DELEGATED_ALWAYS = {"mentioned", "task_failed", "agent_blocked"}
LIST_BODY_PREVIEW = 200
ARCHIVED_LIMIT = 500


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def _actor_name(session: Session, actor_type: str | None, actor_id: str | None) -> str:
    if not actor_id:
        return ""
    if actor_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, actor_id)
        return emp.name if emp else ""
    if actor_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, actor_id)
        return squad.name if squad else ""
    return display_name(session, actor_id)


def item_views(session: Session, rows: list[tm.TeamInboxItem], *, preview: bool = False) -> list[dict[str, Any]]:
    """通知视图，带任务编号 / 标题 / 状态 / 优先级（列表按任务分组、筛选用）、目标通知的目标标题 / 状态和演员名字。"""
    issue_ids = {r.issue_id for r in rows if r.issue_id}
    issues = {i.id: i for i in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.id.in_(issue_ids)))} \
        if issue_ids else {}
    goal_ids = {str(r.details_json.get("goal_id")) for r in rows if (r.details_json or {}).get("goal_id")}
    goals = {g.id: g for g in session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.id.in_(goal_ids)))} \
        if goal_ids else {}
    prefixes: dict[str, str] = {}
    names: dict[tuple[str | None, str | None], str] = {}
    out = []
    for r in rows:
        issue = issues.get(r.issue_id or "")
        goal = goals.get(str((r.details_json or {}).get("goal_id") or ""))
        if issue is not None and issue.space_id not in prefixes:
            space = session.get(tm.TeamSpace, issue.space_id)
            prefixes[issue.space_id] = space.issue_prefix if space else ""
        key = (r.actor_type, r.actor_id)
        if key not in names:
            names[key] = _actor_name(session, r.actor_type, r.actor_id)
        body = r.body or ""
        if preview and r.type == "new_comment" and len(body) > LIST_BODY_PREVIEW:
            body = body[:LIST_BODY_PREVIEW - 1] + "…"
        out.append({
            "id": r.id, "space_id": r.space_id, "recipient_id": r.recipient_id, "type": r.type,
            "severity": r.severity, "issue_id": r.issue_id, "title": r.title, "body": body,
            "read": bool(r.read), "archived": bool(r.archived), "created_at": r.created_at,
            "actor_type": r.actor_type, "actor_id": r.actor_id, "actor_name": names[key],
            "details": r.details_json or {},
            "issue_identifier": f"{prefixes[issue.space_id]}-{issue.number}" if issue else None,
            "issue_title": issue.title if issue else None,
            "issue_status": issue.status if issue else None,
            "issue_status_category": status_category(session, issue.space_id, issue.status) if issue else None,
            "issue_priority": issue.priority if issue else None,
            "goal_id": goal.id if goal else None,
            "goal_title": goal.title if goal else None,
            "goal_status": goal.status if goal else None,
        })
    return out


def item_view(session: Session, row: tm.TeamInboxItem) -> dict[str, Any]:
    return item_views(session, [row])[0]


def _user_type(session: Session, user_id: str) -> str:
    return ACTOR_EMPLOYEE if session.get(tm.TeamEmployee, user_id) is not None else ACTOR_MEMBER


def subscriber_view(session: Session, row: tm.TeamSubscriber) -> dict[str, Any]:
    user_type = _user_type(session, row.user_id)
    return {"issue_id": row.issue_id, "user_id": row.user_id, "user_type": user_type,
            "name": _actor_name(session, user_type, row.user_id), "reason": row.reason, "created_at": row.created_at}


# ---------------------------------------------------------------------------
# 通知
# ---------------------------------------------------------------------------


def _prefs(session: Session, space_id: str, user_id: str) -> dict[str, str]:
    row = session.get(tm.TeamNotificationPreference, (space_id, user_id))
    return dict(row.prefs_json or {}) if row else {}


def _muted(session: Session, space_id: str, user_id: str, notif_type: str) -> bool:
    group = NOTIF_GROUP.get(notif_type)
    return group is not None and _prefs(session, space_id, user_id).get(group) == "muted"


def _eligible(session: Session, space_id: str, user_id: str) -> bool:
    """真人且仍是团队空间成员（数字员工不进收件箱）。"""
    if not user_id or member_role(session, space_id, user_id) is None:
        return False
    user = session.get(cm.User, user_id)
    return user is not None and user.kind != "ai"


def notify(
    session: Session, *, space_id: str, recipient_id: str, type: str, issue_id: str | None = None, title: str,
    body: str = "", severity: str = "info", actor_type: str | None = None, actor_id: str | None = None,
    details: dict[str, Any] | None = None,
) -> tm.TeamInboxItem | None:
    """给一个人写一条通知并推 ``inbox:new``（个人事件）。自己 / 数字员工 / 非成员 / 已静音时返回 None。"""
    if actor_id and recipient_id == actor_id:
        return None
    if not _eligible(session, space_id, recipient_id) or _muted(session, space_id, recipient_id, type):
        return None
    row = tm.TeamInboxItem(
        id=new_id("tinb"), space_id=space_id, recipient_id=recipient_id, type=type, severity=severity,
        issue_id=issue_id, title=(title or "")[:512], body=body or "", actor_type=actor_type,
        actor_id=actor_id or None, details_json=dict(details or {}), read=False, archived=False, created_at=iso(),
    )
    session.add(row)
    session.flush()
    publish(session, "inbox:new", {"item": item_view(session, row)}, space_id=space_id, user_id=recipient_id,
            actor_type=actor_type or ACTOR_SYSTEM, actor_id=actor_id or "")
    return row


def _active_subscribers(session: Session, issue_id: str) -> list[tm.TeamSubscriber]:
    return list(session.scalars(select(tm.TeamSubscriber).where(
        tm.TeamSubscriber.issue_id == issue_id, tm.TeamSubscriber.unsubscribed_at.is_(None))
        .order_by(tm.TeamSubscriber.created_at)))


def status_is_handoff(session: Session, space_id: str, status: str) -> bool:
    """进入这个状态即把任务交回给人：done / closed 分类，或 started 分类里除 in_progress 以外的状态。"""
    category = status_category(session, space_id, status)
    if category in (CATEGORY_DONE, CATEGORY_CLOSED):
        return True
    return category == CATEGORY_STARTED and status != "in_progress"


def _deliver_to(reason: str, notif_type: str, handoff: bool) -> bool:
    if reason != "delegated" or notif_type in DELEGATED_ALWAYS:
        return True
    return notif_type == "status_changed" and handoff


def _notify_issue_subscribers(
    session: Session, subscriber_issue_id: str, issue: tm.TeamIssue, notif_type: str, *, severity: str, body: str,
    details: dict[str, Any], actor_type: str | None, actor_id: str | None, exclude: set[str],
) -> tuple[set[str], set[str]]:
    notified: set[str] = set()
    suppressed: set[str] = set()
    handoff = status_is_handoff(session, issue.space_id, issue.status)
    for sub in _active_subscribers(session, subscriber_issue_id):
        uid = sub.user_id
        if uid == actor_id or uid in exclude:
            continue
        if not _deliver_to(sub.reason, notif_type, handoff):
            suppressed.add(uid)
            continue
        if notify(session, space_id=issue.space_id, recipient_id=uid, type=notif_type, issue_id=issue.id,
                  title=issue.title, body=body, severity=severity, actor_type=actor_type, actor_id=actor_id,
                  details=details):
            notified.add(uid)
    return notified, suppressed


def notify_subscribers(
    session: Session, issue: tm.TeamIssue, notif_type: str, *, severity: str = "info", body: str = "",
    details: dict[str, Any] | None = None, actor_type: str | None = None, actor_id: str | None = None,
    exclude: set[str] | None = None,
) -> None:
    """通知任务的订阅者；状态变化另通知父任务的订阅者（去重，通知仍指向子任务）。"""
    exclude = set(exclude or ())
    notified, suppressed = _notify_issue_subscribers(
        session, issue.id, issue, notif_type, severity=severity, body=body, details=details or {},
        actor_type=actor_type, actor_id=actor_id, exclude=exclude)
    if notif_type in PARENT_BUBBLE and issue.parent_id:
        _notify_issue_subscribers(
            session, issue.parent_id, issue, notif_type, severity=severity, body=body, details=details or {},
            actor_type=actor_type, actor_id=actor_id, exclude=exclude | notified | suppressed)


def _notify_mentions(session: Session, issue: tm.TeamIssue, mentions: list[Mention], *, actor_type: str,
                     actor_id: str, skip: set[str], details: dict[str, Any]) -> None:
    """@成员、@小队（展开成其中的真人）、@all（全体成员）各收一条 mentioned。"""
    recipients: set[str] = set()
    for m in mentions:
        if m.type == "member":
            recipients.add(m.id)
        elif m.type == "squad":
            recipients.update(session.scalars(select(tm.TeamSquadMember.member_id).where(
                tm.TeamSquadMember.squad_id == m.id, tm.TeamSquadMember.member_type == ACTOR_MEMBER)))
        elif m.type == "all":
            recipients.update(space_member_ids(session, issue.space_id))
    for uid in sorted(recipients - skip - {actor_id}):
        notify(session, space_id=issue.space_id, recipient_id=uid, type="mentioned", issue_id=issue.id,
               title=issue.title, actor_type=actor_type, actor_id=actor_id, details=details)


def _publish_batch(session: Session, space_id: str, counts: dict[str, int], **payload: Any) -> None:
    for recipient_id, count in counts.items():
        publish(session, "inbox:batch", {**payload, "count": count}, space_id=space_id, user_id=recipient_id)


def _archive_task_failed(session: Session, issue: tm.TeamIssue) -> None:
    counts: dict[str, int] = {}
    for row in session.scalars(select(tm.TeamInboxItem).where(
            tm.TeamInboxItem.issue_id == issue.id, tm.TeamInboxItem.type == "task_failed",
            tm.TeamInboxItem.archived.is_(False))):
        row.archived = True
        counts[row.recipient_id] = counts.get(row.recipient_id, 0) + 1
    _publish_batch(session, issue.space_id, counts, action="archive", issue_id=issue.id,
                   reason="issue_status_terminal")


# ---------------------------------------------------------------------------
# 订阅
# ---------------------------------------------------------------------------


def _publish_subscriber(session: Session, event: str, issue: tm.TeamIssue, user_id: str, *, reason: str | None = None,
                        actor_type: str = ACTOR_SYSTEM, actor_id: str = "") -> None:
    payload: dict[str, Any] = {"issue_id": issue.id, "user_id": user_id, "user_type": _user_type(session, user_id)}
    if reason is not None:
        payload["reason"] = reason
    publish(session, event, payload, space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)


def subscribe(session: Session, issue_id: str, user_id: str, reason: str) -> bool:
    """自动订阅：已退订（墓碑）的不复活；已有的「代理人」订阅在直接参与时升级成直接原因。返回是否有变化。"""
    issue = session.get(tm.TeamIssue, issue_id)
    if issue is None or not user_id:
        return False
    row = session.get(tm.TeamSubscriber, (issue_id, user_id))
    if row is not None:
        if row.unsubscribed_at is None and row.reason == "delegated" and reason != "delegated":
            row.reason = reason
            _publish_subscriber(session, "subscriber:added", issue, user_id, reason=reason)
            return True
        return False
    session.add(tm.TeamSubscriber(issue_id=issue_id, user_id=user_id, reason=reason, created_at=iso()))
    session.flush()
    _publish_subscriber(session, "subscriber:added", issue, user_id, reason=reason)
    return True


def _opted_out_of_tree(session: Session, issue: tm.TeamIssue, user_id: str) -> bool:
    """本任务上有墓碑，或祖先上有 subtree 墓碑。"""
    node: tm.TeamIssue | None = issue
    depth, seen = 0, set()
    while node is not None and node.id not in seen and depth < 64:
        seen.add(node.id)
        row = session.get(tm.TeamSubscriber, (node.id, user_id))
        if row is not None and row.unsubscribed_at and (depth == 0 or row.opt_out_scope == "subtree"):
            return True
        node = session.get(tm.TeamIssue, node.parent_id) if node.parent_id else None
        depth += 1
    return False


def _subscribe_delegated(session: Session, issue: tm.TeamIssue, run_id: str | None) -> None:
    """数字员工替某人建的任务：让那个人（运行的发起人）也看得到。快速创建算创建者，其余是「代理人」。"""
    run = session.get(tm.TeamRun, run_id) if run_id else None
    human = run.originator_user_id if run else None
    # ponytail: 只排除自动化发起的运行，不沿 parent_run_id 追根；要更细就照 Multica GetDelegatedSubscriptionFacts 追链
    if run is None or not human or run.kind == "autopilot" or run.trigger_source == "autopilot":
        return
    if member_role(session, issue.space_id, human) is None or _opted_out_of_tree(session, issue, human):
        return
    subscribe(session, issue.id, human, "creator" if run.kind == "quick_create" else "delegated")


def _subscribable(session: Session, space_id: str, user_id: str) -> bool:
    if member_role(session, space_id, user_id) is not None:
        return True
    emp = session.get(tm.TeamEmployee, user_id)
    return emp is not None and emp.space_id == space_id and not emp.archived_at


def subscribe_explicitly(session: Session, issue: tm.TeamIssue, user_id: str, *, actor_type: str,
                         actor_id: str) -> None:
    """订阅按钮：清掉退订墓碑。"""
    if not _subscribable(session, issue.space_id, user_id):
        raise TeamForbidden("target user is not a member of this team space", "team_subscriber_not_member")
    row = session.get(tm.TeamSubscriber, (issue.id, user_id))
    if row is None:
        session.add(tm.TeamSubscriber(issue_id=issue.id, user_id=user_id, reason="manual", created_at=iso()))
    else:
        row.reason, row.unsubscribed_at, row.opt_out_scope = "manual", None, None
    session.flush()
    _publish_subscriber(session, "subscriber:added", issue, user_id, reason="manual", actor_type=actor_type,
                        actor_id=actor_id)


def unsubscribe(session: Session, issue: tm.TeamIssue, user_id: str, *, subtree: bool, actor_type: str,
                actor_id: str) -> list[str]:
    """退订留墓碑。``subtree`` 时整棵子树退订，并在根上留 subtree 墓碑，挡住以后新建的子任务。"""
    if not _subscribable(session, issue.space_id, user_id):
        raise TeamForbidden("target user is not a member of this team space", "team_subscriber_not_member")
    now = iso()
    removed: list[str] = []
    if subtree:
        frontier, seen = [issue.id], {issue.id}
        while frontier:
            children = list(session.scalars(select(tm.TeamIssue.id).where(tm.TeamIssue.parent_id.in_(frontier))))
            frontier = [c for c in children if c not in seen]
            seen.update(frontier)
            for child_id in frontier:
                row = session.get(tm.TeamSubscriber, (child_id, user_id))
                if row is not None and row.unsubscribed_at is None:
                    row.unsubscribed_at, row.opt_out_scope = now, "subtree"
                    removed.append(child_id)
        root = session.get(tm.TeamSubscriber, (issue.id, user_id))
        if root is None:
            session.add(tm.TeamSubscriber(issue_id=issue.id, user_id=user_id, reason="manual", unsubscribed_at=now,
                                          opt_out_scope="subtree", created_at=now))
        else:
            root.unsubscribed_at, root.opt_out_scope = now, "subtree"
        removed.append(issue.id)
    else:
        row = session.get(tm.TeamSubscriber, (issue.id, user_id))
        if row is not None and row.unsubscribed_at is None:
            row.unsubscribed_at, row.opt_out_scope = now, "issue"
        removed.append(issue.id)
    session.flush()
    for issue_id in removed:
        target = issue if issue_id == issue.id else session.get(tm.TeamIssue, issue_id)
        _publish_subscriber(session, "subscriber:removed", target, user_id, actor_type=actor_type, actor_id=actor_id)
    return removed


# ---------------------------------------------------------------------------
# 领域事件订阅
# ---------------------------------------------------------------------------


def _str_details(**values: Any) -> dict[str, str]:
    return {k: ("" if v is None else str(v)) for k, v in values.items()}


def on_issue_created(session: Session, issue: tm.TeamIssue, actor_type: str, actor_id: str,
                     run_id: str | None = None, **_: Any) -> None:
    # 订阅：创建者、负责人（不同于创建者）、描述里 @ 的成员 / 数字员工、代理人
    if issue.creator_type in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
        subscribe(session, issue.id, issue.creator_id, "creator")
    if issue.assignee_type in (ACTOR_MEMBER, ACTOR_EMPLOYEE) and issue.assignee_id \
            and issue.assignee_id != issue.creator_id:
        subscribe(session, issue.id, issue.assignee_id, "assignee")
    mentions = parse_mentions(issue.description)
    for m in mentions:
        if m.type in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
            subscribe(session, issue.id, m.id, "mentioned")
    if issue.creator_type == ACTOR_EMPLOYEE:
        _subscribe_delegated(session, issue, run_id)
    # 通知：负责人「已分配」，描述里的 @
    skip = {actor_id}
    if issue.assignee_type == ACTOR_MEMBER and issue.assignee_id:
        skip.add(issue.assignee_id)
        notify(session, space_id=issue.space_id, recipient_id=issue.assignee_id, type="issue_assigned",
               issue_id=issue.id, title=issue.title, severity="action_required", actor_type=actor_type,
               actor_id=actor_id)
    if mentions:
        _notify_mentions(session, issue, mentions, actor_type=actor_type, actor_id=actor_id, skip=skip,
                         details={})


def on_issue_updated(session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                     actor_type: str, actor_id: str, **_: Any) -> None:
    common = {"actor_type": actor_type, "actor_id": actor_id}
    if changes & {"assignee_type", "assignee_id"}:
        if issue.assignee_type in (ACTOR_MEMBER, ACTOR_EMPLOYEE) and issue.assignee_id:
            subscribe(session, issue.id, issue.assignee_id, "assignee")
        details = {k: v for k, v in {
            "prev_assignee_type": prev.get("assignee_type"), "prev_assignee_id": prev.get("assignee_id"),
            "new_assignee_type": issue.assignee_type, "new_assignee_id": issue.assignee_id,
            "new_assignee_name": _actor_name(session, issue.assignee_type, issue.assignee_id)}.items() if v}
        if issue.assignee_type == ACTOR_MEMBER and issue.assignee_id:
            notify(session, space_id=issue.space_id, recipient_id=issue.assignee_id, type="issue_assigned",
                   issue_id=issue.id, title=issue.title, severity="action_required", details=details, **common)
        if prev.get("assignee_type") == ACTOR_MEMBER and prev.get("assignee_id"):
            notify(session, space_id=issue.space_id, recipient_id=prev["assignee_id"], type="unassigned",
                   issue_id=issue.id, title=issue.title, details=details, **common)
        notify_subscribers(session, issue, "assignee_changed", details=details,
                           exclude={x for x in (prev.get("assignee_id"), issue.assignee_id) if x}, **common)
    if "status" in changes:
        notify_subscribers(session, issue, "status_changed",
                           details=_str_details(**{"from": prev.get("status"), "to": issue.status}), **common)
        # 交回给人的状态：之前的「运行失败」自动归档；blocked 例外（工作还卡着，失败记录仍值得看）
        if issue.status != "blocked" and status_is_handoff(session, issue.space_id, issue.status):
            _archive_task_failed(session, issue)
    for field, notif_type in (("priority", "priority_changed"), ("start_date", "start_date_changed"),
                              ("due_date", "due_date_changed")):
        if field in changes:
            notify_subscribers(session, issue, notif_type,
                               details=_str_details(**{"from": prev.get(field), "to": getattr(issue, field)}),
                               **common)
    if "description" in changes:
        before = {(m.type, m.id) for m in parse_mentions(prev.get("description") or "")}
        added = [m for m in parse_mentions(issue.description) if (m.type, m.id) not in before]
        for m in added:
            if m.type in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
                subscribe(session, issue.id, m.id, "mentioned")
        if added:
            _notify_mentions(session, issue, added, skip={actor_id}, details={}, **common)


def on_comment_created(session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, actor_type: str,
                       actor_id: str, **_: Any) -> None:
    if comment.author_type == ACTOR_SYSTEM:
        return
    subscribe(session, issue.id, comment.author_id, "commenter")
    details = {"comment_id": comment.id}
    notify_subscribers(session, issue, "new_comment", body=comment.content, details=details,
                       actor_type=actor_type, actor_id=actor_id)
    _notify_mentions(session, issue, parse_mentions(comment.content), actor_type=actor_type, actor_id=actor_id,
                     skip={actor_id}, details=details)


def on_reaction_added(session: Session, reaction: tm.TeamReaction, target: Any, actor_type: str, actor_id: str,
                      **_: Any) -> None:
    if reaction.target_type == "issue":
        issue, recipient, details = target, target.creator_id, {"emoji": reaction.emoji}
    else:
        issue = session.get(tm.TeamIssue, target.issue_id)
        recipient, details = target.author_id, {"emoji": reaction.emoji, "comment_id": target.id}
    if issue is None:
        return
    notify(session, space_id=issue.space_id, recipient_id=recipient, type="reaction_added", issue_id=issue.id,
           title=issue.title, actor_type=actor_type, actor_id=actor_id, details=details)


#: 快速创建失败原因的上限（Multica maxQuickCreateFailureDetailRunes）；更长的多半是整段过程输出，不当原因展示
QUICK_CREATE_DETAIL_MAX = 2000


def _quick_create_outcome(session: Session, run: tm.TeamRun) -> None:
    """快速创建运行的最终结局写给发起人（Multica notifyQuickCreateCompleted / Failed）：
    数字员工建出了任务（``origin_type=quick_create, origin_id=运行 id``）→ ``quick_create_done`` 指向它；
    没建出来 → ``quick_create_failed``，带原话和原因，方便改用手动填写。"""
    if run.status == "failed" and will_retry(run):
        return  # 还会自动重试，等那次的结局
    ctx = run.context_json or {}
    requester = str(ctx.get("requester_id") or run.originator_user_id or "")
    prompt = str(ctx.get("quick_create_prompt") or "")
    details = {"run_id": run.id, "employee_id": run.employee_id, "original_prompt": prompt}
    issue = session.scalars(select(tm.TeamIssue).where(
        tm.TeamIssue.space_id == run.space_id, tm.TeamIssue.origin_type == "quick_create",
        tm.TeamIssue.origin_id == run.id)).first()
    if issue is not None:
        space = session.get(tm.TeamSpace, issue.space_id)
        details.update(issue_id=issue.id, identifier=f"{space.issue_prefix if space else ''}-{issue.number}")
        notify(session, space_id=run.space_id, recipient_id=requester, type="quick_create_done", issue_id=issue.id,
               title=issue.title, actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id, details=details)
        return
    reason = ((run.result_output if run.status == "completed" else run.error) or "").strip()
    if len(reason) > QUICK_CREATE_DETAIL_MAX:
        reason = "数字员工的输出太长，无法安全展示失败原因，请到运行记录里查看。"
    reason = reason or "数字员工没有建出任务。"
    details["error"] = reason
    notify(session, space_id=run.space_id, recipient_id=requester, type="quick_create_failed",
           title=prompt.splitlines()[0][:200] if prompt else "用数字员工创建", body=reason,
           severity="action_required", actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id, details=details)


def on_run_status_changed(session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
    if run.kind == "quick_create":
        if run.status in ("completed", "failed") and prev_status != run.status:
            _quick_create_outcome(session, run)
        return
    if run.status != "failed" or prev_status == "failed" or not run.issue_id:
        return
    issue = session.get(tm.TeamIssue, run.issue_id)
    if issue is None:
        return
    notify_subscribers(session, issue, "task_failed", severity="action_required", actor_type=ACTOR_EMPLOYEE,
                       actor_id=run.employee_id, exclude={run.employee_id})


def on_issue_deleted(session: Session, issue: tm.TeamIssue, **_: Any) -> None:
    counts: dict[str, int] = {}
    for recipient_id in session.scalars(select(tm.TeamInboxItem.recipient_id).where(
            tm.TeamInboxItem.issue_id == issue.id)):
        counts[recipient_id] = counts.get(recipient_id, 0) + 1
    session.execute(delete(tm.TeamInboxItem).where(tm.TeamInboxItem.issue_id == issue.id))
    _publish_batch(session, issue.space_id, counts, action="delete", issue_id=issue.id)


def on_member_removed(session: Session, space_id: str, user_id: str, **_: Any) -> None:
    """离开团队空间：硬删订阅（不是墓碑，重新加入不受影响）。"""
    issue_ids = select(tm.TeamIssue.id).where(tm.TeamIssue.space_id == space_id)
    session.execute(delete(tm.TeamSubscriber).where(tm.TeamSubscriber.user_id == user_id,
                                                    tm.TeamSubscriber.issue_id.in_(issue_ids)))


# ---------------------------------------------------------------------------
# 收件箱读写
# ---------------------------------------------------------------------------


def _group(row: tm.TeamInboxItem) -> str:
    return row.issue_id or row.id


def _newest_per_group(rows: list[tm.TeamInboxItem]) -> dict[tuple[str, str], tm.TeamInboxItem]:
    newest: dict[tuple[str, str], tm.TeamInboxItem] = {}
    for r in rows:
        key = (r.space_id, _group(r))
        cur = newest.get(key)
        if cur is None or (r.created_at, r.id) > (cur.created_at, cur.id):
            newest[key] = r
    return newest


def _active_rows(session: Session, user_id: str, space_ids: list[str]) -> list[tm.TeamInboxItem]:
    if not space_ids:
        return []
    return list(session.scalars(select(tm.TeamInboxItem).where(
        tm.TeamInboxItem.recipient_id == user_id, tm.TeamInboxItem.space_id.in_(space_ids),
        tm.TeamInboxItem.archived.is_(False)).order_by(tm.TeamInboxItem.created_at.desc())))


def unread_summary(session: Session, user_id: str) -> dict[str, int]:
    """按任务分组、只看每组最新一条是否未读（与列表看到的一致），只算仍是成员的团队空间。"""
    counts: dict[str, int] = {}
    for (space_id, _), row in _newest_per_group(_active_rows(session, user_id, user_space_ids(session, user_id))).items():
        if not row.read:
            counts[space_id] = counts.get(space_id, 0) + 1
    return counts


def _load_item(session: Session, item_id: str, user_id: str) -> tm.TeamInboxItem:
    row = session.get(tm.TeamInboxItem, item_id)
    if row is None or row.recipient_id != user_id or member_role(session, row.space_id, user_id) is None:
        raise TeamNotFound("inbox item not found", "team_inbox_not_found")
    return row


def _group_rows(session: Session, row: tm.TeamInboxItem) -> list[tm.TeamInboxItem]:
    if not row.issue_id:
        return [row]
    return list(session.scalars(select(tm.TeamInboxItem).where(
        tm.TeamInboxItem.recipient_id == row.recipient_id, tm.TeamInboxItem.space_id == row.space_id,
        tm.TeamInboxItem.issue_id == row.issue_id)))


def _bulk(session: Session, space_id: str, user_id: str, action: str) -> int:
    rows = _active_rows(session, user_id, [space_id])
    if action == "mark-all-read":
        hit = [r for r in rows if not r.read]
        for r in hit:
            r.read = True
    else:
        if action == "archive-all":
            hit = rows
        elif action == "archive-all-read":
            # 「已读」看每组最新那条：未读的组整组不动，已读的组整组归档
            read_groups = {key[1] for key, r in _newest_per_group(rows).items() if r.read}
            hit = [r for r in rows if _group(r) in read_groups]
        else:  # archive-completed：任务在 done / closed 分类
            issue_ids = {r.issue_id for r in rows if r.issue_id}
            done = {i.id for i in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.id.in_(issue_ids)))
                    if status_category(session, i.space_id, i.status) in (CATEGORY_DONE, CATEGORY_CLOSED)} \
                if issue_ids else set()
            hit = [r for r in rows if r.issue_id in done]
        for r in hit:
            r.archived = True
    if hit:
        publish(session, "inbox:batch", {"action": action, "count": len(hit)}, space_id=space_id, user_id=user_id,
                actor_type=ACTOR_MEMBER, actor_id=user_id)
    return len(hit)


# ---------------------------------------------------------------------------
# 偏好
# ---------------------------------------------------------------------------


def _validate_prefs(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        raise TeamError("preferences field is required", "team_notification_prefs_invalid")
    for k, v in value.items():
        if k not in PREF_KEYS:
            raise TeamError(f"invalid preference group: {k}", "team_notification_prefs_invalid")
        if v not in ("all", "muted"):
            raise TeamError(f"invalid preference value: {v}", "team_notification_prefs_invalid")
    return {str(k): str(v) for k, v in value.items()}


# ---------------------------------------------------------------------------
# 数字员工工具
# ---------------------------------------------------------------------------


def _register_tools(ctx: TeamContext) -> None:
    from awb_cp.team import tools as tl

    def reg(name: str, description: str, props: dict[str, Any], fn: Any) -> None:
        schema = {"type": "object", "properties": props, "required": ["issue_id"], "additionalProperties": False}
        ctx.tools.register(name, category="issue", description=description, input_schema=schema)(
            tl._checked(schema, fn))  # noqa: SLF001 - 同包共用参数校验

    issue_prop = tl._p("string", "Issue identifier (e.g. S-12) or id.")  # noqa: SLF001
    user_prop = tl._p("string", "Member or digital employee (id or name). Defaults to yourself.")  # noqa: SLF001

    def target(session: Session, ident: RunIdentity, args: dict[str, Any]) -> str:
        if not args.get("user"):
            return ident.employee_id
        kind, uid = tl._resolve_actor(session, ident.space_id, args["user"])  # noqa: SLF001
        if kind not in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
            raise TeamError("subscribers must be members or digital employees", "INVALID_ARGS")
        return uid

    def list_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = tl._issue(session, c, ident, args["issue_id"])  # noqa: SLF001
        return [subscriber_view(session, r) for r in _active_subscribers(session, issue.id)]

    def add_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = tl._issue(session, c, ident, args["issue_id"])  # noqa: SLF001
        subscribe_explicitly(session, issue, target(session, ident, args), actor_type=ACTOR_EMPLOYEE,
                             actor_id=ident.employee_id)
        return {"subscribed": True}

    def remove_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = tl._issue(session, c, ident, args["issue_id"])  # noqa: SLF001
        unsubscribe(session, issue, target(session, ident, args), subtree=False, actor_type=ACTOR_EMPLOYEE,
                    actor_id=ident.employee_id)
        return {"subscribed": False}

    reg("issue_subscriber_list", "List subscribers of an issue.", {"issue_id": issue_prop}, list_fn)
    reg("issue_subscriber_add", "Subscribe a member or digital employee to an issue (defaults to yourself).",
        {"issue_id": issue_prop, "user": user_prop}, add_fn)
    reg("issue_subscriber_remove", "Unsubscribe a member or digital employee from an issue (defaults to yourself).",
        {"issue_id": issue_prop, "user": user_prop}, remove_fn)


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["inbox"] = sys.modules[__name__]
    for name, fn in (("issue.created", on_issue_created), ("issue.updated", on_issue_updated),
                     ("comment.created", on_comment_created), ("reaction.added", on_reaction_added),
                     ("run.status_changed", on_run_status_changed), ("issue.deleted", on_issue_deleted),
                     ("member.removed", on_member_removed)):
        ctx.bus.on(name, fn)
    _register_tools(ctx)
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/inbox")
    def list_inbox(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(item_views(session, _active_rows(session, user["id"], [space_id]), preview=True))

    @router.get("/v1/spaces/{space_id}/inbox/archived")
    def list_archived(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            active_groups = {_group(r) for r in _active_rows(session, user["id"], [space_id])}
            rows = [r for r in session.scalars(select(tm.TeamInboxItem).where(
                tm.TeamInboxItem.recipient_id == user["id"], tm.TeamInboxItem.space_id == space_id,
                tm.TeamInboxItem.archived.is_(True)).order_by(tm.TeamInboxItem.created_at.desc())
                .limit(ARCHIVED_LIMIT)) if _group(r) not in active_groups]
            return ok(item_views(session, rows, preview=True))

    @router.get("/v1/inbox/unread-summary")
    def summary(user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(unread_summary(session, user["id"]))

    @router.get("/v1/spaces/{space_id}/inbox/unread-count")
    def unread_count(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok({"count": unread_summary(session, user["id"]).get(space_id, 0)})

    @router.post("/v1/inbox/{item_id}/{action}")
    def item_action(item_id: str, action: str, user: dict = Depends(current_user)):
        if action not in ("read", "unread", "archive", "unarchive"):
            raise TeamNotFound("not found", "team_not_found")
        with ctx.session() as session:
            row = _load_item(session, item_id, user["id"])
            if action in ("read", "unread"):
                row.read = action == "read"
                event, payload = f"inbox:{action}", {"item_id": row.id, "issue_id": row.issue_id}
            else:
                for r in _group_rows(session, row):
                    r.archived = action == "archive"
                if action == "archive":
                    event, payload = "inbox:archived", {"item_id": row.id, "issue_id": row.issue_id}
                else:
                    event, payload = "inbox:batch", {"action": "unarchive", "item_id": row.id,
                                                     "issue_id": row.issue_id}
            publish(session, event, payload, space_id=row.space_id, user_id=user["id"], actor_type=ACTOR_MEMBER,
                    actor_id=user["id"])
            return ok(item_view(session, row))

    @router.post("/v1/spaces/{space_id}/inbox/{action}")
    def bulk_action(space_id: str, action: str, user: dict = Depends(current_user)):
        if action not in ("mark-all-read", "archive-all", "archive-all-read", "archive-completed"):
            raise TeamNotFound("not found", "team_not_found")
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok({"count": _bulk(session, space_id, user["id"], action)})

    def _issue_for(session: Session, issue_id: str, user_id: str) -> tm.TeamIssue:
        issue = session.get(tm.TeamIssue, issue_id)
        if issue is None:
            raise TeamNotFound("issue not found", "team_issue_not_found")
        require_member(session, issue.space_id, user_id)
        return issue

    @router.get("/v1/issues/{issue_id}/subscribers")
    def list_subscribers(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            return ok([subscriber_view(session, r) for r in _active_subscribers(session, issue.id)])

    @router.post("/v1/issues/{issue_id}/subscribe")
    def subscribe_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            subscribe_explicitly(session, issue, str(body.get("user_id") or user["id"]), actor_type=ACTOR_MEMBER,
                                 actor_id=user["id"])
            return ok({"subscribed": True})

    def _unsubscribe_route(issue_id: str, body: dict[str, Any], user: dict, subtree: bool) -> Any:
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            removed = unsubscribe(session, issue, str(body.get("user_id") or user["id"]), subtree=subtree,
                                  actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"subscribed": False, "issue_ids": removed})

    @router.post("/v1/issues/{issue_id}/unsubscribe")
    def unsubscribe_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        return _unsubscribe_route(issue_id, body, user, False)

    @router.post("/v1/issues/{issue_id}/unsubscribe/subtree")
    def unsubscribe_subtree_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                                  user: dict = Depends(current_user)):
        return _unsubscribe_route(issue_id, body, user, True)

    @router.get("/v1/spaces/{space_id}/notification-preferences")
    def get_prefs(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok({"space_id": space_id, "preferences": _prefs(session, space_id, user["id"])})

    @router.put("/v1/spaces/{space_id}/notification-preferences")
    def put_prefs(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                  user: dict = Depends(current_user)):
        prefs = _validate_prefs(body.get("preferences"))
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            row = session.get(tm.TeamNotificationPreference, (space_id, user["id"]))
            if row is None:
                session.add(tm.TeamNotificationPreference(space_id=space_id, user_id=user["id"], prefs_json=prefs,
                                                          updated_at=iso()))
            else:
                row.prefs_json, row.updated_at = prefs, iso()
            return ok({"space_id": space_id, "preferences": prefs})
