"""Runtime-overridable platform settings.

Resolution: MySQL ``platform_settings`` > env / TOML bootstrap.
Admin snapshot returns configured secrets so the settings page can echo them.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import threading
import time
from typing import Any
from urllib.parse import urlparse

log = logging.getLogger("awb.platform_settings")

KEY_PUBLIC_BASE_URL = "public.base_url"
KEY_GATEWAY_BASE = "gateway.base_url"
KEY_GATEWAY_KEY = "gateway.api_key"
KEY_GATEWAY_MODEL = "gateway.default_model"
KEY_SUB_MODEL = "subscription.default_model"
KEY_ONESHOT_MODEL = "oneshot.model"
KEY_PERMISSION = "runtime.permission_mode"
KEY_CCMGR_MAX = "ccmgr.max_live_sessions"
KEY_CCMGR_IDLE = "ccmgr.session_idle_ms"
KEY_CCMGR_REAP = "ccmgr.idle_reap_interval_ms"
KEY_RL_ENABLED = "rate_limit.enabled"
KEY_RL_MAX = "rate_limit.max"
KEY_RL_WINDOW = "rate_limit.window_sec"
KEY_UPLOAD_MAX = "upload.max_bytes"
KEY_MODEL_OVERRIDES = "models.overrides"
KEY_WS_QUOTA_ENABLED = "workspace.quota_enabled"
KEY_WS_QUOTA_BYTES = "workspace.quota_bytes"
KEY_GITLAB_BASE = "gitlab.base_url"
KEY_GITLAB_PROJECT = "gitlab.project_path"
KEY_GITLAB_TOKEN = "gitlab.token"

PERMISSION_MODES = ("ask", "acceptEdits", "auto", "bypassPermissions")
_MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
_GITLAB_PROJECT_RE = re.compile(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$")

# Claude 系合法推理强度档（与桌面端 maker-core 的 CLAUDE_EFFORTS 对齐）。
# 只声明合法 id 集合；per-model 实际档位由网关 capabilities / 启发式 / 管理员 override 决定。
EFFORT_LEVEL_IDS: tuple[str, ...] = ("low", "medium", "high", "xhigh", "max")

# 管理端可配置的模型上下文窗口范围（>= 1000，上限 10M）。
MODEL_CONTEXT_MIN = 1_000
MODEL_CONTEXT_MAX = 10_000_000
# Claude 运行时只有这两档：不到 1M 按标准 200k 开会话，到了才加 [1m]。
CLAUDE_CONTEXT_STANDARD = 200_000
CLAUDE_CONTEXT_1M = 1_000_000

# 上传/解压 zip 的默认体积上限(500MB);可在 Web 管理端平台设置里覆盖。
DEFAULT_UPLOAD_MAX_BYTES = 500 * 1024 * 1024
UPLOAD_MAX_BYTES_MIN = 1 * 1024 * 1024
UPLOAD_MAX_BYTES_MAX = 10 * 1024 * 1024 * 1024

# 个人工作区磁盘配额(每账号沙箱);默认关闭=不限。开启后未配置大小时取 5GiB。
DEFAULT_WORKSPACE_QUOTA_BYTES = 5 * 1024 * 1024 * 1024
WORKSPACE_QUOTA_BYTES_MIN = 256 * 1024 * 1024
WORKSPACE_QUOTA_BYTES_MAX = 1024 * 1024 * 1024 * 1024

_lock = threading.RLock()
_store: Any = None
_settings: Any = None

# Per-key TTL cache for DB reads. model_list / agent_capabilities call
# _read() (via model_overrides / engine_auth.get_mode) many times per RPC and
# each miss pays a fresh MySQL connection (store._conn() is pool-less) — that
# was a ~0.8s fixed cost on every session open. The cache is invalidated on
# _write/_delete, so admin changes apply immediately; a 30s TTL also covers
# out-of-band DB edits.
_READ_CACHE_TTL_SEC = 30.0
_read_cache: dict[str, tuple[float, Any]] = {}


def _cache_clear(key: str) -> None:
    with _lock:
        _read_cache.pop(key, None)


def configure(*, store: Any, settings: Any | None = None) -> None:
    global _store, _settings
    with _lock:
        _store = store
        _settings = settings
        _read_cache.clear()


def _fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _unwrap(raw: Any) -> Any:
    if isinstance(raw, dict) and "value" in raw:
        return raw.get("value")
    return raw


def _read(key: str) -> Any | None:
    if _store is None:
        return None
    now = time.monotonic()
    with _lock:
        hit = _read_cache.get(key)
        if hit is not None and now - hit[0] < _READ_CACHE_TTL_SEC:
            return hit[1]
    try:
        value = _store.get_platform_setting(key)
    except Exception as e:  # noqa: BLE001
        log.warning("read platform setting %s failed: %s", key, e)
        return None
    with _lock:
        _read_cache[key] = (now, value)
    return value


def _write(key: str, value: Any, *, actor: str) -> None:
    if _store is None:
        raise RuntimeError("platform_settings store not configured")
    _store.set_platform_setting(key, {"value": value}, updated_by=actor)
    _cache_clear(key)


def _delete(key: str) -> None:
    if _store is None:
        raise RuntimeError("platform_settings store not configured")
    _store.delete_platform_setting(key)
    _cache_clear(key)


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


def oneshot_model() -> str:
    """指定辅助模型(起标题 / 摘要 / help / 审阅这类碎活)。

    空 = 不指定,由 ``model_oneshot`` 按「网关清单 + 轻量档优先」自己排候选。
    配了就排在候选链最前面,后面的兜底仍然保留 —— 指定的那个被网关下掉时不至于
    让全部辅助功能一起哑掉。
    """
    raw = _unwrap(_read(KEY_ONESHOT_MODEL))
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _env_str("AWB_ONESHOT_MODEL")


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


def workspace_quota_enabled() -> bool:
    """Global switch for per-account workspace disk quota. Default off = unlimited."""
    raw = _unwrap(_read(KEY_WS_QUOTA_ENABLED))
    if isinstance(raw, bool):
        return raw
    if raw is not None:
        text = str(raw).strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
    boot = _settings_attr("workspace_quota_enabled")
    if boot is not None:
        return bool(boot)
    env = _env_str("AWB_WORKSPACE_QUOTA_ENABLED")
    if env:
        return env.lower() not in ("0", "false", "no", "off")
    return False


def workspace_quota_bytes() -> int:
    """Global default per-account quota (bytes) when enabled. 0 = unlimited."""
    raw = _unwrap(_read(KEY_WS_QUOTA_BYTES))
    if raw is not None:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            n = 0
        if 0 <= n <= WORKSPACE_QUOTA_BYTES_MAX:
            return n
    boot = _settings_attr("workspace_quota_bytes")
    if boot is not None:
        try:
            n = int(boot)
        except (TypeError, ValueError):
            n = 0
        if 0 <= n <= WORKSPACE_QUOTA_BYTES_MAX:
            return n
    env = _env_str("AWB_WORKSPACE_QUOTA_BYTES")
    if env:
        try:
            n = int(env)
        except ValueError:
            n = 0
        if 0 <= n <= WORKSPACE_QUOTA_BYTES_MAX:
            return n
    return DEFAULT_WORKSPACE_QUOTA_BYTES


def gitlab_base_url() -> str:
    raw = _unwrap(_read(KEY_GITLAB_BASE))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().rstrip("/")
    return _env_str("AWB_GITLAB_BASE_URL").rstrip("/")


def gitlab_project_path() -> str:
    raw = _unwrap(_read(KEY_GITLAB_PROJECT))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().strip("/")
    return _env_str("AWB_GITLAB_PROJECT_PATH").strip().strip("/")


def gitlab_token() -> str:
    raw = _unwrap(_read(KEY_GITLAB_TOKEN))
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _env_str("AWB_GITLAB_TOKEN")


def gitlab_configured() -> bool:
    return bool(gitlab_base_url() and gitlab_project_path() and gitlab_token())


def _source(key: str, env_present: bool) -> str:
    if _has_db(key):
        return "db"
    if env_present:
        return "env"
    return "default"


def is_claude_model_id(model_id: str) -> bool:
    """Official Claude ids only. Gateway aliases like deepseek stay numeric."""
    mid = str(model_id or "").strip().lower()
    if mid.endswith("]"):
        cut = mid.rfind("[")
        if cut > 0:
            mid = mid[:cut]
    return mid.startswith("claude") or mid in {"opus", "sonnet", "haiku"}


def normalize_context_window(model_id: str, context_window: int) -> int:
    """Snap Claude windows to the two official tiers; leave other models as-is."""
    if not is_claude_model_id(model_id):
        return context_window
    return CLAUDE_CONTEXT_1M if context_window >= CLAUDE_CONTEXT_1M else CLAUDE_CONTEXT_STANDARD


def normalize_override_map(raw: Any) -> dict[str, dict[str, Any]]:
    """Normalize a stored override map for API/catalog use without persisting."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for mid, val in raw.items():
        mid = str(mid or "").strip()
        if not mid or not isinstance(val, dict):
            continue
        entry = dict(val)
        cw = entry.get("context_window")
        if cw is None:
            out[mid] = entry
            continue
        try:
            cw = int(cw)
        except (TypeError, ValueError):
            entry.pop("context_window", None)
            if entry:
                out[mid] = entry
            continue
        if MODEL_CONTEXT_MIN <= cw <= MODEL_CONTEXT_MAX:
            entry["context_window"] = normalize_context_window(mid, cw)
        else:
            entry.pop("context_window", None)
        if entry:
            out[mid] = entry
    return out


