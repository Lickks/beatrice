"""保存的任务视图（照 Multica issue_view.go）：把当前的筛选、排序、分组、视图模式、显示属性存下来。

- ``GET    /team/v1/spaces/{id}/issue-views``   我能看到的：自己的 + 团队共享的
- ``POST   /team/v1/spaces/{id}/issue-views``   ``{name, shared?, config}``（任何成员；``config.scope == "my"`` 恒为个人）
- ``PATCH  /team/v1/issue-views/{id}``          ``{expected_revision, name?, shared?, config?, position?}``；
  ``expected_revision`` 必填，和库里的 ``revision`` 对不上 → 409（照 Multica：别人先改了，重新打开再改）
- ``DELETE /team/v1/issue-views/{id}``          连同所有人对它的置顶

个人视图只有创建者看得见、改得了（别人一律 404）；共享视图成员都看得见，创建者或 owner/admin 能改能删。
``config`` 对服务端不透明（桌面解释）：``{scope, mode, filters, sort, direction, group_by, card_props, show_sub_issues,
hidden_columns, ...}``。实时 ``issue_view:created|updated|deleted``：个人视图只推给创建者，共享（或刚取消共享）推给全空间。
"""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_MEMBER,
    ROLE_ADMIN,
    ROLE_OWNER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    iso,
    new_id,
    ok,
    parse_bool,
    parse_position,
    publish,
    require_member,
    user_dependency,
)

NAME_MAX = 80
CONFIG_MAX_BYTES = 128 * 1024
VIEWS_PER_OWNER_MAX = 100
CODE = "team_issue_view_invalid"


def view_view(row: tm.TeamIssueView) -> dict[str, Any]:
    return {"id": row.id, "space_id": row.space_id, "user_id": row.user_id, "name": row.name,
            "shared": bool(row.shared), "config": row.config_json or {}, "position": row.position,
            "revision": row.revision, "created_at": row.created_at, "updated_at": row.updated_at}


def visible_to(row: tm.TeamIssueView, user_id: str) -> bool:
    return row.user_id == user_id or bool(row.shared)


def load_view(session: Session, view_id: str, user_id: str) -> tuple[tm.TeamIssueView, str]:
    """取视图并校验能看到；看不到与不存在同样 404。返回 (视图, 我在空间里的角色)。"""
    row = session.get(tm.TeamIssueView, view_id) if view_id else None
    if row is None or not visible_to(row, user_id):
        raise TeamNotFound("view not found", "team_issue_view_not_found")
    return row, require_member(session, row.space_id, user_id)


def _name(value: Any) -> str:
    name = str(value or "").strip()
    if not 1 <= len(name) <= NAME_MAX:
        raise TeamError(f"name must be between 1 and {NAME_MAX} characters", "team_issue_view_invalid")
    return name


