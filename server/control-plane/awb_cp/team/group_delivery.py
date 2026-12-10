"""主动群发以真人在任务或规则里选好的目标为准，运行工具只接收正文。"""
from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_EMPLOYEE, ACTOR_MEMBER, RunIdentity, TeamContext, TeamError, TeamForbidden,
    USER_KIND_HUMAN, can_invoke_employee, iso, member_role, new_id, ok, user_dependency,
)

log = logging.getLogger(__name__)
PLATFORMS = {"dingtalk", "weaver"}
MAX_GROUPS = 20
MAX_TEXT = 3000
MAX_TEXT_BYTES = 10000
TOOL = "channel_send_to_groups"


def executor_id(session: Session, space_id: str, kind: str | None, value: str | None) -> str | None:
    if kind == "employee":
        return value
    if kind == "squad" and value:
        squad = session.get(tm.TeamSquad, value)
        if squad is not None and squad.space_id == space_id and not squad.archived_at:
            return squad.leader_id
    return None


def _can_send(session: Session, space_id: str, employee_id: str | None, user_id: str | None,
              project_id: str | None) -> bool:
    employee = session.get(tm.TeamEmployee, employee_id) if employee_id else None
    user = session.get(cm.User, user_id) if user_id else None
    return bool(
        employee and employee.space_id == space_id and not employee.deleted_at
        and user and user.active and user.kind == USER_KIND_HUMAN and member_role(session, space_id, user.id)
        and can_invoke_employee(session, employee, actor_type=ACTOR_MEMBER, actor_id=user.id)
        and access.allows(session, space_id, project_id, access.employee_principals(employee, user.id))
    )


def _installations(session: Session, ctx: TeamContext, space_id: str, employee_id: str) -> list[tm.TeamChannelInstallation]:
    from awb_cp.team.channel_engine import active_types

    inst = tm.TeamChannelInstallation
    return list(session.scalars(select(inst).where(
        inst.space_id == space_id, inst.employee_id == employee_id, inst.status == "active",
        inst.channel_type.in_(PLATFORMS & active_types(ctx)),
    ).order_by(inst.channel_type, inst.id)))


def _group_rows(session: Session, inst: tm.TeamChannelInstallation) -> dict[str, str]:
    from awb_cp.team.channel_engine import GROUP

    if inst.channel_type == "dingtalk":
        group = tm.TeamChannelGroupPresence
        return dict(session.execute(select(group.conversation_id, group.title).where(
            group.installation_id == inst.id, group.space_id == inst.space_id,
        )).all())
    binding = tm.TeamChannelChatBinding
    origin = tm.TeamChannelIssueOrigin
    # 泛微可在曾经对话的群及 /issue 已验证来源的群里发送。
    ids = session.scalars(select(binding.external_chat_id).where(
        binding.installation_id == inst.id, binding.space_id == inst.space_id, binding.chat_type == GROUP,
    ).union(select(origin.external_chat_id).where(
        origin.installation_id == inst.id, origin.space_id == inst.space_id, origin.chat_type == GROUP,
    )))
    return dict.fromkeys(ids, "")


def _targets(session: Session, ctx: TeamContext, space_id: str, employee_id: str, *, fetch_names: bool) -> list[dict]:
    from awb_cp.team.channel_weaver import GROUPS

    groups = []
    for inst in _installations(session, ctx, space_id, employee_id):
        names = _group_rows(session, inst)
        if inst.channel_type == "weaver" and names:
            names.update(GROUPS.lookup(list(names), fetch_missing=fetch_names))
        groups.extend({"installation_id": inst.id, "group_id": group_id, "platform": inst.channel_type,
                       "name": title[:256] or group_id, "bot_name": inst.bot_name or ""}
                      for group_id, title in names.items())
    return sorted(groups, key=lambda group: (group["platform"], group["name"], group["group_id"]))


def _key(target: dict) -> tuple[str, str]:
    return target["installation_id"], target["group_id"]


def configure(session: Session, ctx: TeamContext, row: tm.TeamIssue | tm.TeamAutopilot | tm.TeamWakeup,
              value: Any, *, user_id: str | None, project_id: str | None, employee_id: str | None) -> None:
    if not isinstance(value, list) or len(value) > MAX_GROUPS or any(
        not isinstance(item, dict) or set(item) != {"installation_id", "group_id"}
        or not all(isinstance(key, str) and 0 < len(key) <= 128 for key in item.values()) for item in value
    ):
        raise TeamError("invalid group destinations", "team_group_delivery_invalid")
    if not user_id or member_role(session, row.space_id, user_id) is None:
        raise TeamForbidden("a team member must choose group destinations", "team_group_delivery_forbidden")
    if not value:
        row.group_delivery_json = None
        return
    if not employee_id or not _can_send(session, row.space_id, employee_id, user_id, project_id):
        raise TeamForbidden("this member cannot send using the selected digital employee", "team_group_delivery_forbidden")
    keys = list(dict.fromkeys(_key(item) for item in value))
    found = {_key(item): item for item in _targets(session, ctx, row.space_id, employee_id, fetch_names=False)}
    if any(key not in found for key in keys):
        raise TeamError("a group is no longer available for this digital employee", "team_group_delivery_unavailable")
    groups = [found[key] for key in keys]
    old = row.group_delivery_json or {}
    if old.get("employee_id") != employee_id or old.get("project_id") != project_id or old.get("targets") != groups:
        row.group_delivery_json = {"id": new_id("tgdc"), "user_id": user_id, "employee_id": employee_id,
                                   "project_id": project_id, "targets": groups}


