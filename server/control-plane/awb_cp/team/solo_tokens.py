"""Solo 会话以用户本人身份操作团队空间（ADR-0024 末尾一条）。

- ``POST   /team/v1/me/solo-token``              ← ``{session_id}`` → ``{token}``；开关关了 → ``{token: null}``（没加入任何团队空间也照签，用户可以靠 ``space_create`` 建第一个）
- ``DELETE /team/v1/me/solo-token/{session_id}`` 会话关闭 / 删除时吊销
- ``DELETE /team/v1/me/solo-token``              吊销本人全部 Solo 令牌

令牌绑定（用户, Solo 会话 id），只存哈希，7 天绝对过期；同一会话重签 = 删旧签新。令牌只在工具入口
``/team/node/v1/tool``、``/tools/list`` 被认（经节点回环），身份是 ``actor=member`` 的用户本人，权限与 Team HTTP 一致。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import desktop_host, models as tm
from awb_cp.team.core import (
    ACTOR_MEMBER,
    GUEST_TOOLS,
    ROLE_GUEST,
    RunIdentity,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    deadline_delay,
    iso,
    iso_after,
    new_token,
    now_dt,
    ok,
    parse_iso,
    sha256_hex,
    user_dependency,
    wake_job,
)

SOLO_TOKEN_PREFIX = "tst_"  # 令牌形如 tst_<随机串>，工具入口据此区分运行令牌
SOLO_TOKEN_TTL_SEC = 7 * 24 * 3600
ISSUE_WAKEUP_WRITES = frozenset({"issue_wakeup_create", "issue_wakeup_update"})
EMPLOYEE_WAKEUP_INTENT = (
    "Set true only if the user explicitly asks to run the specified digital employee on the task when the "
    "rule fires. For 'tell/remind me here when this task changes', use solo_im_reminder_create with space and condition."
)


#: 不针对某个团队空间的工具：不要 ``space`` 参数，也不用先选空间
SPACELESS_TOOLS = frozenset({"space_list", "space_create", "node_usage_get", "user_profile_get", "user_profile_update", "template_list",
                             "template_get", "solo_im_list"})


def solo_enabled(session: Session, user_id: str) -> bool:
    profile = session.get(tm.TeamUserProfile, user_id)
    return True if profile is None else bool(profile.solo_team_tools)


def user_spaces(session: Session, user_id: str) -> list[tuple[tm.TeamSpace, str]]:
    rows = session.execute(select(tm.TeamSpace, tm.TeamMember.role).join(
        tm.TeamMember, tm.TeamMember.space_id == tm.TeamSpace.id)
        .where(tm.TeamMember.user_id == user_id).order_by(tm.TeamSpace.created_at))
    return [(space, role) for space, role in rows]


def _im_session(session: Session, user_id: str, session_id: str, chat_type: str) -> bool:
    return session.scalar(select(tm.TeamChannelChatBinding.id).join(
        cm.SoloImConnection, cm.SoloImConnection.installation_id == tm.TeamChannelChatBinding.installation_id,
    ).where(
        cm.SoloImConnection.owner_id == user_id,
        tm.TeamChannelChatBinding.chat_id == session_id,
        tm.TeamChannelChatBinding.chat_type == chat_type,
    ).limit(1)) is not None


def revoke(session: Session, user_id: str, session_id: str | None = None) -> None:
    q = delete(tm.TeamSoloToken).where(tm.TeamSoloToken.user_id == user_id)
    if session_id:
        q = q.where(tm.TeamSoloToken.session_id == session_id)
    session.execute(q)


def issue_token(session: Session, user_id: str, session_id: str) -> str | None:
    if not session_id or len(session_id) > 128:
        raise TeamError("session_id required", "INVALID_ARGS")
    # 同一用户的签发串行，首次签发也有稳定行可锁；不同用户仍能并发。
    session.execute(select(cm.User.id).where(cm.User.id == user_id).with_for_update())
    if not solo_enabled(session, user_id) or _im_session(session, user_id, session_id, "group"):
        revoke(session, user_id, session_id)
        return None
    token = new_token("tst")
    if device := desktop_host.device_for(user_id):
        token = f"{token}.{device}"
    row = session.scalar(select(tm.TeamSoloToken).where(tm.TeamSoloToken.user_id == user_id,
                                                       tm.TeamSoloToken.session_id == session_id)
                         .with_for_update().execution_options(populate_existing=True))
    if row is None:
        row = tm.TeamSoloToken(user_id=user_id, session_id=session_id)
        session.add(row)
    row.token_hash = sha256_hex(token)
    row.expires_at = iso_after(SOLO_TOKEN_TTL_SEC)
    row.created_at = iso()
    wake_job(session, "solo-token-expiry")
    return token


def _expire_tokens(ctx: TeamContext) -> float | None:
    with ctx.session() as session:
        token = tm.TeamSoloToken
        now = iso()
        expired = session.scalars(select(token.token_hash).where(token.expires_at <= now).limit(200)).all()
        if expired:
            session.execute(delete(token).where(token.token_hash.in_(expired), token.expires_at <= now))
        return deadline_delay(session.scalar(select(func.min(token.expires_at))))


def _token_row(session: Session, token: str) -> tm.TeamSoloToken:
    """令牌 → 用户 id。用户被停用、关了开关、令牌过期或已吊销都拒绝。"""
    row = session.get(tm.TeamSoloToken, sha256_hex(token or ""))
    expires = parse_iso(row.expires_at) if row else None
    user = session.get(cm.User, row.user_id) if row else None
    if row is None or (expires and expires < now_dt()) or user is None or not user.active \
            or not solo_enabled(session, row.user_id) or _im_session(session, row.user_id, row.session_id, "group"):
        raise TeamForbidden("session token is not valid", "team_run_token_invalid")
    return row


def resolve(session: Session, token: str) -> str:
    return _token_row(session, token).user_id


def _space_of(session: Session, user_id: str, ref: Any) -> tm.TeamSpace:
    spaces = user_spaces(session, user_id)
    if not spaces:
        raise TeamNotFound("you are not in any team space yet; create one first with space_create",
                           "team_space_not_found")
    ref = str(ref or "").strip()
    if not ref:
        if len(spaces) == 1:
            return spaces[0][0]
        raise TeamError("several team spaces: pass `space` (id, slug or name)", "SPACE_REQUIRED",
                        data={"spaces": [_space_ref(s) for s, _ in spaces]})
    low = ref.lower()
    for test in (lambda s: s.id == ref, lambda s: s.slug.lower() == low, lambda s: s.name.lower() == low,
                 lambda s: s.issue_prefix.lower() == low):
        hits = [s for s, _ in spaces if test(s)]
        if len(hits) == 1:
            return hits[0]
    raise TeamNotFound(f"no team space matches {ref!r}", "team_space_not_found",
                       data={"spaces": [_space_ref(s) for s, _ in spaces]})


def _space_ref(space: tm.TeamSpace) -> dict[str, str]:
    return {"id": space.id, "slug": space.slug, "name": space.name}


def identity(session: Session, user_id: str, args: dict[str, Any], *, needs_space: bool = True) -> RunIdentity:
    space_id = _space_of(session, user_id, args.get("space")).id if needs_space else ""
    return RunIdentity(run_id=None, employee_id=user_id, space_id=space_id, issue_id=None, chat_id=None,
                       originator_user_id=user_id, actor_type=ACTOR_MEMBER)


def call(ctx: TeamContext, session: Session, token: str, name: str, args: dict[str, Any]) -> Any:
    token_row = _token_row(session, token)
    user_id = token_row.user_id
    args = dict(args)
    from awb_cp import solo_im_reminders

    if name in solo_im_reminders.TOOL_NAMES:
        return solo_im_reminders.call(ctx, session, user_id, token_row.session_id, name, args)
    if name in ISSUE_WAKEUP_WRITES and _im_session(session, user_id, token_row.session_id, "p2p"):
        if args.pop("wake_employee", None) is not True or not args.get("employee_id"):
            raise TeamError(
                "个人私聊提醒请用 solo_im_reminder_create。只有明确要求运行指定数字员工时，"
                "才能用任务唤醒，并传 wake_employee=true 和 employee_id。",
                "solo_im_employee_wakeup_intent_required",
            )
    space = args.pop("space", None)
    origin = None
    if name == "issue_create" and "notify_in_im" in args:
        from awb_cp.solo_im import task_followup_origin

        notify = args.pop("notify_in_im")
        if not isinstance(notify, bool):
            raise TeamError("notify_in_im must be a boolean", "INVALID_ARGS")
        if notify:
            origin = task_followup_origin(session, ctx, user_id, token_row.session_id)
    ident = identity(session, user_id, {"space": space}, needs_space=name not in SPACELESS_TOOLS)
    spec = ctx.tools.get(name)
    if spec is None or not ctx.tools.is_visible(spec, session, ident):
        raise TeamNotFound(f"unknown tool: {name}", "UNKNOWN_TOOL",
                           data={"available": [t.name for t in ctx.tools.visible_to(session, ident)]})
    # resolve() authenticated the complete token, including its optional device suffix.
    with desktop_host.restore_device(user_id, token.partition(".")[2]):
        result = spec.handler(session, ctx, ident, args)
    if origin is not None:
        origin.issue_id, origin.space_id = result["id"], ident.space_id
        issue = session.get(tm.TeamIssue, origin.issue_id)
        issue.origin_type, issue.origin_id = "solo_im", token_row.session_id
        session.add(origin)
        result["notify_in_im"] = True
    if name == "employee_subscription_usage":
        # This call releases its transaction before node I/O. Read the actual
        # authentication token again before returning the node's response.
        with ctx.session() as current:
            resolve(current, token)
    return result


def tools(ctx: TeamContext, session: Session, token: str) -> list[dict[str, Any]]:
    """可见工具；除不针对某个空间的工具（:data:`SPACELESS_TOOLS`）外，每个工具的 schema 都多一个 ``space`` 参数。"""
    token_row = _token_row(session, token)
    ident = identity(session, token_row.user_id, {}, needs_space=False)
    private_im = _im_session(session, token_row.user_id, token_row.session_id, "p2p")
    out = []
    memberships = user_spaces(session, ident.employee_id)
    guest_only = bool(memberships) and all(role == ROLE_GUEST for _, role in memberships)
    for spec in ctx.tools.visible_to(session, ident):
        if guest_only and spec.name not in (GUEST_TOOLS | SPACELESS_TOOLS):
            continue
        schema = spec.input_schema
        if spec.name not in SPACELESS_TOOLS:
            schema = {**schema, "properties": {**schema.get("properties", {}), "space": {
                "type": "string", "description": "Team space id, slug or name; optional when you are in one space"}}}
        if spec.name == "issue_create":
            schema = {**schema, "properties": {**schema["properties"], "notify_in_im": {
                "type": "boolean",
                "description": "Set true when the user asks to receive the task result in the current personal "
                               "DingTalk or Weaver private chat. Only available during an incoming private IM turn.",
            }}}
        description = spec.description
        if private_im and spec.name in ISSUE_WAKEUP_WRITES:
            description = "Start a named digital employee on the task when the rule fires. " + EMPLOYEE_WAKEUP_INTENT
            schema = {**schema, "required": [*schema["required"], "employee_id", "wake_employee"],
                      "properties": {**schema["properties"], "wake_employee": {
                          "type": "boolean", "const": True, "description": EMPLOYEE_WAKEUP_INTENT,
                      }}}
        out.append({"name": spec.name, "category": spec.category, "description": description, "input_schema": schema})
    from awb_cp import solo_im_reminders

    out.extend(solo_im_reminders.TOOLS)
    return out


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    ctx.jobs.add_deadline("solo-token-expiry", lambda: _expire_tokens(ctx), threaded=True)

    @router.post("/v1/me/solo-token")
    def issue(body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            if session.get_bind().dialect.name == "mysql":
                # 空表或首次签发：不同用户查不到旧令牌时，不锁住同一个索引间隙。
                session.connection(execution_options={"isolation_level": "READ COMMITTED"})
            return ok({"token": issue_token(session, user["id"], str(body.get("session_id") or "").strip())})

    @router.delete("/v1/me/solo-token/{session_id}")
    def revoke_one(session_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            revoke(session, user["id"], session_id)
            return ok({"revoked": True})

    @router.delete("/v1/me/solo-token")
    def revoke_all(user: dict = Depends(current_user)):
        with ctx.session() as session:
            revoke(session, user["id"])
            return ok({"revoked": True})