def model_overrides() -> dict[str, dict[str, Any]]:
    """Admin-configured per-model overrides: {model_id: {context_window?, display_name?}}."""
    raw = _unwrap(_read(KEY_MODEL_OVERRIDES))
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for mid, val in raw.items():
        mid = str(mid or "").strip()
        if not mid or not isinstance(val, dict):
            continue
        entry: dict[str, Any] = {}
        cw = val.get("context_window")
        if cw is not None:
            try:
                cw = int(cw)
            except (TypeError, ValueError):
                cw = None
            if cw is not None and MODEL_CONTEXT_MIN <= cw <= MODEL_CONTEXT_MAX:
                entry["context_window"] = normalize_context_window(mid, cw)
        dn = val.get("display_name")
        if isinstance(dn, str) and dn.strip():
            entry["display_name"] = dn.strip()
        efforts = _normalize_efforts_field(val.get("efforts"))
        if efforts is not None:
            entry["efforts"] = efforts
        de = val.get("default_effort")
        if isinstance(de, str) and de.strip() in EFFORT_LEVEL_IDS:
            entry["default_effort"] = de.strip()
        if entry:
            out[mid] = entry
    return out


def _normalize_efforts_field(raw: Any) -> list[str] | None:
    """Validate a raw ``efforts`` value into a de-duplicated legal id list.

    Accepts either a list of ids or a list of {id, display_name} descriptors.
    Returns None when the value is absent or unusable (so callers can fall
    through to gateway / heuristic defaults).
    """
    if not isinstance(raw, (list, tuple)):
        return None
    out: list[str] = []
    for item in raw:
        if isinstance(item, str):
            eid = item.strip()
        elif isinstance(item, dict):
            eid = str(item.get("id") or item.get("name") or "").strip()
        else:
            continue
        if eid in EFFORT_LEVEL_IDS and eid not in out:
            out.append(eid)
    return out or None