def targets(row: tm.TeamIssue | tm.TeamAutopilot | tm.TeamWakeup) -> list[dict]:
    return (row.group_delivery_json or {}).get("targets", [])


def _source(session: Session, run: tm.TeamRun):
    context = run.context_json or {}
    issue = session.get(tm.TeamIssue, run.issue_id) if run.issue_id else None
    if run.kind not in ("issue", "autopilot"):
        return None, None
    if context.get("group_delivery_autopilot_id"):
        ap = session.get(tm.TeamAutopilot, context["group_delivery_autopilot_id"])
        return ap, ap.project_id if ap is not None else None
    if context.get("wakeup_id"):
        wakeup = session.get(tm.TeamWakeup, context["wakeup_id"])
        return wakeup, issue.project_id if issue is not None else None
    return issue, issue.project_id if issue is not None else None


def _config(session: Session, run: tm.TeamRun, *, require_snapshot: bool) -> dict:
    source, project_id = _source(session, run)
    if source is None or source.space_id != run.space_id:
        return {}
    config = source.group_delivery_json or {}
    if (not config or config.get("employee_id") != run.employee_id or config.get("project_id") != project_id
            or (require_snapshot and config.get("id") != (run.context_json or {}).get("group_delivery_id"))):
        return {}
    if not _can_send(session, run.space_id, run.employee_id, config.get("user_id"), project_id):
        return {}
    if run.originator_user_id and not _can_send(session, run.space_id, run.employee_id, run.originator_user_id, project_id):
        return {}
    return config


def prepare_run(session: Session, run: tm.TeamRun) -> str | None:
    context = dict(run.context_json or {})
    if "group_delivery_id" not in context and not run.retry_of_run_id:
        config = _config(session, run, require_snapshot=False)
        if config:
            context["group_delivery_id"] = config["id"]
            run.context_json = context
    if not context.get("group_delivery_id"):
        return None
    return ("This run has user-selected announcement groups. When the requested update is ready, "
            "use the Team tool channel_send_to_groups with the final message body. Use only information "
            "intended for those recipients. The tool returns a result for each group. Report any failed or "
            "unconfirmed deliveries in your final result. A reply or a task comment does not send to the groups.")


def _root(session: Session, run: tm.TeamRun, *, lock: bool = False) -> tm.TeamRun:
    while parent_id := run.retry_of_run_id or run.rerun_of_run_id:
        parent = session.get(tm.TeamRun, parent_id)
        if parent is None or parent.space_id != run.space_id or parent.employee_id != run.employee_id:
            break
        run = parent
    return session.get(tm.TeamRun, run.id, with_for_update=True, populate_existing=True) if lock else run


def results(session: Session, run: tm.TeamRun) -> list[dict]:
    if not (run.context_json or {}).get("group_delivery_id"):
        return []
    root = _root(session, run)
    data = (root.context_json or {}).get("group_delivery_results", [])
    # A process that stopped after reserving an attempt cannot infer whether it reached the external platform.
    return [{**row, "state": "unconfirmed"} if row["state"] == "sending" and root.completed_at else row for row in data]


def _send(ctx: TeamContext, run_id: str, target: dict, text: str) -> dict:
    from awb_cp.team import channel_dingtalk as ding, channel_engine as ce, channel_weaver as weaver

    outcome = {**target, "state": "failed"}
    submitted = False
    try:
        with ctx.session() as session:
            run = session.get(tm.TeamRun, run_id)
            config = _config(session, run, require_snapshot=True) if run and run.status in ("dispatched", "running") else {}
            inst = session.get(tm.TeamChannelInstallation, target["installation_id"])
            if (not config or not inst or inst.status != "active" or inst.employee_id != run.employee_id
                    or inst.space_id != run.space_id or inst.channel_type != target["platform"]
                    or inst.channel_type not in ce.active_types(ctx) or target["group_id"] not in _group_rows(session, inst)):
                return {**outcome, "reason": "destination_unavailable"}
            app_key = (inst.config_json or {}).get("app_key", "")
            secrets = dict(inst.secrets_json or {})
        outbound = ce.OutboundMessage(chat_id=target["group_id"], chat_type=ce.GROUP, text=text)
        if target["platform"] == weaver.TYPE:
            for path, params in weaver.send_params(secrets["robot_token"], outbound):
                weaver.BRIDGE.im(path, params, require_success_code=True)
                submitted = True
        else:
            for path, params in ding.send_requests(app_key, outbound):
                ack = ding.api(app_key, secrets["app_secret"], path, params)
                if not ack.get("processQueryKey"):
                    raise ValueError("DingTalk returned no send receipt")
                submitted = True
    except (weaver.BridgeOffline, weaver.BridgeFailed, ding.ApiError, ding.Unauthorized) as error:
        if submitted:
            return {**outcome, "state": "unconfirmed", "reason": "partial_delivery"}
        if isinstance(error, weaver.BridgeOffline):
            return {**outcome, "reason": "bridge_offline"}
        if isinstance(error, ding.ApiError) and error.status >= 500:
            return {**outcome, "state": "unconfirmed", "reason": "receipt_unconfirmed"}
        log.info("group delivery rejected for run %s, platform %s", run_id, target["platform"])
        return {**outcome, "reason": "platform_rejected"}
    except Exception:  # transport error: the platform may already have accepted the message
        log.info("group delivery could not be confirmed for run %s, platform %s", run_id, target["platform"])
        return {**outcome, "state": "unconfirmed", "reason": "receipt_unconfirmed"}
    return {**outcome, "state": "sent", "sent_at": iso()}