def _config(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise TeamError("config must be an object", "team_issue_view_invalid")
    if len(json.dumps(value)) > CONFIG_MAX_BYTES:
        raise TeamError("config is too large", "team_issue_view_invalid")
    return value


def _publish(session: Session, event: str, row: tm.TeamIssueView, payload: dict[str, Any], actor_id: str, *,
             to_space: bool) -> None:
    publish(session, event, payload, space_id=row.space_id, user_id=None if to_space else row.user_id,
            actor_type=ACTOR_MEMBER, actor_id=actor_id)


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/issue-views")
    def list_views(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.scalars(
                select(tm.TeamIssueView)
                .where(tm.TeamIssueView.space_id == space_id,
                       or_(tm.TeamIssueView.user_id == user["id"], tm.TeamIssueView.shared.is_(True)))
                .order_by(tm.TeamIssueView.position, tm.TeamIssueView.created_at))
            return ok([view_view(r) for r in rows])

    @router.post("/v1/spaces/{space_id}/issue-views")
    def create_view(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                    user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            owned = session.scalar(select(func.count()).select_from(tm.TeamIssueView).where(
                tm.TeamIssueView.space_id == space_id, tm.TeamIssueView.user_id == user["id"])) or 0
            if owned >= VIEWS_PER_OWNER_MAX:
                raise TeamError("view limit reached for this team space", "team_issue_view_limit")
            config = _config(body.get("config", {}))
            shared = parse_bool(body["shared"], "shared", CODE) if "shared" in body else False
            top = session.scalar(select(func.max(tm.TeamIssueView.position)).where(
                tm.TeamIssueView.space_id == space_id))
            now = iso()
            row = tm.TeamIssueView(
                id=new_id("tiv"), space_id=space_id, user_id=user["id"], name=_name(body.get("name")),
                # 「我的任务」是个人视角，共享没有意义（照 Multica）
                shared=shared and config.get("scope") != "my",
                config_json=config, position=float(top or 0) + 1, revision=1, created_at=now, updated_at=now,
            )
            session.add(row)
            view = view_view(row)
            _publish(session, "issue_view:created", row, {"view": view}, user["id"], to_space=row.shared)
            return ok(view)

    @router.patch("/v1/issue-views/{view_id}")
    def update_view(view_id: str, body: dict[str, Any] = Body(default_factory=dict),
                    user: dict = Depends(current_user)):
        with ctx.session() as session:
            row, role = load_view(session, view_id, user["id"])
            if not can_manage(row, user["id"], role):
                raise TeamForbidden("only the creator or a team space owner/admin can change this view",
                                    "team_issue_view_forbidden")
            expected = body.get("expected_revision")
            if isinstance(expected, bool) or not isinstance(expected, int) or expected <= 0:
                raise TeamError("expected_revision is required", "team_issue_view_invalid")
            # 条件更新占住这一版：两个人同时拿同一版来改，只有一个成功（照 Multica UpdateIssueView 的 WHERE revision）
            claimed = session.execute(update(tm.TeamIssueView).where(
                tm.TeamIssueView.id == row.id, tm.TeamIssueView.revision == expected).values(revision=expected + 1))
            if claimed.rowcount != 1:
                raise TeamConflict("view was modified by someone else", "team_issue_view_conflict")
            row.revision = expected + 1
            was_shared = bool(row.shared)
            if "name" in body:
                row.name = _name(body["name"])
            if "config" in body:
                row.config_json = _config(body["config"])
            if "shared" in body:
                shared = parse_bool(body["shared"], "shared", CODE)
                if shared and (row.config_json or {}).get("scope") == "my":
                    raise TeamError("my-issues views are always personal", CODE)
                row.shared = shared
            if "position" in body:
                row.position = parse_position(body["position"], code=CODE)
            row.updated_at = iso()
            if was_shared and not row.shared:
                # 取消共享：别人对它的置顶一并摘掉
                session.execute(delete(tm.TeamPin).where(tm.TeamPin.item_type == "view", tm.TeamPin.item_id == row.id,
                                                         tm.TeamPin.user_id != row.user_id))
            view = view_view(row)
            _publish(session, "issue_view:updated", row, {"view": view}, user["id"],
                     to_space=was_shared or row.shared)
            return ok(view)

    @router.delete("/v1/issue-views/{view_id}")
    def delete_view(view_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row, role = load_view(session, view_id, user["id"])
            if not can_manage(row, user["id"], role):
                raise TeamForbidden("only the creator or a team space owner/admin can delete this view",
                                    "team_issue_view_forbidden")
            session.execute(delete(tm.TeamPin).where(tm.TeamPin.item_type == "view", tm.TeamPin.item_id == row.id))
            _publish(session, "issue_view:deleted", row, {"view_id": row.id}, user["id"], to_space=bool(row.shared))
            session.delete(row)
            return ok({"deleted": True})


def can_manage(row: tm.TeamIssueView, user_id: str, role: str) -> bool:
    """创建者；共享视图另加 owner/admin（个人视图别人看不见，管理权也到不了）。"""
    return row.user_id == user_id or (bool(row.shared) and role in (ROLE_OWNER, ROLE_ADMIN))