def _normalize_override_entry(model_id: str, val: dict[str, Any]) -> dict[str, Any]:
    """Validate/normalize a single override entry from a patch."""
    if not _MODEL_RE.match(model_id):
        raise ValueError(f"model_override {model_id!r} must be a model id")
    entry: dict[str, Any] = {}
    cw = val.get("context_window")
    if cw is not None:
        try:
            cw = int(cw)
        except (TypeError, ValueError) as e:
            raise ValueError(f"model_override {model_id!r} context_window must be an int") from e
        if cw < MODEL_CONTEXT_MIN or cw > MODEL_CONTEXT_MAX:
            raise ValueError(
                f"model_override {model_id!r} context_window must be "
                f"{MODEL_CONTEXT_MIN}-{MODEL_CONTEXT_MAX}"
            )
        entry["context_window"] = normalize_context_window(model_id, cw)
    dn = val.get("display_name")
    if dn is not None:
        dn = str(dn).strip()
        if len(dn) > 128:
            raise ValueError(f"model_override {model_id!r} display_name too long")
        if dn:
            entry["display_name"] = dn
    efforts = _normalize_efforts_field(val.get("efforts"))
    if efforts is not None:
        entry["efforts"] = efforts
    de = val.get("default_effort")
    if de is not None:
        de = str(de).strip()
        if de not in EFFORT_LEVEL_IDS:
            raise ValueError(f"model_override {model_id!r} default_effort must be one of {', '.join(EFFORT_LEVEL_IDS)}")
        if efforts is not None and de not in efforts:
            raise ValueError(
                f"model_override {model_id!r} default_effort {de!r} not in efforts {efforts}"
            )
        entry["default_effort"] = de
    return entry