def register(router: APIRouter, ctx: TeamContext) -> None:
    from awb_cp.team.tools import _checked
    from awb_cp.team.runs import _publish_run, run_view

    current_user = user_dependency(ctx)
    prompts = ctx.services["prompts"]
    prompts.register_turn_extension(prepare_run)

    @router.get("/v1/spaces/{space_id}/employees/{employee_id}/group-destinations")
    def list_groups(space_id: str, employee_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            if not _can_send(session, space_id, employee_id, user["id"], None):
                raise TeamForbidden("this member cannot use the selected digital employee", "team_group_delivery_forbidden")
            return ok(_targets(session, ctx, space_id, employee_id, fetch_names=True))

    def visible(session: Session, ident: RunIdentity) -> bool:
        run = session.get(tm.TeamRun, ident.run_id) if ident.actor_type == ACTOR_EMPLOYEE and ident.run_id else None
        return bool(run and (run.context_json or {}).get("group_delivery_id"))

    schema = {"type": "object", "properties": {"text": {"type": "string", "minLength": 1, "maxLength": MAX_TEXT}},
              "additionalProperties": False, "required": ["text"]}

    def send(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict) -> Any:
        text = args["text"].strip()
        try:
            byte_count = len(text.encode("utf-8"))
        except UnicodeEncodeError as error:
            raise TeamError("group message must be valid UTF-8", "INVALID_ARGS") from error
        if not text or len(text) > MAX_TEXT or byte_count > MAX_TEXT_BYTES:
            raise TeamError(
                f"group message must contain 1–{MAX_TEXT} characters and at most {MAX_TEXT_BYTES} UTF-8 bytes",
                "INVALID_ARGS",
            )
        run = session.get(tm.TeamRun, ident.run_id)
        config = _config(session, run, require_snapshot=True) if run else {}
        if not config:
            raise TeamForbidden("the configured destinations changed or delivery permission was revoked",
                                "team_group_delivery_forbidden")
        root = _root(session, run, lock=True)
        run_id, root_id = run.id, root.id
        existing = (root.context_json or {}).get("group_delivery_results")
        if existing:
            return {"groups": results(session, run)}
        groups = config["targets"]
        root.context_json = {**(root.context_json or {}),
                             "group_delivery_results": [{**g, "state": "sending"} for g in groups]}
        # Persist the reservation before calling external services. Repeated tool calls and automatic
        # run retries read the reservation rather than creating a duplicate announcement.
        session.commit()
        with ThreadPoolExecutor(max_workers=min(8, len(groups))) as workers:
            futures = [workers.submit(_send, ctx, run_id, group, text) for group in groups]
            for future in as_completed(futures):
                receipt = future.result()
                with ctx.session() as receipt_session:
                    root = receipt_session.get(tm.TeamRun, root_id, with_for_update=True, populate_existing=True)
                    if root is None:
                        break
                    data = root.context_json or {}
                    root.context_json = {**data, "group_delivery_results": [
                        receipt if _key(row) == _key(receipt) else row for row in data["group_delivery_results"]
                    ]}
        root = session.get(tm.TeamRun, root_id, populate_existing=True)
        if root is None:
            return {"groups": []}
        for current in (root,) if root_id == run_id else (root, session.get(tm.TeamRun, run_id)):
            if current is not None:
                _publish_run(session, "run:updated", run_view(session, current), current)
        return {"groups": root.context_json["group_delivery_results"]}

    ctx.tools.register(TOOL, category="issue", input_schema=schema, visible=visible,
                       description="Send one final text message (up to 3000 characters and 10000 UTF-8 bytes) to all groups explicitly selected for this run. "
                                   "Returns per-group status. Call once after preparing the requested update. "
                                   "An unconfirmed delivery may already be visible in the group.")(_checked(schema, send))
