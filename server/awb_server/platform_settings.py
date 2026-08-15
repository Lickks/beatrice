"""Runtime-overridable platform settings.

Resolution: MySQL ``platform_settings`` > env / TOML bootstrap.
Gateway API key is write-only in public payloads (fingerprint only).
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import threading
from typing import Any
from urllib.parse import urlparse

log = logging.getLogger("awb.platform_settings")

KEY_PUBLIC_BASE_URL = "public.base_url"
KEY_GATEWAY_BASE = "gateway.base_url"
KEY_GATEWAY_KEY = "gateway.api_key"
KEY_GATEWAY_MODEL = "gateway.default_model"
KEY_SUB_MODEL = "subscription.default_model"
KEY_PERMISSION = "runtime.permission_mode"
KEY_CCMGR_MAX = "ccmgr.max_live_sessions"
KEY_CCMGR_IDLE = "ccmgr.session_idle_ms"
KEY_CCMGR_REAP = "ccmgr.idle_reap_interval_ms"
KEY_RL_ENABLED = "rate_limit.enabled"
KEY_RL_MAX = "rate_limit.max"
KEY_RL_WINDOW = "rate_limit.window_sec"
KEY_ISO_DEFAULT = "isolation.default_mode"
KEY_UPLOAD_MAX = "upload.max_bytes"

PERMISSION_MODES = ("ask", "acceptEdits", "auto", "bypassPermissions")
ISOLATION_MODES = ("off", "os_user", "os_user_sandbox")
_MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")

# 上传/解压 zip 的默认体积上限(500MB);可在 Web 管理端平台设置里覆盖。
DEFAULT_UPLOAD_MAX_BYTES = 500 * 1024 * 1024
UPLOAD_MAX_BYTES_MIN = 1 * 1024 * 1024
UPLOAD_MAX_BYTES_MAX = 10 * 1024 * 1024 * 1024

_lock = threading.RLock()
_store: Any = None
_settings: Any = None


def configure(*, store: Any, settings: Any | None = None) -> None:
    global _store, _settings
    with _lock:
        _store = store
        _settings = settings


def _fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _unwrap(raw: Any) -> Any:
    if isinstance(raw, dict) and "value" in raw:
        return raw.get("value")
    return raw


def _read(key: str) -> Any | None:
    if _store is None:
        return None
    try:
        return _store.get_platform_setting(key)
    except Exception as e:  # noqa: BLE001
        log.warning("read platform setting %s failed: %s", key, e)
        return None


def _write(key: str, value: Any, *, actor: str) -> None:
    if _store is None:
        raise RuntimeError("platform_settings store not configured")
    _store.set_platform_setting(key, {"value": value}, updated_by=actor)


def _delete(key: str) -> None:
    if _store is None:
        raise RuntimeError("platform_settings store not configured")
    _store.delete_platform_setting(key)


def _has_db(key: str) -> bool:
    return _read(key) is not None


def _env_str(*names: str) -> str:
    for name in names:
        raw = (os.environ.get(name) or "").strip()
        if raw:
            return raw
    return ""


def _settings_attr(name: str, default: Any = None) -> Any:
    if _settings is None:
        return default
    return getattr(_settings, name, default)


def _normalize_url(raw: str, *, field: str) -> str:
    url = str(raw or "").strip().rstrip("/")
    if not url:
        raise ValueError(f"{field} required")
    if len(url) > 512:
        raise ValueError(f"{field} too long")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"{field} must be an http(s) URL")
    return url


def _normalize_model(raw: str, *, field: str) -> str:
    mid = str(raw or "").strip()
    if not mid or not _MODEL_RE.match(mid):
        raise ValueError(f"{field} must be a model id")
    return mid


def public_base_url() -> str:
    raw = _unwrap(_read(KEY_PUBLIC_BASE_URL))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().rstrip("/")
    boot = _settings_attr("public_base_url")
    if boot:
        return str(boot).rstrip("/")
    env = _env_str("AWB_PUBLIC_BASE_URL")
    if env:
        return env.rstrip("/")
    host = str(_settings_attr("host") or "127.0.0.1")
    port = int(_settings_attr("port") or 8788)
    return f"http://{host}:{port}"


def gateway_base() -> str:
    raw = _unwrap(_read(KEY_GATEWAY_BASE))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().rstrip("/")
    return _env_str("ANTHROPIC_BASE_URL").rstrip("/")


def gateway_api_key() -> str:
    raw = _unwrap(_read(KEY_GATEWAY_KEY))
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _env_str("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")


def gateway_default_model() -> str:
    raw = _unwrap(_read(KEY_GATEWAY_MODEL))
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _env_str("ANTHROPIC_MODEL", "AWB_CLAUDE_MODEL") or "deepseek-v4-flash"


def subscription_default_model() -> str:
    raw = _unwrap(_read(KEY_SUB_MODEL))
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _env_str("AWB_CLAUDE_SUBSCRIPTION_MODEL") or "claude-sonnet-4-5"


def permission_mode() -> str:
    raw = _unwrap(_read(KEY_PERMISSION))
    if isinstance(raw, str) and raw.strip() in PERMISSION_MODES:
        return raw.strip()
    env = _env_str("AWB_CLAUDE_PERMISSION_MODE")
    if env in PERMISSION_MODES:
        return env
    return "bypassPermissions"


def ccmgr_max_live_sessions() -> int:
    raw = _unwrap(_read(KEY_CCMGR_MAX))
    if raw is not None:
        try:
            return max(1, min(100, int(raw)))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_CC_MGR_MAX_LIVE_SESSIONS", "CC_MGR_MAX_LIVE_SESSIONS")
    if env:
        try:
            return max(1, min(100, int(env)))
        except ValueError:
            pass
    return 5


def ccmgr_session_idle_ms() -> int:
    raw = _unwrap(_read(KEY_CCMGR_IDLE))
    if raw is not None:
        try:
            return max(10_000, min(86_400_000, int(raw)))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_CC_MGR_SESSION_IDLE_MS", "CC_MGR_SESSION_IDLE_MS")
    if env:
        try:
            return max(10_000, min(86_400_000, int(env)))
        except ValueError:
            pass
    return 1_800_000


def ccmgr_idle_reap_interval_ms() -> int:
    raw = _unwrap(_read(KEY_CCMGR_REAP))
    if raw is not None:
        try:
            return max(1_000, min(3_600_000, int(raw)))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_CC_MGR_IDLE_REAP_INTERVAL_MS", "CC_MGR_IDLE_REAP_INTERVAL_MS")
    if env:
        try:
            return max(1_000, min(3_600_000, int(env)))
        except ValueError:
            pass
    return 60_000


def rate_limit_enabled() -> bool:
    raw = _unwrap(_read(KEY_RL_ENABLED))
    if isinstance(raw, bool):
        return raw
    if raw is not None:
        text = str(raw).strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
    boot = _settings_attr("rate_limit_enabled")
    if boot is not None:
        return bool(boot)
    env = _env_str("AWB_RATE_LIMIT_ENABLED")
    if env:
        return env.lower() not in ("0", "false", "no", "off")
    return True


def rate_limit_max() -> int:
    raw = _unwrap(_read(KEY_RL_MAX))
    if raw is not None:
        try:
            return max(1, min(10_000, int(raw)))
        except (TypeError, ValueError):
            pass
    boot = _settings_attr("rate_limit_max")
    if boot is not None:
        try:
            return max(1, int(boot))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_RATE_LIMIT_MAX")
    if env:
        try:
            return max(1, min(10_000, int(env)))
        except ValueError:
            pass
    return 120


def rate_limit_window_sec() -> float:
    raw = _unwrap(_read(KEY_RL_WINDOW))
    if raw is not None:
        try:
            return max(1.0, min(3600.0, float(raw)))
        except (TypeError, ValueError):
            pass
    boot = _settings_attr("rate_limit_window_sec")
    if boot is not None:
        try:
            return max(1.0, float(boot))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_RATE_LIMIT_WINDOW_SEC")
    if env:
        try:
            return max(1.0, min(3600.0, float(env)))
        except ValueError:
            pass
    return 60.0


def isolation_default_mode() -> str:
    raw = _unwrap(_read(KEY_ISO_DEFAULT))
    if isinstance(raw, str) and raw.strip().lower() in ISOLATION_MODES:
        return raw.strip().lower()
    boot = str(_settings_attr("isolation_default_mode") or "").strip().lower()
    if boot in ISOLATION_MODES:
        return boot
    env = _env_str("AWB_ISOLATION_MODE").lower()
    if env in ISOLATION_MODES:
        return env
    return "os_user_sandbox"


def upload_max_bytes() -> int:
    """Single-file / archive upload size cap (bytes), admin-configurable."""
    raw = _unwrap(_read(KEY_UPLOAD_MAX))
    if raw is not None:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            n = 0
        if UPLOAD_MAX_BYTES_MIN <= n <= UPLOAD_MAX_BYTES_MAX:
            return n
    boot = _settings_attr("upload_max_bytes")
    if boot is not None:
        try:
            n = int(boot)
        except (TypeError, ValueError):
            n = 0
        if UPLOAD_MAX_BYTES_MIN <= n <= UPLOAD_MAX_BYTES_MAX:
            return n
    env = _env_str("AWB_UPLOAD_MAX_BYTES")
    if env:
        try:
            n = int(env)
        except ValueError:
            n = 0
        if UPLOAD_MAX_BYTES_MIN <= n <= UPLOAD_MAX_BYTES_MAX:
            return n
    return DEFAULT_UPLOAD_MAX_BYTES


def _source(key: str, env_present: bool) -> str:
    if _has_db(key):
        return "db"
    if env_present:
        return "env"
    return "default"


def snapshot() -> dict[str, Any]:
    """Public admin payload. Never includes the gateway key."""
    key = gateway_api_key()
    key_in_db = _has_db(KEY_GATEWAY_KEY)
    key_in_env = bool(_env_str("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"))
    return {
        "public_base_url": public_base_url(),
        "gateway": {
            "base_url": gateway_base() or None,
            "api_key_configured": bool(key),
            "api_key_fingerprint": _fingerprint(key) if key else None,
            "default_model": gateway_default_model(),
        },
        "subscription": {
            "default_model": subscription_default_model(),
        },
        "runtime": {
            "permission_mode": permission_mode(),
            "permission_modes": list(PERMISSION_MODES),
        },
        "ccmgr": {
            "max_live_sessions": ccmgr_max_live_sessions(),
            "session_idle_ms": ccmgr_session_idle_ms(),
            "idle_reap_interval_ms": ccmgr_idle_reap_interval_ms(),
        },
        "rate_limit": {
            "enabled": rate_limit_enabled(),
            "max": rate_limit_max(),
            "window_sec": rate_limit_window_sec(),
        },
        "isolation": {
            "default_mode": isolation_default_mode(),
            "modes": list(ISOLATION_MODES),
        },
        "upload": {
            "max_bytes": upload_max_bytes(),
        },
        "sources": {
            "public_base_url": _source(
                KEY_PUBLIC_BASE_URL,
                bool(_settings_attr("public_base_url") or _env_str("AWB_PUBLIC_BASE_URL")),
            ),
            "gateway_base_url": _source(KEY_GATEWAY_BASE, bool(_env_str("ANTHROPIC_BASE_URL"))),
            "gateway_api_key": "db" if key_in_db else ("env" if key_in_env else "missing"),
            "gateway_default_model": _source(
                KEY_GATEWAY_MODEL, bool(_env_str("ANTHROPIC_MODEL", "AWB_CLAUDE_MODEL"))
            ),
            "subscription_default_model": _source(
                KEY_SUB_MODEL, bool(_env_str("AWB_CLAUDE_SUBSCRIPTION_MODEL"))
            ),
            "permission_mode": _source(
                KEY_PERMISSION, bool(_env_str("AWB_CLAUDE_PERMISSION_MODE"))
            ),
            "ccmgr_max_live_sessions": _source(
                KEY_CCMGR_MAX,
                bool(_env_str("AWB_CC_MGR_MAX_LIVE_SESSIONS", "CC_MGR_MAX_LIVE_SESSIONS")),
            ),
            "ccmgr_session_idle_ms": _source(
                KEY_CCMGR_IDLE,
                bool(_env_str("AWB_CC_MGR_SESSION_IDLE_MS", "CC_MGR_SESSION_IDLE_MS")),
            ),
            "ccmgr_idle_reap_interval_ms": _source(
                KEY_CCMGR_REAP,
                bool(
                    _env_str(
                        "AWB_CC_MGR_IDLE_REAP_INTERVAL_MS", "CC_MGR_IDLE_REAP_INTERVAL_MS"
                    )
                ),
            ),
            "rate_limit": _source(
                KEY_RL_ENABLED,
                _settings_attr("rate_limit_enabled") is not None
                or bool(_env_str("AWB_RATE_LIMIT_ENABLED")),
            ),
            "isolation_default_mode": _source(
                KEY_ISO_DEFAULT,
                bool(_settings_attr("isolation_default_mode") or _env_str("AWB_ISOLATION_MODE")),
            ),
            "upload_max_bytes": _source(
                KEY_UPLOAD_MAX,
                bool(_settings_attr("upload_max_bytes") or _env_str("AWB_UPLOAD_MAX_BYTES")),
            ),
        },
    }


def apply_patch(patch: dict[str, Any], *, actor: str = "admin") -> list[str]:
    """Persist provided fields. Empty gateway_api_key means leave unchanged."""
    if not isinstance(patch, dict):
        raise ValueError("patch must be an object")
    changed: list[str] = []

    if "public_base_url" in patch and patch["public_base_url"] is not None:
        url = _normalize_url(str(patch["public_base_url"]), field="public_base_url")
        _write(KEY_PUBLIC_BASE_URL, url, actor=actor)
        changed.append("public_base_url")

    if "gateway_base_url" in patch and patch["gateway_base_url"] is not None:
        url = _normalize_url(str(patch["gateway_base_url"]), field="gateway_base_url")
        _write(KEY_GATEWAY_BASE, url, actor=actor)
        changed.append("gateway_base_url")

    if patch.get("clear_gateway_api_key"):
        _delete(KEY_GATEWAY_KEY)
        changed.append("gateway_api_key")
    else:
        raw_key = patch.get("gateway_api_key")
        if isinstance(raw_key, str) and raw_key.strip():
            key = raw_key.strip()
            if len(key) > 4096:
                raise ValueError("gateway_api_key too long")
            _write(KEY_GATEWAY_KEY, key, actor=actor)
            changed.append("gateway_api_key")

    if "gateway_default_model" in patch and patch["gateway_default_model"] is not None:
        mid = _normalize_model(str(patch["gateway_default_model"]), field="gateway_default_model")
        _write(KEY_GATEWAY_MODEL, mid, actor=actor)
        changed.append("gateway_default_model")

    if "subscription_default_model" in patch and patch["subscription_default_model"] is not None:
        mid = _normalize_model(
            str(patch["subscription_default_model"]), field="subscription_default_model"
        )
        _write(KEY_SUB_MODEL, mid, actor=actor)
        changed.append("subscription_default_model")

    if "permission_mode" in patch and patch["permission_mode"] is not None:
        mode = str(patch["permission_mode"]).strip()
        if mode not in PERMISSION_MODES:
            raise ValueError(f"permission_mode must be one of {PERMISSION_MODES}")
        _write(KEY_PERMISSION, mode, actor=actor)
        changed.append("permission_mode")

    if "ccmgr_max_live_sessions" in patch and patch["ccmgr_max_live_sessions"] is not None:
        n = int(patch["ccmgr_max_live_sessions"])
        if n < 1 or n > 100:
            raise ValueError("ccmgr_max_live_sessions must be 1-100")
        _write(KEY_CCMGR_MAX, n, actor=actor)
        changed.append("ccmgr_max_live_sessions")

    if "ccmgr_session_idle_ms" in patch and patch["ccmgr_session_idle_ms"] is not None:
        n = int(patch["ccmgr_session_idle_ms"])
        if n < 10_000 or n > 86_400_000:
            raise ValueError("ccmgr_session_idle_ms must be 10000-86400000")
        _write(KEY_CCMGR_IDLE, n, actor=actor)
        changed.append("ccmgr_session_idle_ms")

    if "ccmgr_idle_reap_interval_ms" in patch and patch["ccmgr_idle_reap_interval_ms"] is not None:
        n = int(patch["ccmgr_idle_reap_interval_ms"])
        if n < 1_000 or n > 3_600_000:
            raise ValueError("ccmgr_idle_reap_interval_ms must be 1000-3600000")
        _write(KEY_CCMGR_REAP, n, actor=actor)
        changed.append("ccmgr_idle_reap_interval_ms")

    if "rate_limit_enabled" in patch and patch["rate_limit_enabled"] is not None:
        raw = patch["rate_limit_enabled"]
        if isinstance(raw, bool):
            enabled = raw
        else:
            enabled = str(raw).strip().lower() not in ("0", "false", "no", "off")
        _write(KEY_RL_ENABLED, enabled, actor=actor)
        changed.append("rate_limit_enabled")

    if "rate_limit_max" in patch and patch["rate_limit_max"] is not None:
        n = int(patch["rate_limit_max"])
        if n < 1 or n > 10_000:
            raise ValueError("rate_limit_max must be 1-10000")
        _write(KEY_RL_MAX, n, actor=actor)
        changed.append("rate_limit_max")

    if "rate_limit_window_sec" in patch and patch["rate_limit_window_sec"] is not None:
        n = float(patch["rate_limit_window_sec"])
        if n < 1 or n > 3600:
            raise ValueError("rate_limit_window_sec must be 1-3600")
        _write(KEY_RL_WINDOW, n, actor=actor)
        changed.append("rate_limit_window_sec")

    if "isolation_default_mode" in patch and patch["isolation_default_mode"] is not None:
        mode = str(patch["isolation_default_mode"]).strip().lower()
        if mode not in ISOLATION_MODES:
            raise ValueError(f"isolation_default_mode must be one of {ISOLATION_MODES}")
        _write(KEY_ISO_DEFAULT, mode, actor=actor)
        changed.append("isolation_default_mode")

    if "upload_max_bytes" in patch and patch["upload_max_bytes"] is not None:
        n = int(patch["upload_max_bytes"])
        if n < UPLOAD_MAX_BYTES_MIN or n > UPLOAD_MAX_BYTES_MAX:
            raise ValueError(
                f"upload_max_bytes must be {UPLOAD_MAX_BYTES_MIN}-{UPLOAD_MAX_BYTES_MAX}"
            )
        _write(KEY_UPLOAD_MAX, n, actor=actor)
        changed.append("upload_max_bytes")

    return changed


def apply_to_environ() -> None:
    """Push resolved values into process env so child allowlists still work."""
    os.environ["AWB_PUBLIC_BASE_URL"] = public_base_url()
    base = gateway_base()
    if base:
        os.environ["ANTHROPIC_BASE_URL"] = base
    key = gateway_api_key()
    if key:
        os.environ["ANTHROPIC_API_KEY"] = key
        os.environ["ANTHROPIC_AUTH_TOKEN"] = key
    elif _has_db(KEY_GATEWAY_KEY):
        os.environ.pop("ANTHROPIC_API_KEY", None)
        os.environ.pop("ANTHROPIC_AUTH_TOKEN", None)
    gmodel = gateway_default_model()
    os.environ["ANTHROPIC_MODEL"] = gmodel
    os.environ["ANTHROPIC_DEFAULT_SONNET_MODEL"] = gmodel
    os.environ["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = gmodel
    os.environ["ANTHROPIC_DEFAULT_OPUS_MODEL"] = gmodel
    os.environ["AWB_CLAUDE_SUBSCRIPTION_MODEL"] = subscription_default_model()
    os.environ["AWB_CLAUDE_PERMISSION_MODE"] = permission_mode()
    os.environ["AWB_CC_MGR_MAX_LIVE_SESSIONS"] = str(ccmgr_max_live_sessions())
    os.environ["AWB_CC_MGR_SESSION_IDLE_MS"] = str(ccmgr_session_idle_ms())
    os.environ["AWB_CC_MGR_IDLE_REAP_INTERVAL_MS"] = str(ccmgr_idle_reap_interval_ms())
    os.environ["CC_MGR_MAX_LIVE_SESSIONS"] = str(ccmgr_max_live_sessions())
    os.environ["CC_MGR_SESSION_IDLE_MS"] = str(ccmgr_session_idle_ms())
    os.environ["CC_MGR_IDLE_REAP_INTERVAL_MS"] = str(ccmgr_idle_reap_interval_ms())
    os.environ["AWB_RATE_LIMIT_ENABLED"] = "true" if rate_limit_enabled() else "false"
    os.environ["AWB_RATE_LIMIT_MAX"] = str(rate_limit_max())
    os.environ["AWB_RATE_LIMIT_WINDOW_SEC"] = str(int(rate_limit_window_sec()))
    os.environ["AWB_ISOLATION_MODE"] = isolation_default_mode()
    os.environ["AWB_UPLOAD_MAX_BYTES"] = str(upload_max_bytes())


def apply_live(*, settings: Any | None = None, limiter: Any | None = None, admin: Any | None = None) -> None:
    """Mutate in-process Settings / limiter / AdminService without restart."""
    target = settings if settings is not None else _settings
    if target is not None:
        target.public_base_url = public_base_url()
        target.rate_limit_enabled = rate_limit_enabled()
        target.rate_limit_max = rate_limit_max()
        target.rate_limit_window_sec = rate_limit_window_sec()
        target.isolation_default_mode = isolation_default_mode()
        target.upload_max_bytes = upload_max_bytes()
    if limiter is not None:
        limiter.max_calls = rate_limit_max()
        limiter.window_sec = rate_limit_window_sec()
    if admin is not None:
        admin.public_base_url = public_base_url()
