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

from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES

log = logging.getLogger("awb.platform_settings")

KEY_PUBLIC_BASE_URL = "public.base_url"
KEY_GATEWAY_BASE = "gateway.base_url"
KEY_GATEWAY_KEY = "gateway.api_key"
# 会话策略是**引擎中立**的一份:Claude 与 Codex 共享同一组上限/空闲/扫描间隔,
# 由节点统一裁决(两个引擎的会话内存都在节点上的 daemon 里,只有节点能同时看到
# 两边)。这三个键取代了早先只给 cc-mgr 用的 ``ccmgr.*``;旧键保留在下面的
# ``_LEGACY_CCMGR_*`` 里只做一次性读取兜底(升级后 DB 里存的是旧键时仍读得到)。
KEY_SESSIONS_MAX = "sessions.max_live"
KEY_SESSIONS_IDLE = "sessions.idle_ms"
KEY_SESSIONS_REAP = "sessions.reap_interval_ms"
# 旧键名,仅用于升级迁移的读取兜底,不再写入。
_LEGACY_CCMGR_MAX = "ccmgr.max_live_sessions"
_LEGACY_CCMGR_IDLE = "ccmgr.session_idle_ms"
_LEGACY_CCMGR_REAP = "ccmgr.idle_reap_interval_ms"
KEY_UPLOAD_MAX = "upload.max_bytes"
KEY_UPLOAD_SSH = "upload.ssh_enabled"
KEY_MODEL_OVERRIDES = "models.overrides"
KEY_MODEL_GROUPS = "models.groups"
KEY_MODEL_DEFAULT_GROUP = "models.default_group"
KEY_WS_QUOTA_ENABLED = "workspace.quota_enabled"
KEY_WS_QUOTA_BYTES = "workspace.quota_bytes"
KEY_TOKEN_QUOTA_5H = "token.quota_5h"
KEY_GITLAB_BASE = "gitlab.base_url"
KEY_GITLAB_PROJECT = "gitlab.project_path"
KEY_GITLAB_TOKEN = "gitlab.token"
# 档位探测结果：``{engine: {model_id: {efforts, default_effort, method, confidence,
# probed_at, detail, ...}}}``。由控制面探测后经 runtime.config 下发；执行节点只读。
# 与 models.overrides 分开存：那是人工配置（现在只剩显示名/窗口/辅助标记），
# 这是上游实测缓存，混在一起会让每个探过的模型都显示成「已覆盖」。
KEY_EFFORT_PROBES = "models.effort_probes"

_MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
_GITLAB_PROJECT_RE = re.compile(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$")

# 档位 id 的合法全集（含探测里可能出现的 none/minimal；两个引擎各自的可选集见
# ``awb_common.engine.models.effort_ids_for_engine``）。管理端展示与探测结果规整用它。
EFFORT_LEVEL_IDS: tuple[str, ...] = (
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
)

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
# 每档 5 小时 token 上限的合法区间。10 万亿够任何真实用量，纯粹挡手滑多打几个 0。
TOKEN_QUOTA_MAX = 10_000_000_000_000

_lock = threading.RLock()
_store: Any = None
_settings: Any = None

# Per-key TTL cache for DB reads. model_list / agent_capabilities call
# _read() (via model_overrides / engine_auth.get_mode) many times per RPC, and
# every miss is a round trip to MySQL. The cache is invalidated on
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


def oneshot_model(engine: str = DEFAULT_ENGINE) -> str:
    """被标为辅助模型的那个 id(起标题 / 摘要 / help / 审阅这类碎活用)。

    标记挂在模型覆盖上(``{"oneshot": true}``),**每个引擎各一个**,由 Control Plane
    保证同引擎内唯一。挂在模型上而不是单存一个字符串:切认证模式时另一套目录里根本
    没有这个 id,标记自然不生效,切回来又生效。

    没有标记 = 由 ``model_oneshot`` 按「清单 + 轻量档优先」自己排候选。标了就排在
    候选链最前面,后面的兜底仍然保留 —— 标的那个被上游下掉时不至于让全部辅助功能
    一起哑掉。
    """
    for mid, entry in model_overrides(engine).items():
        if isinstance(entry, dict) and entry.get("oneshot"):
            return mid
    return ""


def _read_sessions_policy(new_key: str, legacy_key: str) -> Any:
    """Read an engine-neutral ``sessions.*`` policy, falling back to the legacy ``ccmgr.*`` row.

    Upgrade path: DB rows written before this change live under the ``ccmgr.*`` keys.
    Read the new key first; only if it is absent do we consult the legacy row, so an
    existing per-platform setting survives the upgrade without a data migration.
    """
    raw = _unwrap(_read(new_key))
    if raw is None:
        raw = _unwrap(_read(legacy_key))
    return raw


def sessions_max_live() -> int:
    """Combined live-session cap across **both** engines, per operator.

    Enforced by the node (it is the only party that can see Claude and Codex live
    sessions together); cc-mgr's own per-engine cap is disabled so the shared
    budget holds on the combined total.
    """
    raw = _read_sessions_policy(KEY_SESSIONS_MAX, _LEGACY_CCMGR_MAX)
    if raw is not None:
        try:
            return max(1, min(100, int(raw)))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_SESSION_MAX_LIVE", "AWB_CC_MGR_MAX_LIVE_SESSIONS", "CC_MGR_MAX_LIVE_SESSIONS")
    if env:
        try:
            return max(1, min(100, int(env)))
        except ValueError:
            pass
    return 5


def sessions_idle_ms() -> int:
    """Idle threshold (ms) after which a live session may be reclaimed, both engines."""
    raw = _read_sessions_policy(KEY_SESSIONS_IDLE, _LEGACY_CCMGR_IDLE)
    if raw is not None:
        try:
            return max(10_000, min(86_400_000, int(raw)))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_SESSION_IDLE_MS", "AWB_CC_MGR_SESSION_IDLE_MS", "CC_MGR_SESSION_IDLE_MS")
    if env:
        try:
            return max(10_000, min(86_400_000, int(env)))
        except ValueError:
            pass
    return 1_800_000


def sessions_reap_interval_ms() -> int:
    """How often the node's session reclaim scanner runs, both engines."""
    raw = _read_sessions_policy(KEY_SESSIONS_REAP, _LEGACY_CCMGR_REAP)
    if raw is not None:
        try:
            return max(1_000, min(3_600_000, int(raw)))
        except (TypeError, ValueError):
            pass
    env = _env_str(
        "AWB_SESSION_REAP_INTERVAL_MS",
        "AWB_CC_MGR_IDLE_REAP_INTERVAL_MS",
        "CC_MGR_IDLE_REAP_INTERVAL_MS",
    )
    if env:
        try:
            return max(1_000, min(3_600_000, int(env)))
        except ValueError:
            pass
    return 60_000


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


def ssh_upload_enabled() -> bool:
    """Allow uploading local files into an ssh:// project's remote directory.

    Default off: unlike an AWB workspace, the destination is a machine Beatrice
    does not own, so writing to it is an explicit admin decision.
    """
    raw = _unwrap(_read(KEY_UPLOAD_SSH))
    if isinstance(raw, bool):
        return raw
    if raw is not None:
        text = str(raw).strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
    env = _env_str("AWB_UPLOAD_SSH_ENABLED")
    if env:
        return env.lower() not in ("0", "false", "no", "off")
    return False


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


def token_quota_5h() -> int:
    """没单独配的账号，每档 5 小时的默认 token 上限。0 = 不限（默认）。"""
    raw = _unwrap(_read(KEY_TOKEN_QUOTA_5H))
    if raw is None:
        raw = _env_str("AWB_TOKEN_QUOTA_5H") or None
    if raw is None:
        return 0
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return 0
    return n if 0 <= n <= TOKEN_QUOTA_MAX else 0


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
        # 档位不再是人工覆盖项：存量数据里可能还留着，剥掉，免得旧值继续生效
        # （档位真值走 models.effort_probes，见 effort_probe()）。
        entry.pop("efforts", None)
        entry.pop("default_effort", None)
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


def default_model_group() -> str:
    """没挂组的账号落到哪个分组；空 = 不兜底 = 全放行。"""
    raw = _unwrap(_read(KEY_MODEL_DEFAULT_GROUP))
    return str(raw).strip() if isinstance(raw, str) else ""


def model_groups() -> dict[str, dict[str, list[str]]]:
    """CP 推下来的模型分组：``{分组 id: {engine: [模型 id]}}``。

    也吃旧格式 ``{分组 id: [模型 id]}``（engine 维度上线前推的）。旧格式对**两个
    引擎都生效**：那时两套目录本就共享同一份 id 清单与同一套分组，只归 claude 会
    让 Codex 用户在下推完成前拿到空清单。CP 与节点滚动升级期间节点可能先读到这份
    旧副本。
    """
    raw = _unwrap(_read(KEY_MODEL_GROUPS))
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, list[str]]] = {}
    for gid, value in raw.items():
        gid = str(gid or "").strip()
        if not gid:
            continue
        if isinstance(value, list):
            ids = [mid for mid in (str(m).strip() for m in value) if mid]
            out[gid] = {engine: list(ids) for engine in VALID_ENGINES}
            continue
        if not isinstance(value, dict):
            continue
        per_engine: dict[str, list[str]] = {}
        for engine, model_ids in value.items():
            eng = str(engine or "").strip().lower()
            if eng not in VALID_ENGINES or not isinstance(model_ids, list):
                continue
            per_engine[eng] = [mid for mid in (str(m).strip() for m in model_ids) if mid]
        out[gid] = per_engine
    return out


