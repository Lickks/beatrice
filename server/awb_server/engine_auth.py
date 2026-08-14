"""Platform engine auth: gateway (lab) vs shared Claude subscription.

Mode is runtime-switchable from Admin Web. Subscription credentials use the
same claudeAiOauth shape as Claude Code (access + refresh + scopes).

Login and credential ownership are on the **AWB Server host** (same machine as
Claude Code / Claude SDK / cc-mgr) — not each operator's local Cindy desktop.
Children only receive CLAUDE_CODE_OAUTH_* access env (never the refresh token).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

log = logging.getLogger("awb.engine_auth")

MODE_GATEWAY = "gateway"
MODE_SUBSCRIPTION = "claude_subscription"
VALID_MODES = (MODE_GATEWAY, MODE_SUBSCRIPTION)

SETTING_MODE_KEY = "engine_auth.mode"

# Align with Cindy / Claude Code prod OAuth client.
CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
REFRESH_SKEW_MS = 5 * 60 * 1000
REFRESH_TIMEOUT_SEC = 10.0

# Static catalog for subscription mode (official Claude ids). Gateway mode still
# probes ANTHROPIC_BASE_URL/v1/models.
SUBSCRIPTION_MODELS: list[dict[str, Any]] = [
    {
        "id": "claude-opus-4-6",
        "name": "Claude Opus 4.6",
        "display_name": "Claude Opus 4.6",
        "context_window": 200_000,
        "mode": "chat",
    },
    {
        "id": "claude-sonnet-4-6",
        "name": "Claude Sonnet 4.6",
        "display_name": "Claude Sonnet 4.6",
        "context_window": 200_000,
        "mode": "chat",
    },
    {
        "id": "claude-sonnet-4-5",
        "name": "Claude Sonnet 4.5",
        "display_name": "Claude Sonnet 4.5",
        "context_window": 200_000,
        "mode": "chat",
    },
    {
        "id": "claude-haiku-4-5",
        "name": "Claude Haiku 4.5",
        "display_name": "Claude Haiku 4.5",
        "context_window": 200_000,
        "mode": "chat",
    },
]
SUBSCRIPTION_DEFAULT_MODEL = "claude-sonnet-4-5"

_lock = threading.RLock()
_store: Any = None
_data_dir: Path | None = None
_oauth_cache: dict[str, Any] | None = None


@dataclass
class EngineAuthStatus:
    mode: str
    ready: bool
    status: str
    gateway_base: str | None = None
    default_model: str | None = None
    subscription: dict[str, Any] = field(default_factory=dict)
    error: str | None = None

    def to_public(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "ready": self.ready,
            "status": self.status,
            "gateway_base": self.gateway_base,
            "default_model": self.default_model,
            "subscription": self.subscription,
            "error": self.error,
            "modes": list(VALID_MODES),
        }


def configure(*, store: Any, data_dir: Path) -> None:
    """Wire Store + data_dir once at process start."""
    global _store, _data_dir
    with _lock:
        _store = store
        _data_dir = Path(data_dir)
        _ensure_secrets_dir()


def _ensure_secrets_dir() -> Path:
    if _data_dir is None:
        raise RuntimeError("engine_auth not configured")
    d = _data_dir / "secrets"
    d.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(d, 0o700)
    except OSError:
        pass
    return d


def secrets_path() -> Path:
    return _ensure_secrets_dir() / "claude_subscription.json"


def claude_config_dirs() -> list[Path]:
    """Candidate Claude Code config dirs on the Server host (same machine as CLI/SDK).

    Order:
    1. CLAUDE_CONFIG_DIR (explicit)
    2. $HOME/.claude for current process (container often root → /root/.claude)
    3. Common service homes (/home/awb, /root) so login under either user is found
    """
    out: list[Path] = []
    seen: set[str] = set()

    def add(p: Path | None) -> None:
        if p is None:
            return
        try:
            key = str(p.resolve())
        except OSError:
            key = str(p)
        if key in seen:
            return
        seen.add(key)
        out.append(p)

    env_dir = (os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
    if env_dir:
        add(Path(env_dir))
    home = (os.environ.get("HOME") or "").strip()
    if home:
        add(Path(home) / ".claude")
    for base in ("/root", "/home/awb", "/home/claude"):
        add(Path(base) / ".claude")
    return out


def host_credentials_candidates() -> list[Path]:
    """Paths Claude Code may write after `claude auth login` on this host."""
    paths: list[Path] = []
    for d in claude_config_dirs():
        paths.append(d / ".credentials.json")
        paths.append(d / "credentials.json")
    return paths


def read_host_claude_oauth() -> tuple[dict[str, Any] | None, Path | None, str | None]:
    """Read claudeAiOauth from host Claude login store. No manual paste.

    Returns (oauth, path, error).
    """
    tried: list[str] = []
    for path in host_credentials_candidates():
        tried.append(str(path))
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8").strip()
            if not text:
                continue
            data = json.loads(text)
        except (OSError, json.JSONDecodeError) as e:
            log.warning("host claude credentials unreadable %s: %s", path, e)
            continue
        try:
            oauth = _normalize_oauth(data)
        except ValueError as e:
            log.warning("host claude credentials invalid %s: %s", path, e)
            continue
        return oauth, path, None
    return None, None, "no host Claude login found; tried: " + ", ".join(tried)


def sync_from_host_login(*, actor: str = "admin") -> dict[str, Any]:
    """Copy host Claude login (claudeAiOauth) into platform secret store."""
    oauth, path, err = read_host_claude_oauth()
    if not oauth:
        raise ValueError(err or "host Claude login not found")
    meta = save_oauth(oauth, actor=actor)
    meta["source"] = "host_claude_login"
    meta["host_path"] = str(path) if path else None
    return meta


def get_mode() -> str:
    raw = None
    if _store is not None:
        try:
            raw = _store.get_platform_setting(SETTING_MODE_KEY)
        except Exception as e:  # noqa: BLE001
            log.warning("read engine_auth.mode failed: %s", e)
    if isinstance(raw, dict):
        raw = raw.get("mode")
    mode = str(raw or MODE_GATEWAY).strip().lower()
    if mode not in VALID_MODES:
        return MODE_GATEWAY
    return mode


def set_mode(mode: str, *, actor: str = "admin") -> str:
    mode = str(mode or "").strip().lower()
    if mode not in VALID_MODES:
        raise ValueError(f"mode must be one of {VALID_MODES}")
    if _store is None:
        raise RuntimeError("engine_auth store not configured")
    _store.set_platform_setting(SETTING_MODE_KEY, {"mode": mode}, updated_by=actor)
    return mode


def _fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _normalize_oauth(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("oauth payload must be an object")
    # Accept desktop blob wrapper or bare claudeAiOauth.
    if "claudeAiOauth" in raw and isinstance(raw["claudeAiOauth"], dict):
        raw = raw["claudeAiOauth"]
    if "claude_ai_oauth" in raw and isinstance(raw["claude_ai_oauth"], dict):
        raw = raw["claude_ai_oauth"]

    def pick(*keys: str) -> Any:
        for k in keys:
            if k in raw and raw[k] is not None:
                return raw[k]
        return None

    access = pick("accessToken", "access_token", "token")
    if not isinstance(access, str) or not access.strip():
        raise ValueError("accessToken required")
    access = access.strip()
    refresh = pick("refreshToken", "refresh_token")
    if refresh is not None:
        refresh = str(refresh).strip() or None
    expires = pick("expiresAt", "expires_at", "expires_in")
    expires_at: int | None = None
    if isinstance(expires, (int, float)):
        # expires_in (seconds) vs expiresAt (ms epoch). Heuristic: < 10y seconds → in.
        n = int(expires)
        if n < 10_000_000_000:  # seconds or short lifetime
            # If looks like duration (< 30 days), treat as expires_in.
            if n < 30 * 24 * 3600:
                expires_at = int(time.time() * 1000) + n * 1000
            else:
                expires_at = n * 1000 if n < 10_000_000_000 else n
        else:
            expires_at = n
    scopes_raw = pick("scopes", "scope")
    scopes: list[str] = []
    if isinstance(scopes_raw, str):
        scopes = [s for s in scopes_raw.split(" ") if s]
    elif isinstance(scopes_raw, list):
        scopes = [str(s) for s in scopes_raw if str(s).strip()]
    sub_type = pick("subscriptionType", "subscription_type")
    rate = pick("rateLimitTier", "rate_limit_tier")
    return {
        "accessToken": access,
        "refreshToken": refresh,
        "expiresAt": expires_at,
        "scopes": scopes,
        "subscriptionType": str(sub_type) if sub_type else None,
        "rateLimitTier": str(rate) if rate else None,
    }


def load_oauth(*, refresh_if_needed: bool = True) -> dict[str, Any] | None:
    """Load platform subscription oauth.

    Resolution order:
    1. In-memory cache / data/secrets/claude_subscription.json (platform copy)
    2. Auto host Claude login: ~/.claude/.credentials.json (same machine as SDK)
    """
    global _oauth_cache
    with _lock:
        if _oauth_cache is not None:
            oauth = dict(_oauth_cache)
        else:
            path = secrets_path()
            oauth = None
            if path.is_file():
                try:
                    text = path.read_text(encoding="utf-8")
                    data = json.loads(text)
                    oauth = _normalize_oauth(data)
                    _oauth_cache = dict(oauth)
                except (OSError, json.JSONDecodeError, ValueError) as e:
                    log.warning("read subscription secret failed: %s", e)
                    oauth = None
            if oauth is None:
                # Auto-adopt host Claude CLI login — no Admin paste required.
                host_oauth, host_path, _err = read_host_claude_oauth()
                if host_oauth:
                    try:
                        save_oauth(host_oauth, actor="auto-host-sync")
                        oauth = dict(_oauth_cache or host_oauth)
                        log.info("auto-synced Claude login from %s", host_path)
                    except Exception as e:  # noqa: BLE001
                        log.warning("auto-sync host login failed: %s", e)
                        oauth = host_oauth
                        _oauth_cache = dict(host_oauth)
            if oauth is None:
                return None
        if refresh_if_needed:
            oauth = _maybe_refresh(oauth)
        return oauth


def save_oauth(raw: Any, *, actor: str = "admin") -> dict[str, Any]:
    global _oauth_cache
    oauth = _normalize_oauth(raw)
    path = secrets_path()
    payload = {
        "claudeAiOauth": oauth,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "updated_by": actor,
    }
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    tmp.replace(path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    with _lock:
        _oauth_cache = dict(oauth)
    return public_subscription_meta(oauth)


def clear_oauth(*, actor: str = "admin") -> None:
    global _oauth_cache
    path = secrets_path()
    try:
        if path.is_file():
            path.unlink()
    except OSError as e:
        log.warning("clear subscription secret failed: %s", e)
    with _lock:
        _oauth_cache = None
    _ = actor  # reserved for audit caller


def public_subscription_meta(oauth: dict[str, Any] | None) -> dict[str, Any]:
    if not oauth or not oauth.get("accessToken"):
        return {
            "configured": False,
            "has_refresh": False,
            "expires_at": None,
            "scopes": [],
            "subscription_type": None,
            "rate_limit_tier": None,
            "token_fingerprint": None,
        }
    return {
        "configured": True,
        "has_refresh": bool(oauth.get("refreshToken")),
        "expires_at": oauth.get("expiresAt"),
        "scopes": list(oauth.get("scopes") or []),
        "subscription_type": oauth.get("subscriptionType"),
        "rate_limit_tier": oauth.get("rateLimitTier"),
        "token_fingerprint": _fingerprint(str(oauth["accessToken"])),
    }


def oauth_spawn_env(oauth: dict[str, Any]) -> dict[str, str]:
    """Env for a child that must hold the access token in-process.

    Prefer :func:`oauth_proxy_child_env` under OS isolation so the real access
    never appears in operator environ. This helper remains for desktop/host
    paths and unit tests that intentionally inject access.
    """
    env: dict[str, str] = {"CLAUDE_CODE_OAUTH_TOKEN": str(oauth["accessToken"])}
    scopes = oauth.get("scopes") or []
    if isinstance(scopes, list) and scopes:
        env["CLAUDE_CODE_OAUTH_SCOPES"] = " ".join(str(s) for s in scopes if s)
    if oauth.get("subscriptionType"):
        env["CLAUDE_CODE_SUBSCRIPTION_TYPE"] = str(oauth["subscriptionType"])
    if oauth.get("rateLimitTier"):
        env["CLAUDE_CODE_RATE_LIMIT_TIER"] = str(oauth["rateLimitTier"])
    return env


def oauth_proxy_child_meta(oauth: dict[str, Any] | None = None) -> dict[str, str]:
    """Non-secret subscription metadata safe to put in operator child env.

    Does **not** include access or refresh. Used with the local auth proxy so
    Claude Code takes the API-key path (dummy key + local BASE_URL) instead of
    embedding CLAUDE_CODE_OAUTH_TOKEN in the child process.
    """
    oauth = oauth if oauth is not None else load_oauth(refresh_if_needed=True)
    env: dict[str, str] = {}
    if not oauth:
        return env
    scopes = oauth.get("scopes") or []
    if isinstance(scopes, list) and scopes:
        env["CLAUDE_CODE_OAUTH_SCOPES"] = " ".join(str(s) for s in scopes if s)
    if oauth.get("subscriptionType"):
        env["CLAUDE_CODE_SUBSCRIPTION_TYPE"] = str(oauth["subscriptionType"])
    if oauth.get("rateLimitTier"):
        env["CLAUDE_CODE_RATE_LIMIT_TIER"] = str(oauth["rateLimitTier"])
    return env


def _maybe_refresh(oauth: dict[str, Any]) -> dict[str, Any]:
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return oauth
    now_ms = int(time.time() * 1000)
    if expires_at - now_ms > REFRESH_SKEW_MS:
        return oauth
    refresh = oauth.get("refreshToken")
    if not refresh:
        return oauth
    next_oauth = _request_refresh(oauth)
    if next_oauth is None:
        return oauth
    try:
        save_oauth(next_oauth, actor="system-refresh")
    except Exception as e:  # noqa: BLE001
        log.warning("persist refreshed oauth failed: %s", e)
        return next_oauth
    return next_oauth


def _request_refresh(current: dict[str, Any]) -> dict[str, Any] | None:
    refresh = current.get("refreshToken")
    if not refresh:
        return None
    scopes = current.get("scopes") or []
    body: dict[str, Any] = {
        "grant_type": "refresh_token",
        "refresh_token": refresh,
        "client_id": CLAUDE_OAUTH_CLIENT_ID,
    }
    if scopes:
        body["scope"] = " ".join(str(s) for s in scopes if s)
    req = urllib.request.Request(
        CLAUDE_OAUTH_TOKEN_URL,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=REFRESH_TIMEOUT_SEC) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        log.warning("claude oauth refresh HTTP %s", e.code)
        return None
    except Exception as e:  # noqa: BLE001
        log.warning("claude oauth refresh failed: %s", e)
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    access = data.get("access_token")
    if not isinstance(access, str) or not access.strip():
        return None
    next_oauth = dict(current)
    next_oauth["accessToken"] = access.strip()
    if data.get("refresh_token"):
        next_oauth["refreshToken"] = str(data["refresh_token"])
    if isinstance(data.get("expires_in"), (int, float)):
        next_oauth["expiresAt"] = int(time.time() * 1000) + int(data["expires_in"]) * 1000
    if isinstance(data.get("scope"), str) and data["scope"].strip():
        next_oauth["scopes"] = [s for s in data["scope"].split(" ") if s]
    return next_oauth


def status() -> EngineAuthStatus:
    mode = get_mode()
    gateway_base = (os.environ.get("ANTHROPIC_BASE_URL") or "").strip().rstrip("/") or None
    if mode == MODE_GATEWAY:
        key = (
            os.environ.get("ANTHROPIC_API_KEY")
            or os.environ.get("ANTHROPIC_AUTH_TOKEN")
            or ""
        ).strip()
        default_model = (
            os.environ.get("ANTHROPIC_MODEL")
            or os.environ.get("AWB_CLAUDE_MODEL")
            or "deepseek-v4-flash"
        ).strip()
        if not gateway_base:
            return EngineAuthStatus(
                mode=mode,
                ready=False,
                status="missing_gateway_base",
                gateway_base=None,
                default_model=default_model,
                error="ANTHROPIC_BASE_URL not set",
            )
        if not key:
            return EngineAuthStatus(
                mode=mode,
                ready=False,
                status="missing_gateway_key",
                gateway_base=gateway_base,
                default_model=default_model,
                error="ANTHROPIC_API_KEY not set",
            )
        return EngineAuthStatus(
            mode=mode,
            ready=True,
            status="ready",
            gateway_base=gateway_base,
            default_model=default_model,
        )

    oauth = load_oauth(refresh_if_needed=True)
    meta = public_subscription_meta(oauth)
    host_oauth, host_path, host_err = read_host_claude_oauth()
    meta["host_login_available"] = bool(host_oauth)
    meta["host_path"] = str(host_path) if host_path else None
    if secrets_path().is_file() and meta.get("configured"):
        meta["source"] = "platform_secret"
    elif host_oauth:
        meta["source"] = "host_claude_login"
    else:
        meta["source"] = None
    meta["host_candidates"] = [str(p) for p in host_credentials_candidates()[:6]]
    default_model = (
        os.environ.get("AWB_CLAUDE_SUBSCRIPTION_MODEL")
        or os.environ.get("ANTHROPIC_MODEL")
        or SUBSCRIPTION_DEFAULT_MODEL
    ).strip() or SUBSCRIPTION_DEFAULT_MODEL
    if not meta["configured"]:
        return EngineAuthStatus(
            mode=mode,
            ready=False,
            status="missing_credentials",
            gateway_base=None,
            default_model=default_model,
            subscription=meta,
            error=(
                "Server 主机尚未 Claude 订阅登录。"
                "在容器/主机执行 claude 登录后点「同步本机登录」，或等待自动同步。"
                + (f" ({host_err})" if host_err else "")
            ),
        )
    return EngineAuthStatus(
        mode=mode,
        ready=True,
        status="ready",
        gateway_base=None,
        default_model=default_model,
        subscription=meta,
    )


def finalize_child_env(env: dict[str, str]) -> dict[str, str]:
    """Adjust child env for the active engine auth mode.

    Gateway: leave ANTHROPIC_* (possibly proxy-rewritten) alone; strip OAuth leftovers.

    Subscription (preferred under isolation):
      - Do **not** inject real CLAUDE_CODE_OAUTH_TOKEN into the child.
      - Point ANTHROPIC_BASE_URL at the local auth proxy + dummy API key
        (already applied by isolation.build_child_env when proxy is registered).
      - Only non-secret subscription metadata may enter the child env.
      - Real OAuth access is injected by the supervisor proxy on outbound requests.

    Subscription fallback (no proxy registered): inject access-only env as before
    so non-isolated / dev hosts still work (access remains visible to the child).
    """
    mode = get_mode()
    if mode != MODE_SUBSCRIPTION:
        # Ensure leftover OAuth tokens from a previous mode do not stick around
        # if present in allowlist/extra by accident.
        for k in (
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_SCOPES",
            "CLAUDE_CODE_SUBSCRIPTION_TYPE",
            "CLAUDE_CODE_RATE_LIMIT_TIER",
        ):
            env.pop(k, None)
        return env

    oauth = load_oauth(refresh_if_needed=True)
    # Never leave a stale real access token from a previous injection.
    env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)

    from .gateway_proxy import OPERATOR_DUMMY_TOKEN

    proxy = None
    try:
        from .isolation import get_gateway_proxy as _get_proxy

        proxy = _get_proxy()
    except Exception:  # noqa: BLE001
        proxy = None

    use_proxy = proxy is not None and getattr(proxy, "purpose", "") == "subscription"

    if use_proxy:
        # Isolation already applied child_env_overrides (local BASE_URL + dummy).
        # Keep model routing; drop any real gateway secrets; no OAuth access env.
        model_keep = {
            k: v
            for k, v in list(env.items())
            if k == "ANTHROPIC_MODEL" or k.startswith("ANTHROPIC_DEFAULT_")
        }
        for k in list(env.keys()):
            if k.startswith("ANTHROPIC_"):
                del env[k]
        env.update(proxy.child_env_overrides())
        env.update(model_keep)
        if oauth:
            env.update(oauth_proxy_child_meta(oauth))
            env.setdefault(
                "ANTHROPIC_MODEL",
                (
                    os.environ.get("AWB_CLAUDE_SUBSCRIPTION_MODEL")
                    or SUBSCRIPTION_DEFAULT_MODEL
                ),
            )
        else:
            for k in (
                "CLAUDE_CODE_OAUTH_SCOPES",
                "CLAUDE_CODE_SUBSCRIPTION_TYPE",
                "CLAUDE_CODE_RATE_LIMIT_TIER",
            ):
                env.pop(k, None)
        env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        # Belt: dummy must be what children see.
        env["ANTHROPIC_API_KEY"] = OPERATOR_DUMMY_TOKEN
        env["ANTHROPIC_AUTH_TOKEN"] = OPERATOR_DUMMY_TOKEN
        return env

    # Fallback: no subscription proxy — inject access (legacy / dev). Access is
    # visible to the operator process; refresh still never leaves the platform.
    for k in list(env.keys()):
        if k.startswith("ANTHROPIC_"):
            if k in ("ANTHROPIC_MODEL",) or k.startswith("ANTHROPIC_DEFAULT_"):
                continue
            del env[k]
    if oauth:
        env.update(oauth_spawn_env(oauth))
        env.setdefault(
            "ANTHROPIC_MODEL",
            (
                os.environ.get("AWB_CLAUDE_SUBSCRIPTION_MODEL")
                or SUBSCRIPTION_DEFAULT_MODEL
            ),
        )
    else:
        for k in (
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_SCOPES",
            "CLAUDE_CODE_SUBSCRIPTION_TYPE",
            "CLAUDE_CODE_RATE_LIMIT_TIER",
        ):
            env.pop(k, None)
    return env


def subscription_model_catalog() -> tuple[list[dict[str, Any]], str]:
    default_id = (
        os.environ.get("AWB_CLAUDE_SUBSCRIPTION_MODEL")
        or SUBSCRIPTION_DEFAULT_MODEL
    ).strip() or SUBSCRIPTION_DEFAULT_MODEL
    models = [dict(m) for m in SUBSCRIPTION_MODELS]
    ids = {m["id"] for m in models}
    if default_id not in ids:
        models.insert(
            0,
            {
                "id": default_id,
                "name": default_id,
                "display_name": default_id,
                "context_window": 200_000,
                "mode": "chat",
            },
        )
    else:
        models.sort(key=lambda m: (0 if m["id"] == default_id else 1, m["id"]))
    return models, default_id
