"""Gateway model discovery for AWB Server.

Fetches OpenAI-compatible ``/v1/models`` from ANTHROPIC_BASE_URL (lab gateway)
and falls back to configured ANTHROPIC_MODEL when the probe fails.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urljoin


CLAUDE_PERMISSION_MODES: list[dict[str, str]] = [
    {
        "id": "ask",
        "display_name": "Ask permissions",
        "description": "Always ask before making changes",
    },
    {
        "id": "acceptEdits",
        "display_name": "Auto accept edits",
        "description": "Automatically accept all file edits",
    },
    {
        "id": "auto",
        "display_name": "Auto",
        "description": "Auto-approve safe in-workspace actions; ask before out-of-workspace or risky ones",
    },
    {
        "id": "bypassPermissions",
        "display_name": "Bypass permissions",
        "description": "Accepts all permissions",
    },
]

CLAUDE_EFFORTS: list[dict[str, str]] = [
    {"id": "low", "display_name": "Low"},
    {"id": "medium", "display_name": "Medium"},
    {"id": "high", "display_name": "High"},
]


def _gateway_base() -> str:
    from . import platform_settings as ps

    return ps.gateway_base()


def _gateway_key() -> str:
    from . import platform_settings as ps

    return ps.gateway_api_key()


def _resolve_absolute(env_name: str, default: str) -> str | None:
    """Resolve a (possibly bare) command name to its absolute path.

    The desktop's AWB remoteCcQueryFactory forwards this as
    pathToClaudeCodeExecutable; the SDK requires an absolute path (it rejects a
    bare command name). Falls back to shutil.which() when the value is not
    already absolute.
    """
    import shutil

    raw = (os.environ.get(env_name) or "").strip() or default
    if not raw:
        return None
    if os.path.isabs(raw):
        return raw
    resolved = shutil.which(raw)
    return resolved or None


def _upload_max_bytes() -> int:
    """Admin-configurable upload cap; falls back to 500MB."""
    from . import platform_settings as ps

    return ps.upload_max_bytes()


def _default_model_id() -> str:
    from . import platform_settings as ps

    return ps.gateway_default_model() or "deepseek-v4-flash"


# Known context windows for models the gateway does NOT report (its /v1/models
# probe has no context_window / max_model_len field). The desktop catalog and
# the context ring take this as authoritative. Operator-configured truth.
KNOWN_CONTEXT_WINDOWS: dict[str, int] = {
    "deepseek-v4-flash": 1_000_000,
    "claude-opus-4-6": 200_000,
    "claude-sonnet-4-6": 200_000,
    "claude-sonnet-4-5": 200_000,
    "claude-haiku-4-5": 200_000,
}

DEFAULT_CONTEXT_WINDOW = 128_000


def _known_context_window(model_id: str) -> int | None:
    return KNOWN_CONTEXT_WINDOWS.get(model_id)


def _override_for(model_id: str) -> dict[str, Any] | None:
    """Admin-configured override entry for a model id, if any."""
    from . import platform_settings as ps

    return ps.model_overrides().get(model_id)


def _effective_context_window(model_id: str, reported: Any = None) -> int:
    """Resolve context window: admin override > gateway-reported > known > default."""
    override = _override_for(model_id)
    if override and override.get("context_window"):
        return int(override["context_window"])
    if reported is not None:
        try:
            ctx = int(reported)
            if ctx > 0:
                return ctx
        except (TypeError, ValueError):
            pass
    return _known_context_window(model_id) or DEFAULT_CONTEXT_WINDOW


def _effective_display_name(model_id: str, reported: str | None) -> str:
    override = _override_for(model_id)
    if override and override.get("display_name"):
        return str(override["display_name"])
    return reported or model_id


def resolved_context_window(model_id: str) -> int | None:
    """Context window authoritative for Claude Code runtime (`[1m]` suffix math).

    Admin override wins; otherwise the known-window table. The gateway-reported
    window is intentionally NOT consulted here: runtime lookup must be cheap and
    deterministic (no /v1/models probe), and matches pre-override behavior.
    """
    override = _override_for(model_id)
    if override and override.get("context_window"):
        return int(override["context_window"])
    return _known_context_window(model_id)


def _normalize_model_entry(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, str):
        mid = raw.strip()
        if not mid:
            return None
        return {
            "id": mid,
            "name": _effective_display_name(mid, mid),
            "display_name": _effective_display_name(mid, mid),
            "context_window": _effective_context_window(mid),
            "mode": "chat",
            "override": bool(_override_for(mid)),
        }
    if not isinstance(raw, dict):
        return None
    mid = str(raw.get("id") or raw.get("model") or raw.get("name") or "").strip()
    if not mid:
        return None
    name = str(raw.get("name") or raw.get("display_name") or mid).strip() or mid
    ctx = raw.get("context_window") or raw.get("context_length") or raw.get("max_model_len")
    try:
        # Prefer the admin override, then the gateway-reported window, then the
        # known-window table, then the default.
        context_window = _effective_context_window(mid, ctx)
    except (TypeError, ValueError):
        context_window = _effective_context_window(mid)
    if context_window <= 0:
        context_window = _effective_context_window(mid)
    mode = str(raw.get("mode") or raw.get("type") or "chat").strip() or "chat"
    return {
        "id": mid,
        "name": _effective_display_name(mid, name),
        "display_name": _effective_display_name(mid, name),
        "context_window": context_window,
        "mode": mode,
        "override": bool(_override_for(mid)),
    }


def _fetch_gateway_models(timeout_sec: float = 5.0) -> tuple[list[dict[str, Any]], str | None]:
    base = _gateway_base()
    if not base:
        return [], "ANTHROPIC_BASE_URL not set"
    url = urljoin(base + "/", "v1/models")
    headers = {"Accept": "application/json"}
    key = _gateway_key()
    if key:
        headers["Authorization"] = f"Bearer {key}"
        headers["x-api-key"] = key
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return [], f"gateway HTTP {e.code}"
    except Exception as e:  # noqa: BLE001 — probe must never crash RPC
        return [], f"gateway probe failed: {e}"
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        return [], "gateway returned non-JSON"
    items: list[Any]
    if isinstance(payload, dict):
        data = payload.get("data")
        if isinstance(data, list):
            items = data
        elif isinstance(payload.get("models"), list):
            items = payload["models"]
        else:
            items = []
    elif isinstance(payload, list):
        items = payload
    else:
        items = []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items:
        entry = _normalize_model_entry(raw)
        if not entry or entry["id"] in seen:
            continue
        seen.add(entry["id"])
        out.append(entry)
    return out, None


def _manual_override_models() -> list[dict[str, Any]]:
    """Entries for admin-configured models the gateway does NOT report."""
    from . import platform_settings as ps

    overrides = ps.model_overrides()
    out: list[dict[str, Any]] = []
    for mid, ov in overrides.items():
        display = _effective_display_name(mid, None)
        out.append(
            {
                "id": mid,
                "name": display,
                "display_name": display,
                "context_window": ov.get("context_window")
                or _known_context_window(mid)
                or DEFAULT_CONTEXT_WINDOW,
                "mode": "chat",
                "override": True,
            }
        )
    return out


def list_models() -> dict[str, Any]:
    """RPC/HTTP payload: models + default + source.

    Branch on platform engine_auth mode:
    - gateway: probe ANTHROPIC_BASE_URL/v1/models (lab)
    - claude_subscription: official api.anthropic.com/v1/models (static fallback)
    """
    from . import engine_auth

    mode = engine_auth.get_mode()
    if mode == engine_auth.MODE_SUBSCRIPTION:
        models, default_id = engine_auth.subscription_model_catalog()
        meta = engine_auth.subscription_catalog_meta()
        st = engine_auth.status()
        return {
            "models": models,
            "default_model": default_id,
            "source": meta.get("source") or ("subscription" if st.ready else "subscription-unconfigured"),
            "gateway_base": None,
            "error": st.error,
            "permission_modes": CLAUDE_PERMISSION_MODES,
            "effort_levels": CLAUDE_EFFORTS,
            "engine": "claude",
            "auth_mode": mode,
        }

    default_id = _default_model_id()
    models, err = _fetch_gateway_models()
    source = "gateway"
    if not models:
        models = [
            {
                "id": default_id,
                "name": default_id,
                "display_name": default_id,
                "context_window": _known_context_window(default_id) or DEFAULT_CONTEXT_WINDOW,
                "mode": "chat",
                "override": bool(_override_for(default_id)),
            }
        ]
        source = "fallback"
    # Ensure default is present and first when possible.
    ids = {m["id"] for m in models}
    if default_id not in ids:
        models.insert(
            0,
            {
                "id": default_id,
                "name": default_id,
                "display_name": default_id,
                "context_window": _known_context_window(default_id) or DEFAULT_CONTEXT_WINDOW,
                "mode": "chat",
                "override": bool(_override_for(default_id)),
            },
        )
        ids.add(default_id)
    # Admin-configured models the gateway does not report join the catalog too.
    for entry in _manual_override_models():
        if entry["id"] not in ids:
            models.append(entry)
            ids.add(entry["id"])
    # Manual overrides must win over the gateway's own context_window / display_name.
    for entry in models:
        ov = _override_for(entry["id"])
        if not ov:
            continue
        if ov.get("context_window"):
            entry["context_window"] = int(ov["context_window"])
        if ov.get("display_name"):
            entry["display_name"] = str(ov["display_name"])
            entry["name"] = str(ov["display_name"])
        entry["override"] = True
    models.sort(key=lambda m: (0 if m["id"] == default_id else 1, m["id"]))
    return {
        "models": models,
        "default_model": default_id,
        "source": source,
        "gateway_base": _gateway_base() or None,
        "error": err,
        "permission_modes": CLAUDE_PERMISSION_MODES,
        "effort_levels": CLAUDE_EFFORTS,
        "engine": "claude",
        "auth_mode": mode,
    }


def agent_capabilities(agent: str = "claude-code") -> dict[str, Any]:
    """Claude-oriented capabilities for desktop PermissionSelector / ModelSelector."""
    catalog = list_models()
    available = [
        {
            "id": m["id"],
            "displayName": m.get("display_name") or m["name"],
            "contextWindow": int(m.get("context_window") or 128_000),
            "efforts": ["low", "medium", "high"],
            "defaultEffort": "medium",
            "mode": m.get("mode") or "chat",
            "group": "china" if "deepseek" in m["id"].lower() else "ungrouped",
            "supportsFastMode": False,
        }
        for m in catalog["models"]
    ]
    return {
        "agent": agent,
        "availableModels": available,
        "hasFastMode": False,
        "effortLevels": [
            {"id": e["id"], "displayName": e["display_name"]} for e in CLAUDE_EFFORTS
        ],
        "permissionModes": [
            {
                "id": p["id"],
                "displayName": p["display_name"],
                "description": p.get("description"),
            }
            for p in CLAUDE_PERMISSION_MODES
        ],
        "defaultModel": catalog["default_model"],
        "source": catalog["source"],
        "gateway_base": catalog.get("gateway_base"),
        "error": catalog.get("error"),
        # Path of the `claude` shim inside the AWB Server container. The desktop's
        # AWB remoteCcQueryFactory passes it to the cc-mgr daemon as
        # pathToClaudeCodeExecutable (bundled SDK can't self-locate its native
        # CLI on a different platform). Always absolute: the SDK rejects a bare
        # command name. AWB_CLAUDE_BIN may be a bare name (entrypoint default
        # "claude"), so resolve it via which().
        "claude_bin": (
            _resolve_absolute("AWB_CLAUDE_BIN", "claude") or "/usr/bin/claude"
        ),
        # Admin-configurable single-file/archive upload cap (bytes). The desktop
        # packs local folders into a zip and enforces this cap before upload.
        "upload_max_bytes": _upload_max_bytes(),
        # AWB does not support session agent switch yet. Plan mode is supported as a
        # one-shot turn permission override (`permission-mode=plan` on turn_start).
        "supportsSessionAgentSwitch": False,
        "supportsSessionAgentSwitchCas": False,
        "planMode": {"supported": True},
        "fork": {"supported": False, "reason": "not-implemented"},
        "rewind": {"supported": False, "reason": "not-implemented"},
        # Manual compact is supported when the AWB session has a real Claude
        # resume_id (session continuity). Desktop gates the button on this flag
        # and calls session_compact RPC rather than sending a bare /compact turn
        # into a possibly-new empty CLI session.
        "manualCompact": {"supported": True},
    }
