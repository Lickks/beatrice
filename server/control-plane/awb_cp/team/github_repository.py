"""Space-owned GitHub.com repository credentials and webhook setup."""
from __future__ import annotations

import base64
import hmac
import os
import re
from datetime import timedelta
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import or_, select

from awb_common import json_codec
from awb_cp.team import github_app as gh, github_vcs as integration, models as tm, vcs
from awb_cp.team.core import TeamContext, TeamError, iso, new_id, new_token, now_dt, ok, require_admin, sha256_hex, user_dependency

Connection = tm.TeamGitHubRepositoryConnection
PULL_EVENT = "repository_pull_request"
PAT = re.compile(r"github_pat_[A-Za-z0-9_]{1,500}")


def cipher(ctx: TeamContext) -> AESGCM:
    raw = ctx.signer.private_key.private_bytes(
        serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
    )
    return AESGCM(HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                      info=b"beatrice-team-github-repository-v1").derive(raw))


def seal(ctx: TeamContext, row: Connection, token: str, secret: str) -> str:
    nonce = os.urandom(12)
    encoded = cipher(ctx).encrypt(nonce, json_codec.dump_bytes([token, secret]), row.id.encode())
    return base64.urlsafe_b64encode(nonce + encoded).decode("ascii")


def credentials(ctx: TeamContext, row: Connection) -> tuple[str, str]:
    try:
        raw = base64.urlsafe_b64decode(row.credentials)
        token, secret = json_codec.loads(cipher(ctx).decrypt(raw[:12], raw[12:], row.id.encode()))
    except (InvalidTag, ValueError) as error:
        raise token_rejected() from error
    return token, secret


def token_rejected() -> TeamError:
    return TeamError("GitHub token cannot read the repository", "team_github_repository_token", status=422)


def repository_name(value: object) -> str:
    try:
        url = urlsplit(value.strip()) if isinstance(value, str) else urlsplit("")
    except ValueError as error:
        raise invalid_repository() from error
    name = url.path.strip("/").removesuffix(".git")
    if url.scheme != "https" or url.netloc.lower() != "github.com" or url.query or url.fragment or not valid_name(name):
        raise invalid_repository()
    return name


def valid_name(name: object) -> bool:
    return isinstance(name, str) and len(name) <= 512 and bool(integration.NAME.fullmatch(name)) and (
        name.rsplit("/", 1)[1] not in (".", "..")
    )


def invalid_repository() -> TeamError:
    return TeamError("Use a GitHub.com repository URL", "team_github_repository_url", status=422)


def check_token(token: object, name: str) -> tuple[int, str]:
    if not isinstance(token, str) or not PAT.fullmatch(token):
        raise token_rejected()
    repo = gh.request(gh.API, f"/repos/{name}", token, repository_token=True)
    if not isinstance(repo, dict):
        raise token_rejected()
    repo_id, canonical = repo.get("id"), repo.get("full_name")
    if type(repo_id) is not int or repo_id <= 0 or not valid_name(canonical):
        raise token_rejected()
    gh.request(gh.API, f"/repos/{canonical}/pulls?per_page=1", token, repository_token=True)
    return repo_id, canonical


def mark_invalid(ctx: TeamContext, row: Connection) -> None:
    with ctx.session() as session:
        session.get(tm.TeamSpace, row.space_id, with_for_update=True)
        live = session.get(Connection, row.id, with_for_update=True)
        if live is not None and live.updated_at == row.updated_at:
            live.status, live.updated_at = "token_invalid", iso()
            integration._refresh_event(session, row.space_id)


def process_delivery(ctx: TeamContext, payload: dict) -> None:
    with ctx.session() as session:
        row = session.get(Connection, payload["connection_id"])
        if row is None or row.status != "connected" or integration.paused(session.get(tm.TeamSpace, row.space_id)):
            return
        session.expunge(row)
    stamp = iso()
    try:
        token, _ = credentials(ctx, row)
        number = payload["number"]
        _, _, data = integration.read_pr_with_token(
            token, row.repository_id, payload["repository"], number, repository_token=True,
        )
    except TeamError as error:
        if error.code != "team_github_repository_token":
            raise
        mark_invalid(ctx, row)
        return
    integration.apply_pull(
        ctx, [(row.space_id, row.id, row.updated_at)], row.repository_id, number, data, None, stamp,
        repository_connection=True,
    )


