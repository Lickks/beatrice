from __future__ import annotations

import hmac
from dataclasses import dataclass

from typing import Callable

from fastapi import Header, HTTPException, Request

from .node_tokens import NodeTokenError, NodeTokenVerifier
from .store import AuthContext, Store


@dataclass
class RequestAuth:
    ctx: AuthContext


def extract_bearer(authorization: str | None) -> str | None:
    if not authorization:
        return None
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


def authenticate(
    store: Store,
    admin_token: str,
    authorization: str | None,
    *,
    allow_admin: bool = True,
    node_id: str | None = None,
    node_token_verifier: NodeTokenVerifier | None = None,
    projection_revision: Callable[[str], int | None] | None = None,
    allow_legacy_tokens: bool = True,
) -> AuthContext:
    token = extract_bearer(authorization)
    if not token:
        raise HTTPException(status_code=401, detail={"error": "missing bearer token", "code": "auth_required"})

    if allow_admin and admin_token and secrets_equal(token, admin_token):
        return AuthContext(kind="admin")

    if node_id and node_token_verifier is not None:
        try:
            claims = node_token_verifier.verify_access_token(token, node_id=node_id)
        except NodeTokenError:
            claims = None
        if claims is not None:
            user_id = str(claims["sub"])
            if projection_revision is not None:
                revision = projection_revision(user_id)
                if revision is None or revision != int(claims["assignment_revision"]):
                    raise HTTPException(
                        status_code=401,
                        detail={"error": "user assignment changed", "code": "auth_assignment_stale"},
                    )
            operator = store.get_operator(user_id) or store.get_operator_by_name(user_id)
            if operator is None or not operator.active:
                raise HTTPException(
                    status_code=401,
                    detail={"error": "user projection unavailable", "code": "auth_user_unavailable"},
                )
            return AuthContext(kind="operator", operator=operator)

    if not allow_legacy_tokens:
        raise HTTPException(
            status_code=401,
            detail={"error": "invalid node access token", "code": "auth_token_invalid"},
        )
    ctx = store.resolve_access_token(token)
    if ctx is None:
        raise HTTPException(
            status_code=401,
            detail={"error": "invalid or revoked token", "code": "auth_token_invalid"},
        )
    return ctx


def secrets_equal(a: str, b: str) -> bool:
    if a is None or b is None:
        return False
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def require_operator(ctx: AuthContext) -> AuthContext:
    if ctx.kind != "operator" or ctx.operator is None:
        raise HTTPException(
            status_code=403,
            detail={"error": "operator access token required", "code": "auth_operator_required"},
        )
    return ctx


def require_admin(ctx: AuthContext) -> AuthContext:
    if ctx.kind != "admin":
        raise HTTPException(
            status_code=403,
            detail={"error": "admin token required", "code": "auth_admin_required"},
        )
    return ctx


async def auth_dependency(request: Request, authorization: str | None = Header(default=None)) -> AuthContext:
    return authenticate(
        request.app.state.store,
        request.app.state.admin_token,
        authorization,
        allow_admin=request.app.state.role != "execution-node",
        node_id=getattr(request.app.state, "node_id", None),
        node_token_verifier=getattr(request.app.state, "node_token_verifier", None),
    )