def model_overrides(engine: str = DEFAULT_ENGINE) -> dict[str, dict[str, Any]]:
    """某个引擎的管理端模型覆盖：``{model_id: {...}}``。

    CP 推下来的是 ``{engine: {model_id: {...}}}``；也吃旧格式 ``{model_id: {...}}``
    （engine 维度上线前推的），旧格式一律当 claude。
    """
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_MODEL_OVERRIDES))
    if not isinstance(raw, dict):
        return {}
    if any(isinstance(key, str) and key in VALID_ENGINES for key in raw):
        scoped: Any = raw.get(eng) if isinstance(raw.get(eng), dict) else {}
    else:
        # 旧格式：不分引擎的扁平字典，只属于 claude。非 claude 的调用要拿空表 ——
        # 原样返回会让 Codex 目录读到 Claude 的覆盖，正是这次要消除的串味。
        scoped = raw if eng == DEFAULT_ENGINE else {}
    if not isinstance(scoped, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for mid, val in scoped.items():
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
        if val.get("oneshot"):
            entry["oneshot"] = True
        if val.get("manual"):
            entry["manual"] = True
        if entry:
            out[mid] = entry
    return out


def _current_probe_version() -> int:
    """当前探测方法学版本。懒导入避免 models↔effort_probe 的循环。"""
    from awb_common.engine.effort_probe import PROBE_VERSION

    return PROBE_VERSION


def _probe_entry_current(entry: Any, current: int) -> bool:
    """这条探测结果是不是当前方法学版本算出来的。

    方法学变了（例如 v2 起区分「档位集合」与「原生通道认不认 effort」），旧版本算出的
    结论就是错的，按「没探过」处理回落上报 / 启发式，不能让它继续挂在管理端。
    """
    return isinstance(entry, dict) and entry.get("probe_version") == current


def effort_probe(model_id: str, *, engine: str = DEFAULT_ENGINE) -> dict[str, Any] | None:
    """某引擎下这个模型的档位探测结果（``None`` = 还没探过 / 旧版本结果）。

    探测是上游实测，属于「拿请求问出来的事实」，优先级高于网关上报和启发式。控制面
    探测后经 runtime.config 下发到节点，节点只读。
    """
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    if not isinstance(raw, dict):
        return None
    scoped = raw.get(eng)
    if not isinstance(scoped, dict):
        return None
    entry = scoped.get(str(model_id or "").strip())
    if not _probe_entry_current(entry, _current_probe_version()):
        return None
    return dict(entry)


def effort_probes(engine: str = DEFAULT_ENGINE) -> dict[str, dict[str, Any]]:
    """某引擎下全部探测结果：``{model_id: {...}}``（只含当前方法学版本）。"""
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    if not isinstance(raw, dict):
        return {}
    scoped = raw.get(eng)
    if not isinstance(scoped, dict):
        return {}
    current = _current_probe_version()
    return {
        str(mid): dict(val)
        for mid, val in scoped.items()
        if _probe_entry_current(val, current)
    }


def set_effort_probes(
    engine: str,
    results: dict[str, dict[str, Any]],
    *,
    replace: bool = False,
    actor: str = "admin",
) -> None:
    """写入某引擎的档位探测结果。

    ``replace=True`` 时整桶替换（一次「探测全部」的结果就是完整快照）；默认按模型合并，
    单模型重探不会把别的模型结果冲掉。探测写的是实测缓存，与人工覆盖分开存。
    """
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    if not isinstance(results, dict):
        raise ValueError("effort probe results must be an object")
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    store: dict[str, dict[str, Any]] = {}
    if isinstance(raw, dict):
        store = {
            str(key): dict(val)
            for key, val in raw.items()
            if str(key) in VALID_ENGINES and isinstance(val, dict)
        }
    scoped = {} if replace else dict(store.get(eng) or {})
    for mid, entry in results.items():
        mid = str(mid or "").strip()
        if not mid or not isinstance(entry, dict):
            continue
        scoped[mid] = dict(entry)
    store[eng] = scoped
    _write(KEY_EFFORT_PROBES, {key: val for key, val in store.items() if val}, actor=actor)


def clear_effort_probes(*, engine: str | None = None, actor: str = "admin") -> None:
    """清空探测结果（单引擎或全部）。档位随即回落到网关上报 / 启发式。"""
    if engine is None:
        _delete(KEY_EFFORT_PROBES)
        return
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    if not isinstance(raw, dict):
        return
    store = {
        str(key): dict(val)
        for key, val in raw.items()
        if str(key) in VALID_ENGINES and isinstance(val, dict) and str(key) != eng
    }
    _write(KEY_EFFORT_PROBES, {key: val for key, val in store.items() if val}, actor=actor)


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
    # 档位不再是人工配置项：走 models.effort_probes（探测真值）。旧 wire 里带
    # efforts/default_effort 的条目一律忽略，让旧配置在滚动升级期间自然失效。
    if val.get("oneshot"):
        entry["oneshot"] = True
    if val.get("manual"):
        entry["manual"] = True
    return entry


def _raw_model_overrides() -> dict[str, dict[str, dict[str, Any]]]:
    """把存的原始值规整成 ``{engine: {model_id: {...}}}``。

    旧格式 ``{model_id: {...}}``（engine 维度上线前）当 claude。
    """
    raw = _unwrap(_read(KEY_MODEL_OVERRIDES))
    if not isinstance(raw, dict):
        return {}
    if not any(isinstance(key, str) and key in VALID_ENGINES for key in raw):
        return {DEFAULT_ENGINE: raw}
    return {
        str(eng): value
        for eng, value in raw.items()
        if str(eng) in VALID_ENGINES and isinstance(value, dict)
    }


def _persist_model_overrides(
    overrides: dict[str, dict[str, dict[str, Any]]], *, actor: str
) -> None:
    # 只保留非空引擎桶：全空就整键删掉，别在库里留一个 {claude: {}, codex: {}} 空壳。
    trimmed = {eng: entries for eng, entries in overrides.items() if entries}
    if trimmed:
        _write(KEY_MODEL_OVERRIDES, trimmed, actor=actor)
    else:
        _delete(KEY_MODEL_OVERRIDES)


def set_model_override(
    model_id: str,
    *,
    engine: str = DEFAULT_ENGINE,
    context_window: int | None = None,
    display_name: str | None = None,
    manual: bool | None = None,
    actor: str = "admin",
) -> None:
    """Upsert one model override for one engine. None keeps the existing value.

    只剩显示名、上下文窗口与「手工添加」标记 —— 档位不再是人工配置项（见
    ``effort_probe``）。``manual=True`` 让该模型即使上游没供也计入目录。
    """
    eng = str(engine or "").strip().lower()
    if eng not in VALID_ENGINES:
        raise ValueError(f"model_override.engine must be one of {VALID_ENGINES}")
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
    overrides = _raw_model_overrides()
    per_engine = dict(overrides.get(eng) or {})
    entry = dict(per_engine.get(mid) or {})
    # 滚动升级：存量条目里可能还留着人工档位，顺手剥掉，避免旧值继续生效。
    entry.pop("efforts", None)
    entry.pop("default_effort", None)
    if context_window is not None:
        entry["context_window"] = context_window
    if display_name is not None:
        if display_name:
            entry["display_name"] = display_name
        else:
            entry.pop("display_name", None)
    if manual is not None:
        if manual:
            entry["manual"] = True
        else:
            entry.pop("manual", None)
    if not entry:
        per_engine.pop(mid, None)
    else:
        per_engine[mid] = entry
    overrides[eng] = per_engine
    _persist_model_overrides(overrides, actor=actor)


def delete_model_override(
    model_id: str, *, engine: str = DEFAULT_ENGINE, actor: str = "admin"
) -> bool:
    mid = str(model_id or "").strip()
    if not mid:
        return False
    eng = str(engine or "").strip().lower()
    if eng not in VALID_ENGINES:
        raise ValueError(f"model_override.engine must be one of {VALID_ENGINES}")
    overrides = _raw_model_overrides()
    per_engine = overrides.get(eng) or {}
    if mid not in per_engine:
        return False
    per_engine = dict(per_engine)
    per_engine.pop(mid, None)
    overrides[eng] = per_engine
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
        },
        "oneshot": {
            engine: (oneshot_model(engine) or None) for engine in VALID_ENGINES
        },
        "session_policy": {
            "max_live": sessions_max_live(),
            "idle_ms": sessions_idle_ms(),
            "reap_interval_ms": sessions_reap_interval_ms(),
            "scope": "claude+codex",
        },
        "upload": {
            "max_bytes": upload_max_bytes(),
            "ssh_enabled": ssh_upload_enabled(),
        },
        "workspace": {
            "quota_enabled": workspace_quota_enabled(),
            "quota_bytes": workspace_quota_bytes(),
            "quota_min_bytes": WORKSPACE_QUOTA_BYTES_MIN,
            "quota_max_bytes": WORKSPACE_QUOTA_BYTES_MAX,
        },
        "token_quota": {
            "quota_5h": token_quota_5h(),
            "quota_max": TOKEN_QUOTA_MAX,
        },
        "gitlab": {
            "base_url": gitlab_base_url() or None,
            "project_path": gitlab_project_path() or None,
            "token": gitlab_key or None,
            "token_configured": bool(gitlab_key),
            "token_fingerprint": _fingerprint(gitlab_key) if gitlab_key else None,
            "configured": gitlab_configured(),
        },
        "model_overrides": {
            engine: model_overrides(engine) for engine in VALID_ENGINES
        },
        "sources": {
            "public_base_url": _source(
                KEY_PUBLIC_BASE_URL,
                bool(_settings_attr("public_base_url") or _env_str("AWB_PUBLIC_BASE_URL")),
            ),
            "gateway_base_url": _source(KEY_GATEWAY_BASE, bool(_env_str("ANTHROPIC_BASE_URL"))),
            "gateway_api_key": "db" if key_in_db else ("env" if key_in_env else "missing"),
            "sessions_max_live": _source(
                KEY_SESSIONS_MAX,
                bool(_env_str("AWB_SESSION_MAX_LIVE", "AWB_CC_MGR_MAX_LIVE_SESSIONS", "CC_MGR_MAX_LIVE_SESSIONS"))
                or _unwrap(_read(_LEGACY_CCMGR_MAX)) is not None,
            ),
            "sessions_idle_ms": _source(
                KEY_SESSIONS_IDLE,
                bool(_env_str("AWB_SESSION_IDLE_MS", "AWB_CC_MGR_SESSION_IDLE_MS", "CC_MGR_SESSION_IDLE_MS"))
                or _unwrap(_read(_LEGACY_CCMGR_IDLE)) is not None,
            ),
            "sessions_reap_interval_ms": _source(
                KEY_SESSIONS_REAP,
                bool(
                    _env_str(
                        "AWB_SESSION_REAP_INTERVAL_MS",
                        "AWB_CC_MGR_IDLE_REAP_INTERVAL_MS",
                        "CC_MGR_IDLE_REAP_INTERVAL_MS",
                    )
                )
                or _unwrap(_read(_LEGACY_CCMGR_REAP)) is not None,
            ),
            "upload_max_bytes": _source(
                KEY_UPLOAD_MAX,
                bool(_settings_attr("upload_max_bytes") or _env_str("AWB_UPLOAD_MAX_BYTES")),
            ),
            "upload_ssh_enabled": _source(
                KEY_UPLOAD_SSH, bool(_env_str("AWB_UPLOAD_SSH_ENABLED"))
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
            "token_quota_5h": _source(
                KEY_TOKEN_QUOTA_5H, bool(_env_str("AWB_TOKEN_QUOTA_5H"))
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

    if "sessions_max_live" in patch and patch["sessions_max_live"] is not None:
        n = int(patch["sessions_max_live"])
        if n < 1 or n > 100:
            raise ValueError("sessions_max_live must be 1-100")
        _write(KEY_SESSIONS_MAX, n, actor=actor)
        changed.append("sessions_max_live")

    if "sessions_idle_ms" in patch and patch["sessions_idle_ms"] is not None:
        n = int(patch["sessions_idle_ms"])
        if n < 10_000 or n > 86_400_000:
            raise ValueError("sessions_idle_ms must be 10000-86400000")
        _write(KEY_SESSIONS_IDLE, n, actor=actor)
        changed.append("sessions_idle_ms")

    if "sessions_reap_interval_ms" in patch and patch["sessions_reap_interval_ms"] is not None:
        n = int(patch["sessions_reap_interval_ms"])
        if n < 1_000 or n > 3_600_000:
            raise ValueError("sessions_reap_interval_ms must be 1000-3600000")
        _write(KEY_SESSIONS_REAP, n, actor=actor)
        changed.append("sessions_reap_interval_ms")

    if "upload_max_bytes" in patch and patch["upload_max_bytes"] is not None:
        n = int(patch["upload_max_bytes"])
        if n < UPLOAD_MAX_BYTES_MIN or n > UPLOAD_MAX_BYTES_MAX:
            raise ValueError(
                f"upload_max_bytes must be {UPLOAD_MAX_BYTES_MIN}-{UPLOAD_MAX_BYTES_MAX}"
            )
        _write(KEY_UPLOAD_MAX, n, actor=actor)
        changed.append("upload_max_bytes")

    if "upload_ssh_enabled" in patch and patch["upload_ssh_enabled"] is not None:
        raw = patch["upload_ssh_enabled"]
        if isinstance(raw, bool):
            enabled = raw
        else:
            enabled = str(raw).strip().lower() not in ("0", "false", "no", "off")
        _write(KEY_UPLOAD_SSH, enabled, actor=actor)
        changed.append("upload_ssh_enabled")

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

    if "token_quota_5h" in patch and patch["token_quota_5h"] is not None:
        n = int(patch["token_quota_5h"])
        if n < 0 or n > TOKEN_QUOTA_MAX:
            raise ValueError(f"token_quota_5h must be 0-{TOKEN_QUOTA_MAX}")
        _write(KEY_TOKEN_QUOTA_5H, n, actor=actor)
        changed.append("token_quota_5h")

    if "model_overrides" in patch and patch["model_overrides"] is not None:
        raw = patch["model_overrides"]
        if not isinstance(raw, dict):
            raise ValueError("model_overrides must be an object of {engine: {model_id: {...}}}")
        # 已按引擎分（CP 推下来 / 本地写入都走这条）；旧格式 {model_id: {...}} 也吃，
        # 一律当 claude。
        if any(isinstance(key, str) and key in VALID_ENGINES for key in raw):
            normalized: dict[str, dict[str, dict[str, Any]]] = {}
            for engine, per_engine in raw.items():
                eng = str(engine or "").strip().lower()
                if eng not in VALID_ENGINES or not isinstance(per_engine, dict):
                    continue
                entries: dict[str, dict[str, Any]] = {}
                for mid, val in per_engine.items():
                    mid = str(mid or "").strip()
                    if not mid or not isinstance(val, dict):
                        continue
                    entries[mid] = _normalize_override_entry(mid, val)
                if entries:
                    normalized[eng] = entries
        else:
            entries = {}
            for mid, val in raw.items():
                mid = str(mid or "").strip()
                if not mid or not isinstance(val, dict):
                    continue
                entries[mid] = _normalize_override_entry(mid, val)
            normalized = {DEFAULT_ENGINE: entries} if entries else {}
        _persist_model_overrides(normalized, actor=actor)
        changed.append("model_overrides")

    if "effort_probes" in patch and patch["effort_probes"] is not None:
        raw = patch["effort_probes"]
        if not isinstance(raw, dict):
            raise ValueError("effort_probes must be an object of {engine: {model_id: {...}}}")
        # 控制面探测完把整份结果推下来；节点侧只读。形状与 model_overrides 同源，
        # 但存的是上游实测，与人工覆盖分开。
        store: dict[str, dict[str, Any]] = {}
        for engine, per_engine in raw.items():
            eng = str(engine or "").strip().lower()
            if eng not in VALID_ENGINES or not isinstance(per_engine, dict):
                continue
            entries: dict[str, dict[str, Any]] = {}
            for mid, val in per_engine.items():
                mid = str(mid or "").strip()
                if not mid or not isinstance(val, dict):
                    continue
                entries[mid] = dict(val)
            if entries:
                store[eng] = entries
        if store:
            _write(KEY_EFFORT_PROBES, store, actor=actor)
        else:
            _delete(KEY_EFFORT_PROBES)
        changed.append("effort_probes")

    if "model_groups" in patch and patch["model_groups"] is not None:
        raw = patch["model_groups"]
        if not isinstance(raw, dict):
            raise ValueError("model_groups must be an object of {group_id: {engine: [model_id]}}")
        groups: dict[str, dict[str, list[str]]] = {}
        for gid, value in raw.items():
            gid = str(gid or "").strip()
            if not gid:
                continue
            if isinstance(value, list):
                # 旧格式 {group_id: [model_id]}，当 claude。
                ids = [mid for mid in (str(m).strip() for m in value) if mid]
                groups[gid] = {DEFAULT_ENGINE: ids}
                continue
            if not isinstance(value, dict):
                continue
            per_engine: dict[str, list[str]] = {}
            for engine, model_ids in value.items():
                eng = str(engine or "").strip().lower()
                if eng not in VALID_ENGINES or not isinstance(model_ids, list):
                    continue
                per_engine[eng] = [mid for mid in (str(m).strip() for m in model_ids) if mid]
            groups[gid] = per_engine
        _write(KEY_MODEL_GROUPS, groups, actor=actor)
        changed.append("model_groups")

    if "default_model_group_id" in patch:
        raw = patch["default_model_group_id"]
        _write(KEY_MODEL_DEFAULT_GROUP, str(raw).strip() if raw else "", actor=actor)
        changed.append("default_model_group_id")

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
    # Claude 的模型别名路由随网关实时清单走(见 models.alias_models);网关没给
    # 清单时一个都不设 —— 与其塞一个猜出来的模型名,不如让 Claude 自己报错。
    from awb_common.engine import models as _models

    aliases = _models.alias_models()
    for name in ("ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
                 "ANTHROPIC_DEFAULT_HAIKU_MODEL"):
        if name in aliases:
            os.environ[name] = aliases[name]
        else:
            os.environ.pop(name, None)
    os.environ.pop("ANTHROPIC_MODEL", None)
    # 会话策略:上限跨两个引擎共享(配置 N = Claude+Codex 合计 N),由**节点**统一
    # 裁决(见节点收回扫描)——只有节点能同时看到两边。cc-mgr 那份上限保留、值设成
    # 同一个 N:它是「Claude 自己不超过 N」的同步快闸,和节点的「合计不超过 N」不冲突
    # (节点是超集,淘汰同样是 LRU)。空闲回收同理,两个引擎共用同一个空闲阈值。
    os.environ["AWB_CC_MGR_MAX_LIVE_SESSIONS"] = str(sessions_max_live())
    os.environ["CC_MGR_MAX_LIVE_SESSIONS"] = str(sessions_max_live())
    os.environ["AWB_CC_MGR_SESSION_IDLE_MS"] = str(sessions_idle_ms())
    os.environ["CC_MGR_SESSION_IDLE_MS"] = str(sessions_idle_ms())
    os.environ["AWB_CC_MGR_IDLE_REAP_INTERVAL_MS"] = str(sessions_reap_interval_ms())
    os.environ["CC_MGR_IDLE_REAP_INTERVAL_MS"] = str(sessions_reap_interval_ms())
    # 节点自己的回收扫描读这三个引擎中立值。
    os.environ["AWB_SESSION_MAX_LIVE"] = str(sessions_max_live())
    os.environ["AWB_SESSION_IDLE_MS"] = str(sessions_idle_ms())
    os.environ["AWB_SESSION_REAP_INTERVAL_MS"] = str(sessions_reap_interval_ms())
    os.environ["AWB_UPLOAD_MAX_BYTES"] = str(upload_max_bytes())
    os.environ["AWB_UPLOAD_SSH_ENABLED"] = "true" if ssh_upload_enabled() else "false"
    os.environ["AWB_WORKSPACE_QUOTA_ENABLED"] = "true" if workspace_quota_enabled() else "false"
    os.environ["AWB_WORKSPACE_QUOTA_BYTES"] = str(workspace_quota_bytes())
    os.environ["AWB_TOKEN_QUOTA_5H"] = str(token_quota_5h())


def apply_live(*, settings: Any | None = None, admin: Any | None = None) -> None:
    """Mutate in-process Settings / AdminService without restart."""
    target = settings if settings is not None else _settings
    if target is not None:
        target.public_base_url = public_base_url()
        target.upload_max_bytes = upload_max_bytes()
        target.workspace_quota_enabled = workspace_quota_enabled()
        target.workspace_quota_bytes = workspace_quota_bytes()
    if admin is not None:
        admin.public_base_url = public_base_url()