def recheck_tokens(ctx: TeamContext) -> None:
    cutoff = iso(now_dt() - timedelta(minutes=10))
    with ctx.session() as session:
        rows = list(session.scalars(select(Connection).where(
            Connection.status == "connected",
            or_(Connection.checked_at.is_(None), Connection.checked_at < cutoff),
        ).order_by(Connection.checked_at, Connection.id).limit(12)))
        for row in rows:
            session.expunge(row)
    for row in rows:
        try:
            token, _ = credentials(ctx, row)
            repo_id, _ = check_token(token, row.repository)
            if repo_id != row.repository_id:
                raise token_rejected()
        except TeamError as error:
            if error.code == "team_github_repository_token":
                mark_invalid(ctx, row)
                continue
        with ctx.session() as session:
            live = session.get(Connection, row.id, with_for_update=True)
            if live is not None and live.updated_at == row.updated_at:
                live.checked_at = iso()


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.jobs.add("team-github-repository-tokens", 60, lambda: recheck_tokens(ctx), threaded=True)
    current_user = user_dependency(ctx)
    root = "/v1/spaces/{space_id}/github/repositories"

    def connection(session, space_id: str, connection_id: str, user_id: str) -> Connection:
        require_admin(session, space_id, user_id)
        session.get(tm.TeamSpace, space_id, with_for_update=True)
        row = session.get(Connection, connection_id, with_for_update=True)
        if row is None or row.space_id != space_id:
            raise integration.not_found()
        return row

    def webhook_url(request: Request, connection_id: str) -> str:
        base = (ctx.service.public_base_url() or str(request.base_url)).rstrip("/")
        if urlsplit(base).scheme != "https":
            raise TeamError("GitHub requires an HTTPS webhook URL", "team_github_repository_https", status=422)
        return f"{base}/team/hooks/github/repo/{connection_id}"

    @router.post(root)
    def connect(space_id: str, request: Request, body: dict = Body(...), user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
        row_id = new_id("tghr")
        url = webhook_url(request, row_id)
        token = body.get("access_token")
        repo_id, name = check_token(token, repository_name(body.get("repository_url")))
        secret = new_token("ghwh")
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            session.get(tm.TeamSpace, space_id, with_for_update=True)
            existing = session.scalar(select(Connection.id).where(
                Connection.space_id == space_id, Connection.repository_id == repo_id,
            ))
            if existing:
                raise TeamError("GitHub repository is already connected", "team_github_repository_duplicate", status=409)
            row = Connection(id=row_id, space_id=space_id, repository_id=repo_id, repository=name,
                             status="pending", checked_at=iso(), updated_at=iso())
            row.credentials = seal(ctx, row, token, secret)
            session.add(row)
        return ok({"id": row_id, "repository": name, "webhook_url": url, "webhook_secret": secret})

    @router.put(root + "/{connection_id}/token")
    def replace_token(space_id: str, connection_id: str, body: dict = Body(...), user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = connection(session, space_id, connection_id, user["id"])
            name = row.repository
        token = body.get("access_token")
        repo_id, name = check_token(token, name)
        with ctx.session() as session:
            row = connection(session, space_id, connection_id, user["id"])
            if row.repository_id != repo_id:
                raise token_rejected()
            _, secret = credentials(ctx, row)
            row.credentials = seal(ctx, row, token, secret)
            row.repository, row.updated_at, row.checked_at = name, iso(), iso()
            if row.status == "token_invalid":
                row.status = "connected"
            integration._refresh_event(session, space_id)
        return ok({"id": connection_id})

    @router.post(root + "/{connection_id}/webhook")
    def rotate(space_id: str, connection_id: str, request: Request, user: dict = Depends(current_user)):
        url = webhook_url(request, connection_id)
        secret = new_token("ghwh")
        with ctx.session() as session:
            row = connection(session, space_id, connection_id, user["id"])
            if row.status == "token_invalid":
                raise token_rejected()
            token, _ = credentials(ctx, row)
            row.credentials = seal(ctx, row, token, secret)
            row.status, row.updated_at = "pending", iso()
            name = row.repository
            integration._refresh_event(session, space_id)
        return ok({"id": connection_id, "repository": name, "webhook_url": url, "webhook_secret": secret})

    @router.delete(root + "/{connection_id}")
    def disconnect(space_id: str, connection_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = connection(session, space_id, connection_id, user["id"])
            session.delete(row)
            integration._refresh_event(session, space_id)
        return ok({"id": connection_id})

    @router.post("/hooks/github/repo/{connection_id}", status_code=202)
    async def receive(connection_id: str, request: Request):
        raw = bytearray()
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw) > vcs.MAX_WEBHOOK_BYTES:
                raise TeamError("Webhook payload exceeds limit", "team_vcs_webhook_too_large", status=413)
        with ctx.session() as session:
            row = session.get(Connection, connection_id)
            if row is None:
                raise integration.not_found()
            version = row.updated_at
            _, secret = credentials(ctx, row)
            expected = "sha256=" + hmac.digest(secret.encode(), raw, "sha256").hex()
            signature = request.headers.get("x-hub-signature-256", "")
            if not signature.isascii() or not hmac.compare_digest(expected, signature):
                raise TeamError("Invalid GitHub webhook signature", "team_github_bad_signature", status=401)
            try:
                payload = json_codec.loads(raw)
            except ValueError as error:
                raise invalid_repository() from error
            repo = payload.get("repository") if isinstance(payload, dict) else None
            if not isinstance(repo, dict) or repo.get("id") != row.repository_id or not valid_name(repo.get("full_name")):
                raise invalid_repository()
            session.get(tm.TeamSpace, row.space_id, with_for_update=True)
            row = session.get(Connection, connection_id, with_for_update=True, populate_existing=True)
            if row is None or row.updated_at != version:
                raise integration.not_found()
            event = request.headers.get("x-github-event")
            if event in ("ping", "pull_request") and row.status == "pending":
                row.status, row.updated_at = "connected", iso()
                integration._refresh_event(session, row.space_id)
            if repo["full_name"] != row.repository:
                row.repository, row.updated_at = repo["full_name"], iso()
                integration._refresh_event(session, row.space_id)
            number = payload.get("number")
            if event == "pull_request" and row.status == "connected" and type(number) is int and 0 < number <= 2**31 - 1:
                delivery = request.headers.get("x-github-delivery", "")
                if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", delivery):
                    raise TeamError("GitHub delivery ID is required", "team_github_bad_delivery", status=400)
                integration.retain_delivery(session, sha256_hex(f"{row.id}:{delivery}"), PULL_EVENT, {
                    "connection_id": row.id, "number": number, "repository": repo["full_name"],
                })
        return ok({"accepted": True})