def _persist_model_overrides(overrides: dict[str, dict[str, Any]], *, actor: str) -> None:
    if overrides:
        _write(KEY_MODEL_OVERRIDES, overrides, actor=actor)
    else:
        _delete(KEY_MODEL_OVERRIDES)


def set_model_override(
    model_id: str,
    *,
    context_window: int | None = None,
    display_name: str | None = None,
    efforts: list[str] | None = None,
    default_effort: str | None = None,
    actor: str = "admin",
) -> None:
    """Upsert one model override. context_window may be None to keep existing."""
    mid = _normalize_model(model_id, field="model_override.model_id")
    if context_window is not None:
        if context_window < MODEL_CONTEXT_MIN or context_window > MODEL_CONTEXT_MAX:
            raise ValueError(
                f"model_override.context_window must be {MODEL_CONTEXT_MIN}-{MODEL_CONTEXT_MAX}"
            )
        context_window = normalize_context_window(mid, context_window)
    if display_name is not None:
        display_name = str(display_name).strip()
        if len(display_name) > 128:
            raise ValueError("model_override.display_name too long")
    if efforts is not None:
        efforts = _normalize_efforts_field(efforts) or []
    if default_effort is not None:
        default_effort = str(default_effort).strip()
        # 空串 = 清除自定义默认档位；非空才校验合法性。
        if default_effort and default_effort not in EFFORT_LEVEL_IDS:
            raise ValueError(
                f"model_override.default_effort must be one of {', '.join(EFFORT_LEVEL_IDS)}"
            )
    overrides = model_overrides()
    entry = dict(overrides.get(mid) or {})
    if context_window is not None:
        entry["context_window"] = context_window
    if display_name is not None:
        if display_name:
            entry["display_name"] = display_name
        else:
            entry.pop("display_name", None)
    if efforts is not None:
        if efforts:
            entry["efforts"] = efforts
        else:
            entry.pop("efforts", None)
            entry.pop("default_effort", None)
    if default_effort is not None:
        if default_effort and efforts is not None and default_effort not in efforts:
            raise ValueError(
                f"model_override.default_effort {default_effort!r} not in efforts {efforts}"
            )
        if default_effort:
            entry["default_effort"] = default_effort
        else:
            entry.pop("default_effort", None)
    if not entry:
        overrides.pop(mid, None)
    else:
        overrides[mid] = entry
    _persist_model_overrides(overrides, actor=actor)


def delete_model_override(model_id: str, *, actor: str = "admin") -> bool:
    mid = str(model_id or "").strip()
    if not mid:
        return False
    overrides = model_overrides()
    if mid not in overrides:
        return False
    overrides.pop(mid, None)
    _persist_model_overrides(overrides, actor=actor)
    return True


