"""One-shot text completion for desktop features that are not a chat turn.

The desktop has no model credentials in AWB mode — chat runs through cc-mgr on
this Server. Small assistive features (提交信息生成, and later smart session
titles) still need a single model call, so they come through here.

Deliberately narrow: one text prompt in, one text answer out. No tools, no
streaming, no conversation state, no system prompt injection. Everything is
capped (prompt size, max_tokens, output length, timeout) and rate limited on a
bucket of its own so it can never become a general-purpose model proxy.

Token usage is recorded against the operator (``source="oneshot"``) so this
spend shows up in the same place as cc-mgr turns.

The auth branch mirrors ``model_connection_test`` — subscription OAuth or the
platform gateway key, both speaking the Anthropic Messages API.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any

from . import engine_auth
from . import models as modelsmod
from . import platform_settings as platset
from .rate_limit import RateLimiter
from .store import Operator, Store

MAX_PROMPT_CHARS = 24_000
MAX_OUTPUT_CHARS = 4_000
DEFAULT_MAX_TOKENS = 256
MAX_MAX_TOKENS = 1_024
TIMEOUT_SEC = 30.0
MAX_RESPONSE_BYTES = 1_048_576

#: Own bucket: assistive calls must not eat the shared per-operator RPC budget,
#: and a stuck client must not be able to burn model spend.
#:
#: Sized for the real trigger pattern: one call per new task (title), plus
#: pinned-card summaries and the occasional /help or hook script. A burst of
#: task creation must not start losing titles, so the ceiling sits well above
#: normal use and only catches a client stuck in a loop.
#:
#: Env-tunable because this ships as a container image: adjusting a constant
#: would need a new build, an env change only needs a restart.
DEFAULT_RATE_LIMIT_PER_MIN = 60


def _rate_limit_per_min() -> int:
    raw = (os.environ.get("AWB_ONESHOT_RATE_LIMIT_PER_MIN") or "").strip()
    if not raw:
        return DEFAULT_RATE_LIMIT_PER_MIN
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_RATE_LIMIT_PER_MIN
    return value if value > 0 else DEFAULT_RATE_LIMIT_PER_MIN


_limiter = RateLimiter(max_calls=_rate_limit_per_min(), window_sec=60.0)


class OneShotError(Exception):
    def __init__(self, message: str, code: str = "oneshot_failed", http_status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.http_status = http_status


def _catalog() -> tuple[list[dict[str, Any]], str]:
    payload = modelsmod.list_models()
    models = payload.get("models") or []
    default_id = str(payload.get("default_model") or "").strip()
    return [m for m in models if isinstance(m, dict)], default_id


def resolve_model(requested: str | None) -> str:
    """Requested model must be in the catalog; otherwise pick the cheapest one.

    "Cheapest" reuses the catalog's own lite-model pattern (flash / lite / mini /
    haiku / nano) and falls back to the platform default.
    """
    models, default_id = _catalog()
    ids = [str(m.get("id") or "") for m in models]
    ids = [i for i in ids if i]
    wanted = (requested or "").strip()
    if wanted:
        if wanted not in ids:
            raise OneShotError(f"model {wanted} is not in the current catalog", "model_not_found", 404)
        return wanted
    for model_id in ids:
        if modelsmod.is_lite_model(model_id):
            return model_id
    if default_id:
        return default_id
    if ids:
        return ids[0]
    raise OneShotError("no model available", "model_not_found", 404)


def _messages_target() -> tuple[str, dict[str, str]]:
    """Endpoint + headers for the platform's current auth mode."""
    mode = engine_auth.get_mode()
    if mode == engine_auth.MODE_SUBSCRIPTION:
        try:
            oauth = engine_auth.load_oauth(refresh_if_needed=True)
        except Exception as exc:  # noqa: BLE001 —— 凭证读取失败一律当作不可用
            raise OneShotError(f"subscription auth unavailable: {exc}", "auth_invalid", 503) from exc
        token = str((oauth or {}).get("accessToken") or "").strip()
        if not token:
            raise OneShotError("subscription OAuth access token unavailable", "auth_invalid", 503)
        return (
            f"{engine_auth.ANTHROPIC_API_BASE}/v1/messages",
            {
                "Accept": "application/json",
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
                "anthropic-version": engine_auth.ANTHROPIC_VERSION,
                "anthropic-beta": engine_auth.ANTHROPIC_OAUTH_BETA,
            },
        )

    base = platset.gateway_base()
    key = platset.gateway_api_key()
    if not base:
        raise OneShotError("gateway base URL unavailable", "upstream_unreachable", 503)
    if not key:
        raise OneShotError("gateway API key unavailable", "auth_invalid", 503)
    return (
        base.rstrip("/") + "/v1/messages",
        {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {key}",
            "x-api-key": key,
            "anthropic-version": engine_auth.ANTHROPIC_VERSION,
        },
    )


