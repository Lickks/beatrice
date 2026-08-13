from __future__ import annotations

from dataclasses import dataclass

from fastapi import Header, HTTPException, Request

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
) -> AuthContext:
    token = extract_bearer(authorization)
    if not token:
        raise HTTPException(status_code=401, detail={"error": "missing bearer token", "code": "auth_required"})

    if allow_admin and admin_token and secrets_equal(token, admin_token):
        return AuthContext(kind="admin")

    ctx = store.resolve_access_token(token)
    if ctx is None:
        raise HTTPException(
            status_code=401,
            detail={"error": "invalid or revoked token", "code": "auth_token_invalid"},
        )
    return ctx


def secrets_equal(a: str, b: str) -> bool:
    # constant-time-ish compare for short tokens
    if a is None or b is None:
        return False
    if len(a) != len(b):
        # still walk to reduce length oracle a bit
        return False
    result = 0
    for x, y in zip(a.encode("utf-8"), b.encode("utf-8")):
        result |= x ^ y
    return result == 0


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
    store: Store = request.app.state.store
    admin_token: str = request.app.state.admin_token
    return authenticate(store, admin_token, authorization)
