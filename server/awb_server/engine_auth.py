"""Platform engine auth: gateway (lab) vs shared Claude subscription.

Mode is runtime-switchable from Admin Web. Subscription credentials use the
same claudeAiOauth shape as Claude Code (access + refresh + scopes).

Login and credential ownership are on the **Execution Node process filesystem**
(the container's `/root/.claude` after mounting the Docker host login directory).
This is not the operator laptop, and not an unmounted Docker-host home path.

Gateway children talk to the lab key via the local gateway proxy.
Subscription children receive CLAUDE_CODE_OAUTH_* access env (never the
refresh token) and talk to api.anthropic.com directly — no local/lab proxy.

Access-token lifetime is owned here, matching Cindy's host refresher:
spawn injects the current access token without waiting; mid-turn 401s call
``refresh_access_token(stale_token=...)`` on loopback and retry the same turn.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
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
PROACTIVE_MIN_DELAY_SEC = 30.0

ANTHROPIC_API_BASE = "https://api.anthropic.com"
ANTHROPIC_VERSION = "2023-06-01"
ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20"
CATALOG_TTL_SEC = 300.0

# Fallback only when official /v1/models is unreachable or OAuth is missing.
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
_catalog_cache: list[dict[str, Any]] | None = None
_catalog_cache_at: float = 0.0
_catalog_cache_source: str = "static"
_catalog_last_source: str = "static"
_catalog_last_error: str | None = None
_proactive_timer: threading.Timer | None = None
_refresh_inflight = False
_refresh_cond = threading.Condition(_lock)
_refresh_secret: str | None = None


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
    _cancel_proactive_renewal()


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
    """Candidate Claude Code config dirs inside this Node process filesystem.

    Docker production logs in on the physical host, then bind-mounts that
    whole ``~/.claude`` directory into the container (typically
    ``/root/.claude``). Scanning never walks the Docker host home unless it
    is mounted here.

    Order:
    1. CLAUDE_CONFIG_DIR (explicit)
    2. $HOME/.claude for current process (container often root → /root/.claude)
    3. Common service homes (/root, /home/awb, /home/claude)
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
    inaccessible: list[str] = []
    for path in host_credentials_candidates():
        tried.append(str(path))
        try:
            if not path.is_file():
                continue
        except OSError as error:
            inaccessible.append(f"{path}: {error}")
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
    detail = (
        "节点进程内未找到 Claude 登录文件。"
        "同步只扫描容器内路径，默认看不见 Docker 宿主机家目录。"
        "请把物理机登录目录整目录挂到容器 /root/.claude 后再同步。"
        " tried: " + ", ".join(tried)
    )
    if inaccessible:
        detail += "; inaccessible: " + "; ".join(inaccessible)
    return None, None, detail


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
    2. Auto-adopt Claude login from the Node process filesystem
       (typically the mounted /root/.claude/.credentials.json)

    ``refresh_if_needed=True`` (spawn / catalog) never blocks on the token
    endpoint. An already-expired access token is still returned so the caller
    can start; mid-turn 401 uses ``refresh_access_token(force=True)``.
    """
    oauth = _load_oauth_raw()
    if oauth is None:
        return None
    if refresh_if_needed:
        oauth = _maybe_refresh(oauth, block=False)
    return oauth


def _load_oauth_raw() -> dict[str, Any] | None:
    """Read the current secret without talking to Anthropic."""
    global _oauth_cache
    with _lock:
        if _oauth_cache is not None:
            return dict(_oauth_cache)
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
        return dict(oauth) if oauth else None


def save_oauth(raw: Any, *, actor: str = "admin") -> dict[str, Any]:
    global _oauth_cache, _catalog_cache, _catalog_cache_at, _catalog_last_error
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
        _catalog_cache = None
        _catalog_cache_at = 0.0
        _catalog_last_error = None
    _schedule_proactive_renewal(oauth)
    return public_subscription_meta(oauth)


def clear_oauth(*, actor: str = "admin") -> None:
    global _oauth_cache, _catalog_cache, _catalog_cache_at, _catalog_last_error
    path = secrets_path()
    try:
        if path.is_file():
            path.unlink()
    except OSError as e:
        log.warning("clear subscription secret failed: %s", e)
    with _lock:
        _oauth_cache = None
        _catalog_cache = None
        _catalog_cache_at = 0.0
        _catalog_last_error = None
    _cancel_proactive_renewal()


def _unused_subscription_meta() -> dict[str, Any]:
    """Surface a synced Claude login even while the node still runs as gateway."""
    oauth = load_oauth(refresh_if_needed=False)
    meta = public_subscription_meta(oauth)
    if not meta.get("configured"):
        return meta
    if secrets_path().is_file():
        meta["source"] = "platform_secret"
    else:
        meta["source"] = "host_claude_login"
    meta["unused_in_gateway"] = True
    return meta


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
    """Same shape as Cindy claudeOAuthSpawnEnv — access only, no refresh."""
    env: dict[str, str] = {"CLAUDE_CODE_OAUTH_TOKEN": str(oauth["accessToken"])}
    scopes = oauth.get("scopes") or []
    if isinstance(scopes, list) and scopes:
        env["CLAUDE_CODE_OAUTH_SCOPES"] = " ".join(str(s) for s in scopes if s)
    if oauth.get("subscriptionType"):
        env["CLAUDE_CODE_SUBSCRIPTION_TYPE"] = str(oauth["subscriptionType"])
    if oauth.get("rateLimitTier"):
        env["CLAUDE_CODE_RATE_LIMIT_TIER"] = str(oauth["rateLimitTier"])
    # cc 401 callback whitelist (Cindy applyOAuthSpawnEntrypointGate).
    env["CLAUDE_CODE_ENTRYPOINT"] = "claude-vscode"
    env.setdefault("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "1")
    return env


def _expiring_soon(oauth: dict[str, Any], *, now_ms: int | None = None) -> bool:
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return False
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    return expires_at - now_ms <= REFRESH_SKEW_MS


def _maybe_refresh(oauth: dict[str, Any], *, block: bool) -> dict[str, Any]:
    """Spawn-path refresh: never return None; background-refresh when not blocking."""
    if not _expiring_soon(oauth) or not oauth.get("refreshToken"):
        _schedule_proactive_renewal(oauth)
        return oauth
    if not block:
        _kick_background_refresh()
        return oauth
    refreshed = refresh_access_token(force=False)
    return refreshed or oauth


def refresh_access_token(
    *,
    stale_token: str | None = None,
    force: bool = False,
) -> dict[str, Any] | None:
    """Cindy-aligned getValidOAuth.

    ``force=True`` is the 401 path: if the store still holds ``stale_token``,
    refresh it; if the store already moved on, return the new value without
    burning another rotation. Failure returns None — never the known-bad token.
    """
    global _refresh_inflight
    current = _load_oauth_raw()
    if not current or not current.get("accessToken"):
        return None
    if stale_token and current.get("accessToken") != stale_token:
        return current
    if not force and not _expiring_soon(current):
        _schedule_proactive_renewal(current)
        return current
    if not current.get("refreshToken"):
        return None if force else current

    owned = False
    with _refresh_cond:
        while _refresh_inflight:
            _refresh_cond.wait()
        latest = dict(_oauth_cache) if _oauth_cache else _load_oauth_raw()
        if not latest or not latest.get("accessToken"):
            return None
        if stale_token and latest.get("accessToken") != stale_token:
            return latest
        if not force and not _expiring_soon(latest):
            return latest
        if not latest.get("refreshToken"):
            return None if force else latest
        _refresh_inflight = True
        owned = True

    try:
        next_oauth, invalid_grant = _request_refresh(latest)
        post = _load_oauth_raw()
        if (
            post
            and (
                post.get("accessToken") != latest.get("accessToken")
                or post.get("refreshToken") != latest.get("refreshToken")
            )
        ):
            return post
        if next_oauth is None:
            if invalid_grant:
                log.error("claude oauth refresh token revoked by server (invalid_grant)")
            return None if force else latest
        try:
            save_oauth(next_oauth, actor="system-refresh")
        except Exception as e:  # noqa: BLE001
            log.warning("persist refreshed oauth failed: %s", e)
        return next_oauth
    finally:
        if owned:
            with _refresh_cond:
                _refresh_inflight = False
                _refresh_cond.notify_all()


def get_fresh_access_token(stale_token: str | None = None) -> str | None:
    """401 callback helper: force-refresh and return only the access token."""
    oauth = refresh_access_token(stale_token=stale_token, force=True)
    token = oauth.get("accessToken") if oauth else None
    if not isinstance(token, str) or not token.strip():
        return None
    return token.strip()


def oauth_refresh_secret() -> str:
    """Daemon-only shared secret for the loopback refresh endpoint."""
    global _refresh_secret
    with _lock:
        if not _refresh_secret:
            _refresh_secret = secrets.token_urlsafe(24)
        return _refresh_secret


def _kick_background_refresh() -> None:
    with _lock:
        if _refresh_inflight:
            return
    thread = threading.Thread(
        target=_background_refresh_worker,
        name="awb-oauth-refresh",
        daemon=True,
    )
    thread.start()


def _background_refresh_worker() -> None:
    try:
        refresh_access_token(force=False)
    except Exception as e:  # noqa: BLE001
        log.warning("background oauth refresh failed: %s", e)


def _cancel_proactive_renewal() -> None:
    global _proactive_timer
    with _lock:
        timer = _proactive_timer
        _proactive_timer = None
    if timer is not None:
        timer.cancel()


def _schedule_proactive_renewal(oauth: dict[str, Any] | None) -> None:
    global _proactive_timer
    if not oauth or not oauth.get("refreshToken"):
        return
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return
    delay_sec = max(
        (expires_at - int(time.time() * 1000) - REFRESH_SKEW_MS) / 1000.0,
        PROACTIVE_MIN_DELAY_SEC,
    )
    _cancel_proactive_renewal()
    timer = threading.Timer(delay_sec, _kick_background_refresh)
    timer.daemon = True
    with _lock:
        _proactive_timer = timer
    timer.start()


def _request_refresh(current: dict[str, Any]) -> tuple[dict[str, Any] | None, bool]:
    """POST refresh_token. Returns (oauth, invalid_grant)."""
    refresh = current.get("refreshToken")
    if not refresh:
        return None, False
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
        error_code = ""
        try:
            err_body = e.read().decode("utf-8", errors="replace")
            parsed = json.loads(err_body)
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                error_code = parsed["error"]
        except Exception:  # noqa: BLE001
            pass
        log.warning("claude oauth refresh HTTP %s%s", e.code, f" {error_code}" if error_code else "")
        return None, error_code == "invalid_grant"
    except Exception as e:  # noqa: BLE001
        log.warning("claude oauth refresh failed: %s", e)
        return None, False
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None, False
    access = data.get("access_token")
    if not isinstance(access, str) or not access.strip():
        return None, False
    next_oauth = dict(current)
    next_oauth["accessToken"] = access.strip()
    if data.get("refresh_token"):
        next_oauth["refreshToken"] = str(data["refresh_token"])
    if isinstance(data.get("expires_in"), (int, float)):
        next_oauth["expiresAt"] = int(time.time() * 1000) + int(data["expires_in"]) * 1000
    if isinstance(data.get("scope"), str) and data["scope"].strip():
        next_oauth["scopes"] = [s for s in data["scope"].split(" ") if s]
    return next_oauth, False


def status() -> EngineAuthStatus:
    from . import platform_settings as ps

    mode = get_mode()
    gateway_base = ps.gateway_base() or None
    unused_subscription = _unused_subscription_meta() if mode == MODE_GATEWAY else {}
    if mode == MODE_GATEWAY:
        key = ps.gateway_api_key()
        default_model = ps.gateway_default_model()
        if not gateway_base:
            return EngineAuthStatus(
                mode=mode,
                ready=False,
                status="missing_gateway_base",
                gateway_base=None,
                default_model=default_model,
                subscription=unused_subscription,
                error="ANTHROPIC_BASE_URL not set",
            )
        if not key:
            return EngineAuthStatus(
                mode=mode,
                ready=False,
                status="missing_gateway_key",
                gateway_base=gateway_base,
                default_model=default_model,
                subscription=unused_subscription,
                error="ANTHROPIC_API_KEY not set",
            )
        return EngineAuthStatus(
            mode=mode,
            ready=True,
            status="ready",
            gateway_base=gateway_base,
            default_model=default_model,
            subscription=unused_subscription,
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
    from . import platform_settings as ps

    default_model = ps.subscription_default_model() or SUBSCRIPTION_DEFAULT_MODEL
    if not meta["configured"]:
        return EngineAuthStatus(
            mode=mode,
            ready=False,
            status="missing_credentials",
            gateway_base=None,
            default_model=default_model,
            subscription=meta,
            error=(
                "节点尚未同步 Claude 订阅登录。"
                "在物理机执行 claude auth login，把整个 ~/.claude 目录挂到容器 "
                "/root/.claude，再点「从节点 Claude 登录同步」。"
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

    Gateway: leave ANTHROPIC_* (possibly proxy-rewritten) alone.
    Subscription: inject CLAUDE_CODE_OAUTH_* and strip gateway secrets so Claude
    Code does not dual-auth against a lab gateway or local auth proxy.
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
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
        ):
            env.pop(k, None)
        return env

    oauth = load_oauth(refresh_if_needed=True)
    # Drop gateway credentials / proxy rewrites; subscription talks to Anthropic
    # via Claude Code's native OAuth path (no ANTHROPIC_BASE_URL).
    for k in list(env.keys()):
        if k.startswith("ANTHROPIC_"):
            # Keep only non-secret model routing aliases if operator set them.
            if k in ("ANTHROPIC_MODEL",) or k.startswith("ANTHROPIC_DEFAULT_"):
                continue
            del env[k]
    if oauth:
        env.update(oauth_spawn_env(oauth))
        # Default model for subscription if not set.
        from . import platform_settings as ps

        env.setdefault(
            "ANTHROPIC_MODEL",
            ps.subscription_default_model() or SUBSCRIPTION_DEFAULT_MODEL,
        )
    else:
        for k in (
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_SCOPES",
            "CLAUDE_CODE_SUBSCRIPTION_TYPE",
            "CLAUDE_CODE_RATE_LIMIT_TIER",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
        ):
            env.pop(k, None)
    return env


def _normalize_claude_id(raw: str) -> str:
    """Strip routing suffix and dated alias: claude-opus-4-8-20260401 → claude-opus-4-8."""
    mid = str(raw or "").strip()
    if not mid:
        return ""
    if mid.endswith("]"):
        cut = mid.rfind("[")
        if cut > 0:
            mid = mid[:cut]
    if len(mid) > 9 and mid[-9] == "-" and mid[-8:].isdigit() and mid[-8:].startswith("20"):
        mid = mid[:-9]
    return mid


def _claude_context_window(model_id: str, explicit: int | None = None) -> int:
    if explicit is not None and explicit > 0:
        return explicit
    from . import models as modelsmod

    known = modelsmod._known_context_window(model_id)
    if known:
        return known
    return 200_000 if "haiku" in model_id.lower() else 1_000_000


def _map_official_models(items: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items:
        if not isinstance(raw, dict):
            continue
        if raw.get("type") not in (None, "model"):
            continue
        mid = _normalize_claude_id(str(raw.get("id") or raw.get("model") or ""))
        if not mid.startswith("claude") or mid in seen:
            continue
        seen.add(mid)
        name = str(raw.get("display_name") or raw.get("name") or mid).strip() or mid
        explicit = raw.get("max_input_tokens") or raw.get("context_window")
        try:
            ctx = int(explicit) if explicit is not None else None
        except (TypeError, ValueError):
            ctx = None
        from .models import _effective_default_effort, _effective_efforts

        efforts = _effective_efforts(mid, raw)
        out.append(
            {
                "id": mid,
                "name": name,
                "display_name": name,
                "context_window": _claude_context_window(mid, ctx),
                "efforts": efforts,
                "default_effort": _effective_default_effort(mid, efforts),
                "mode": "chat",
            }
        )
    return out

def _fetch_official_models(oauth: dict[str, Any], *, timeout_sec: float = 8.0) -> tuple[list[dict[str, Any]], str | None]:
    token = str(oauth.get("accessToken") or "").strip()
    if not token:
        return [], "missing_oauth"
    url: str | None = f"{ANTHROPIC_API_BASE}/v1/models?limit=1000"
    items: list[Any] = []
    for _page in range(5):
        if not url:
            break
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/json",
                "Authorization": f"Bearer {token}",
                "anthropic-version": ANTHROPIC_VERSION,
                "anthropic-beta": ANTHROPIC_OAUTH_BETA,
            },
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                body = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            return [], f"anthropic HTTP {e.code}"
        except Exception as e:  # noqa: BLE001
            return [], f"anthropic probe failed: {e}"
        try:
            payload = json.loads(body)
        except json.JSONDecodeError:
            return [], "anthropic returned non-JSON"
        if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
            return [], "anthropic payload shape unexpected"
        items.extend(payload["data"])
        if payload.get("has_more") and payload.get("last_id"):
            url = (
                f"{ANTHROPIC_API_BASE}/v1/models?limit=1000"
                f"&after_id={payload['last_id']}"
            )
        else:
            url = None
    mapped = _map_official_models(items)
    if not mapped:
        return [], "anthropic catalog empty"
    return mapped, None


def subscription_model_catalog(*, force_refresh: bool = False) -> tuple[list[dict[str, Any]], str]:
    """Official Anthropic catalog when OAuth works; static list only as fallback."""
    global _catalog_cache, _catalog_cache_at, _catalog_cache_source
    global _catalog_last_error, _catalog_last_source
    from . import platform_settings as ps

    default_id = _normalize_claude_id(
        ps.subscription_default_model() or SUBSCRIPTION_DEFAULT_MODEL
    ) or SUBSCRIPTION_DEFAULT_MODEL
    now = time.monotonic()
    models: list[dict[str, Any]] | None = None
    source = "static"
    catalog_error: str | None = None
    with _lock:
        if (
            not force_refresh
            and _catalog_cache
            and now - _catalog_cache_at < CATALOG_TTL_SEC
        ):
            models = [dict(m) for m in _catalog_cache]
            source = _catalog_cache_source
    if models is None:
        oauth = load_oauth(refresh_if_needed=True)
        err: str | None = "missing_oauth"
        live: list[dict[str, Any]] = []
        if oauth:
            live, err = _fetch_official_models(oauth)
        if live:
            models = live
            source = "anthropic"
            with _lock:
                _catalog_cache = [dict(m) for m in live]
                _catalog_cache_at = now
                _catalog_cache_source = source
        else:
            if err:
                log.warning("official subscription catalog unavailable: %s", err)
            catalog_error = err
            with _lock:
                stale = [dict(m) for m in _catalog_cache] if _catalog_cache else []
                stale_source = _catalog_cache_source
            if stale:
                models = stale
                source = f"{stale_source}-stale"
            else:
                models = [dict(m) for m in SUBSCRIPTION_MODELS]
                source = f"static:{err}" if err else "static"
    with _lock:
        _catalog_last_source = source
        _catalog_last_error = catalog_error
    ids = {m["id"] for m in models}
    if default_id not in ids:
        models.insert(
            0,
            {
                "id": default_id,
                "name": default_id,
                "display_name": default_id,
                "context_window": _claude_context_window(default_id),
                "mode": "chat",
            },
        )
    else:
        models.sort(key=lambda m: (0 if m["id"] == default_id else 1, m["id"]))
    # Per-model effort metadata (official /v1/models capabilities → heuristic → default).
    from .models import _effective_default_effort, _effective_efforts

    for m in models:
        if m.get("efforts") is None:
            m["efforts"] = _effective_efforts(str(m["id"] or ""), m)
        if m.get("default_effort") is None:
            m["default_effort"] = _effective_default_effort(str(m["id"] or ""), list(m["efforts"]))
    return models, default_id


def subscription_catalog_meta(*, force_refresh: bool = False) -> dict[str, Any]:
    models, default_id = subscription_model_catalog(force_refresh=force_refresh)
    with _lock:
        source = _catalog_last_source
        error = _catalog_last_error
    return {
        "source": source,
        "error": error,
        "default_model": default_id,
        "model_count": len(models),
        "model_ids": [m.get("id") for m in models[:40]],
        "models": models,
    }