def snapshot() -> dict[str, Any]:
    """Admin payload. Includes secrets needed to initialize the settings form."""
    key = gateway_api_key()
    gitlab_key = gitlab_token()
    key_in_db = _has_db(KEY_GATEWAY_KEY)
    key_in_env = bool(_env_str("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"))
    return {
        "public_base_url": public_base_url(),
        "gateway": {
            "base_url": gateway_base() or None,
            "api_key": key or None,
            "api_key_configured": bool(key),
            "api_key_fingerprint": _fingerprint(key) if key else None,
            "default_model": gateway_default_model(),
        },
        "subscription": {
            "default_model": subscription_default_model(),
        },
        "oneshot": {
            "model": oneshot_model() or None,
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
        "upload": {
            "max_bytes": upload_max_bytes(),
        },
        "workspace": {
            "quota_enabled": workspace_quota_enabled(),
            "quota_bytes": workspace_quota_bytes(),
            "quota_min_bytes": WORKSPACE_QUOTA_BYTES_MIN,
            "quota_max_bytes": WORKSPACE_QUOTA_BYTES_MAX,
        },
        "gitlab": {
            "base_url": gitlab_base_url() or None,
            "project_path": gitlab_project_path() or None,
            "token": gitlab_key or None,
            "token_configured": bool(gitlab_key),
            "token_fingerprint": _fingerprint(gitlab_key) if gitlab_key else None,
            "configured": gitlab_configured(),
        },
        "model_overrides": model_overrides(),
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
            "oneshot_model": _source(KEY_ONESHOT_MODEL, bool(_env_str("AWB_ONESHOT_MODEL"))),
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
            "upload_max_bytes": _source(
                KEY_UPLOAD_MAX,
                bool(_settings_attr("upload_max_bytes") or _env_str("AWB_UPLOAD_MAX_BYTES")),
            ),
            "workspace_quota_enabled": _source(
                KEY_WS_QUOTA_ENABLED,
                bool(
                    _settings_attr("workspace_quota_enabled")
                    or _env_str("AWB_WORKSPACE_QUOTA_ENABLED")
                ),
            ),
            "workspace_quota_bytes": _source(
                KEY_WS_QUOTA_BYTES,
                bool(
                    _settings_attr("workspace_quota_bytes")
                    or _env_str("AWB_WORKSPACE_QUOTA_BYTES")
                ),
            ),
            "gitlab_base_url": _source(KEY_GITLAB_BASE, bool(_env_str("AWB_GITLAB_BASE_URL"))),
            "gitlab_project_path": _source(
                KEY_GITLAB_PROJECT, bool(_env_str("AWB_GITLAB_PROJECT_PATH"))
            ),
            "gitlab_token": "db"
            if _has_db(KEY_GITLAB_TOKEN)
            else ("env" if bool(_env_str("AWB_GITLAB_TOKEN")) else "missing"),
            "model_overrides": "db" if _has_db(KEY_MODEL_OVERRIDES) else "default",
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

    if "oneshot_model" in patch and patch["oneshot_model"] is not None:
        # 空串 = 清除指定,回到「网关清单 + 轻量档优先」自动排候选。
        raw_oneshot = str(patch["oneshot_model"]).strip()
        if raw_oneshot:
            _write(
                KEY_ONESHOT_MODEL,
                _normalize_model(raw_oneshot, field="oneshot_model"),
                actor=actor,
            )
        else:
            _delete(KEY_ONESHOT_MODEL)
        changed.append("oneshot_model")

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

    if "upload_max_bytes" in patch and patch["upload_max_bytes"] is not None:
        n = int(patch["upload_max_bytes"])
        if n < UPLOAD_MAX_BYTES_MIN or n > UPLOAD_MAX_BYTES_MAX:
            raise ValueError(
                f"upload_max_bytes must be {UPLOAD_MAX_BYTES_MIN}-{UPLOAD_MAX_BYTES_MAX}"
            )
        _write(KEY_UPLOAD_MAX, n, actor=actor)
        changed.append("upload_max_bytes")

    if "workspace_quota_enabled" in patch and patch["workspace_quota_enabled"] is not None:
        raw = patch["workspace_quota_enabled"]
        if isinstance(raw, bool):
            enabled = raw
        else:
            enabled = str(raw).strip().lower() not in ("0", "false", "no", "off")
        _write(KEY_WS_QUOTA_ENABLED, enabled, actor=actor)
        changed.append("workspace_quota_enabled")

    if "gitlab_base_url" in patch and patch["gitlab_base_url"] is not None:
        raw = str(patch["gitlab_base_url"]).strip()
        if raw:
            url = _normalize_url(raw, field="gitlab_base_url")
            _write(KEY_GITLAB_BASE, url, actor=actor)
        else:
            _delete(KEY_GITLAB_BASE)
        changed.append("gitlab_base_url")

    if "gitlab_project_path" in patch and patch["gitlab_project_path"] is not None:
        path = str(patch["gitlab_project_path"]).strip().strip("/")
        if path:
            if not _GITLAB_PROJECT_RE.match(path) or len(path) > 256:
                raise ValueError("gitlab_project_path must look like group/project")
            _write(KEY_GITLAB_PROJECT, path, actor=actor)
        else:
            _delete(KEY_GITLAB_PROJECT)
        changed.append("gitlab_project_path")

    if patch.get("clear_gitlab_token"):
        _delete(KEY_GITLAB_TOKEN)
        changed.append("gitlab_token")
    else:
        raw_gl = patch.get("gitlab_token")
        if isinstance(raw_gl, str) and raw_gl.strip():
            token = raw_gl.strip()
            if len(token) > 4096:
                raise ValueError("gitlab_token too long")
            _write(KEY_GITLAB_TOKEN, token, actor=actor)
            changed.append("gitlab_token")

    if "workspace_quota_bytes" in patch and patch["workspace_quota_bytes"] is not None:
        n = int(patch["workspace_quota_bytes"])
        if n < 0 or n > WORKSPACE_QUOTA_BYTES_MAX:
            raise ValueError(f"workspace_quota_bytes must be 0-{WORKSPACE_QUOTA_BYTES_MAX}")
        _write(KEY_WS_QUOTA_BYTES, n, actor=actor)
        changed.append("workspace_quota_bytes")

    if "model_overrides" in patch and patch["model_overrides"] is not None:
        raw = patch["model_overrides"]
        if not isinstance(raw, dict):
            raise ValueError("model_overrides must be an object of {model_id: {...}}")
        normalized: dict[str, dict[str, Any]] = {}
        for mid, val in raw.items():
            mid = str(mid or "").strip()
            if not mid or not isinstance(val, dict):
                continue
            normalized[mid] = _normalize_override_entry(mid, val)
        _persist_model_overrides(normalized, actor=actor)
        changed.append("model_overrides")

    return changed


def apply_to_environ() -> None:
    """Push resolved values into process env so child allowlists still work."""
    os.environ["AWB_PUBLIC_BASE_URL"] = public_base_url()
    base = gateway_base()
    if base:
        os.environ["ANTHROPIC_BASE_URL"] = base
    elif _has_db(KEY_GATEWAY_BASE):
        os.environ.pop("ANTHROPIC_BASE_URL", None)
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
    os.environ["AWB_UPLOAD_MAX_BYTES"] = str(upload_max_bytes())
    os.environ["AWB_WORKSPACE_QUOTA_ENABLED"] = "true" if workspace_quota_enabled() else "false"
    os.environ["AWB_WORKSPACE_QUOTA_BYTES"] = str(workspace_quota_bytes())


def apply_live(*, settings: Any | None = None, limiter: Any | None = None, admin: Any | None = None) -> None:
    """Mutate in-process Settings / limiter / AdminService without restart."""
    target = settings if settings is not None else _settings
    if target is not None:
        target.public_base_url = public_base_url()
        target.rate_limit_enabled = rate_limit_enabled()
        target.rate_limit_max = rate_limit_max()
        target.rate_limit_window_sec = rate_limit_window_sec()
        target.upload_max_bytes = upload_max_bytes()
        target.workspace_quota_enabled = workspace_quota_enabled()
        target.workspace_quota_bytes = workspace_quota_bytes()
    if limiter is not None:
        limiter.max_calls = rate_limit_max()
        limiter.window_sec = rate_limit_window_sec()
    if admin is not None:
        admin.public_base_url = public_base_url()
