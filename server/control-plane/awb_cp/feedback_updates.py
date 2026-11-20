"""Private updates for feedback submitted through Beatrice."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from awb_cp.models import FeedbackUpdate, User
from awb_cp.team.core import TeamContext, TeamError, iso, ok, user_dependency

WEBHOOK_PATH = "/hooks/feedback"
SETTINGS_KEY = "gitlab.feedback_webhook_secret"
CHANGED_EVENT = "feedback_updates:changed"
MAX_PAYLOAD_BYTES = 2 * 1024 * 1024
OWNER_LABEL = re.compile(r"awb-operator:([\w.-]{1,64})", re.ASCII | re.IGNORECASE)
EventID = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]


class ReadBody(BaseModel):
    ids: list[EventID] = Field(min_length=1, max_length=100)


@dataclass(frozen=True)
class IncomingUpdate:
    owner_id: str
    issue_number: int
    kind: Literal["reply", "closed", "reopened"]
    note_id: int | None
    occurred_at: str
    event_key: str


def _fields(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _positive_id(value: Any) -> int | None:
    # JSON numbers in the desktop API must survive a round trip without rounding.
    return value if type(value) is int and 0 < value <= 9_007_199_254_740_991 else None


def _owner(issue: dict[str, Any]) -> str | None:
    labels = issue.get("labels")
    if not isinstance(labels, list):
        return None
    owners = set()
    for label in labels:
        title = label if isinstance(label, str) else _fields(label).get("title")
        if isinstance(title, str) and (match := OWNER_LABEL.fullmatch(title)):
            owners.add(match[1])
    return next(iter(owners)) if len(owners) == 1 else None


def _timestamp(value: Any) -> str | None:
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        parsed = datetime.fromisoformat(value.removesuffix(" UTC"))
        utc = parsed.replace(tzinfo=parsed.tzinfo or timezone.utc).astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return None
    return utc.isoformat(timespec="microseconds")


def _parse(body: dict[str, Any], delivery_id: str | None) -> IncomingUpdate | None:
    attrs = _fields(body.get("object_attributes"))
    kind = body.get("object_kind")
    note_id = None
    if kind == "note":
        if (
            body.get("event_type") == "confidential_note"
            or attrs.get("noteable_type") != "Issue"
            or attrs.get("action") not in (None, "create")
            or attrs.get("system")
            or attrs.get("internal")
            or attrs.get("confidential")
        ):
            return None
        issue = _fields(body.get("issue"))
        note_id = _positive_id(attrs.get("id"))
        if note_id is None:
            return None
        change = "reply"
        occurred = _timestamp(attrs.get("created_at"))
        event_key = f"note:{note_id}"
    elif kind == "issue":
        action = attrs.get("action")
        if action not in ("close", "reopen"):
            return None
        issue = attrs
        change = "closed" if action == "close" else "reopened"
        occurred = _timestamp(attrs.get("updated_at"))
        event_key = f"{action}:{occurred}:{delivery_id or ''}"
    else:
        return None
    if issue.get("confidential"):
        return None
    # Issue hooks carry labels at the top level; Note hooks carry them on issue.
    issue = {**issue, "labels": issue.get("labels") or body.get("labels")}
    owner_id = _owner(issue)
    number = _positive_id(issue.get("iid"))
    if owner_id is None or number is None or occurred is None:
        return None
    return IncomingUpdate(owner_id, number, change, note_id, occurred, event_key)


def _publish(ctx: TeamContext, user_id: str) -> None:
    ctx.hub.deliver([{"type": CHANGED_EVENT, "user_id": user_id, "created_at": iso()}])


def _project(ctx: TeamContext) -> tuple[str, str]:
    settings = ctx.service.runtime_config()["settings"]
    base = (settings.get("gitlab_base_url") or "").rstrip("/")
    path = (settings.get("gitlab_project_path") or "").strip("/")
    return (f"{base}/{path}/-/issues" if base and path else "", path)


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _record(ctx: TeamContext, project_url: str, event: IncomingUpdate) -> None:
    project_key = _hash(project_url)
    event_id = _hash(f"{project_key}:{event.issue_number}:{event.event_key}")
    with ctx.store._session() as session:
        user = session.get(User, event.owner_id)
        if user is None or user.id != event.owner_id or user.kind != "human" or not user.active:
            return
        try:
            with session.begin_nested():
                session.add(FeedbackUpdate(
                    id=event_id, user_id=user.id, project_key=project_key, issue_number=event.issue_number,
                    kind=event.kind, note_id=event.note_id, occurred_at=event.occurred_at,
                ))
        except IntegrityError:
            if session.get(FeedbackUpdate, event_id, with_for_update=True) is None:
                raise
            return
    _publish(ctx, event.owner_id)


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.post(WEBHOOK_PATH, status_code=204)
    async def feedback_hook(
        request: Request,
        x_gitlab_token: str | None = Header(default=None),
    ) -> Response:
        secret = await asyncio.to_thread(ctx.store.get_platform_setting, SETTINGS_KEY)
        if not isinstance(secret, str) or not secret or not x_gitlab_token or not hmac.compare_digest(
            secret.encode(), x_gitlab_token.encode(),
        ):
            raise TeamError("invalid feedback webhook token", "invalid_webhook_token", status=401)
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > MAX_PAYLOAD_BYTES:
                raise TeamError("feedback event is too large", "payload_too_large", status=413)
            raw.extend(chunk)
        try:
            body = _fields(json.loads(raw))
        except (UnicodeDecodeError, ValueError, RecursionError):
            raise TeamError("invalid feedback event", "invalid_request") from None
        project_url, path = await asyncio.to_thread(_project, ctx)
        if not project_url or _fields(body.get("project")).get("path_with_namespace") != path:
            raise TeamError("unexpected feedback project", "invalid_request")
        # GitLab reuses the delivery ID on retries. Recursive events can share an event UUID.
        delivery_id = request.headers.get("webhook-id") or request.headers.get("idempotency-key")
        event = _parse(body, delivery_id)
        if event:
            await asyncio.to_thread(_record, ctx, project_url, event)
        return Response(status_code=204)

    @router.get("/v1/feedback-updates")
    def unread_feedback(user: dict = Depends(current_user)) -> dict:
        project_url, _ = _project(ctx)
        with ctx.store._session() as session:
            events = session.scalars(select(FeedbackUpdate).where(
                FeedbackUpdate.user_id == user["id"],
                FeedbackUpdate.project_key == _hash(project_url),
                FeedbackUpdate.read_at.is_(None),
            ).order_by(FeedbackUpdate.occurred_at.desc(), FeedbackUpdate.id.desc())).all()
            return ok({
                "projectUrl": project_url,
                "events": [
                    {"id": event.id, "number": event.issue_number, "kind": event.kind,
                     "noteId": event.note_id, "occurredAt": event.occurred_at}
                    for event in events
                ],
            })

    @router.post("/v1/feedback-updates/read")
    def read_feedback(body: ReadBody, user: dict = Depends(current_user)) -> dict:
        project_url, _ = _project(ctx)
        with ctx.store._session() as session:
            result = session.execute(update(FeedbackUpdate).where(
                FeedbackUpdate.user_id == user["id"],
                FeedbackUpdate.project_key == _hash(project_url),
                FeedbackUpdate.read_at.is_(None),
                FeedbackUpdate.id.in_(body.ids),
            ).values(read_at=iso()))
            changed = result.rowcount > 0
        if changed:
            _publish(ctx, user["id"])
        return ok({})