def _extract_text(payload: Any) -> str:
    if not isinstance(payload, dict):
        return ""
    parts: list[str] = []
    for block in payload.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text") or ""))
    return "".join(parts).strip()


def _clamp_max_tokens(value: Any) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return DEFAULT_MAX_TOKENS
    return max(1, min(MAX_MAX_TOKENS, n))


def _record_usage(store: Store, operator: Operator, model: str, payload: Any) -> None:
    usage = payload.get("usage") if isinstance(payload, dict) else None
    if not isinstance(usage, dict):
        return
    try:
        store.record_usage(
            operator,
            input_tokens=int(usage.get("input_tokens") or 0),
            output_tokens=int(usage.get("output_tokens") or 0),
            cache_read_tokens=int(usage.get("cache_read_input_tokens") or 0),
            cache_creation_tokens=int(usage.get("cache_creation_input_tokens") or 0),
            model=model,
            source="oneshot",
        )
    except Exception:  # noqa: BLE001 —— 记账失败不该让功能本身失败
        pass


def run_oneshot(
    store: Store,
    operator: Operator,
    *,
    prompt: Any,
    model: Any = None,
    max_tokens: Any = None,
) -> dict[str, Any]:
    """Single text completion. Raises OneShotError; never returns partial state."""
    if not isinstance(prompt, str) or not prompt.strip():
        raise OneShotError("prompt required", "bad_params")
    if len(prompt) > MAX_PROMPT_CHARS:
        raise OneShotError(f"prompt exceeds {MAX_PROMPT_CHARS} characters", "bad_params")
    if not _limiter.allow(f"oneshot:{operator.id}"):
        raise OneShotError("one-shot rate limit exceeded", "rate_limited", 429)

    request_model = resolve_model(None if model is None else str(model))
    url, headers = _messages_target()
    body = json.dumps(
        {
            "model": request_model,
            "max_tokens": _clamp_max_tokens(max_tokens),
            "messages": [{"role": "user", "content": prompt}],
        },
        separators=(",", ":"),
    ).encode("utf-8")

    started = time.monotonic()
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SEC) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        raise OneShotError(
            f"model request failed with status {status}",
            "auth_invalid" if status in (401, 403) else "upstream_failed",
            502,
        ) from exc
    except Exception as exc:  # noqa: BLE001 —— 网络/超时统一按上游不可用
        raise OneShotError("model request failed", "upstream_unreachable", 502) from exc

    if len(raw) > MAX_RESPONSE_BYTES:
        raise OneShotError("model response too large", "upstream_failed", 502)
    try:
        payload = json.loads(raw.decode("utf-8", errors="replace"))
    except ValueError as exc:
        raise OneShotError("model returned invalid JSON", "upstream_failed", 502) from exc

    text = _extract_text(payload)
    if not text:
        raise OneShotError("model returned an empty response", "upstream_failed", 502)
    _record_usage(store, operator, request_model, payload)
    return {
        "text": text[:MAX_OUTPUT_CHARS],
        "model": request_model,
        "elapsedMs": int((time.monotonic() - started) * 1000),
    }
