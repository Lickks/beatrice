"""Gateway model discovery for AWB Server.

Fetches OpenAI-compatible ``/v1/models`` from ANTHROPIC_BASE_URL (lab gateway)
and falls back to configured ANTHROPIC_MODEL when the probe fails.
"""

from __future__ import annotations

import json
import os
import re
import time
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

# 全量合法档位（CLAUDE_EFFORTS 之外追加 xhigh / max —— Claude Code 支持、桌面端
# maker-core 的 CLAUDE_EFFORTS 同款）。网关只上报子集时从这份表里取 displayName。
EFFORT_LEVELS: dict[str, str] = {
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "Extra High",
    "max": "Max",
}

# 按模型 id 的启发式档位兜底（网关 capabilities 缺失时）。轻量模型(flash / lite /
# mini / haiku / nano)给三段，其余按当代旗舰给五段 —— 与桌面端
# model-discovery/anthropic 的 fallbackEffortBaseline 同策略。
_LITE_MODEL_PATTERN = re.compile(r"(?:flash|lite|mini|haiku|nano)\b")
HEURISTIC_FULL_EFFORTS: list[str] = ["low", "medium", "high", "xhigh", "max"]
HEURISTIC_LITE_EFFORTS: list[str] = ["low", "medium", "high"]
DEFAULT_EFFORT = "medium"


def operator_may_use_model(operator_id: str | None, model_id: str) -> bool:
    """网关代理的模型闸门：这个 operator 能不能打这个模型。

    代理是服务端唯一看得到模型 id 的地方（桌面到 cc-mgr 是纯字节管道），所以真正的
    门在这里；目录过滤只是让选择器不列出来。

    失败姿态是分开的：
    - **平台没配任何分组** → 一律放行，包括认不出人的请求（保持改造前的行为）
    - **配了分组但认不出发请求的人** → 拒绝。token 由代理按 operator 签发，认不出
      说明有人换了 env 想绕过分组
    - **读 operator 失败**（DB 抖动等）→ 放行。这是产品级授权，不是隔离边界，
      不能因为一次查询失败把所有人的会话打死
    """
    from . import platform_settings as ps

    if not ps.model_groups():
        return True
    if not operator_id:
        return False
    store = ps._store
    if store is None or not hasattr(store, "get_operator"):
        return True
    try:
        operator = store.get_operator(operator_id)
    except Exception:  # noqa: BLE001
        return True
    if operator is None:
        return True
    allowed = allowed_model_ids(operator)
    return allowed is None or model_id in allowed


def is_lite_model(model_id: str) -> bool:
    """轻量档模型（flash / lite / mini / haiku / nano）。"""
    return bool(_LITE_MODEL_PATTERN.search((model_id or "").lower()))


def _heuristic_efforts(model_id: str) -> list[str]:
    return HEURISTIC_LITE_EFFORTS if is_lite_model(model_id) else HEURISTIC_FULL_EFFORTS


def _efforts_from_gateway_entry(raw: Any) -> list[str] | None:
    """Extract effort ids from a gateway model entry (Anthropic-compatible
    ``capabilities.efforts`` / ``effort_levels``, else top-level fields)."""
    caps = raw.get("capabilities")
    if isinstance(caps, dict):
        for key in ("efforts", "effort_levels"):
            val = caps.get(key)
            if isinstance(val, list):
                return _valid_efforts(val)
    for key in ("efforts", "effort_levels"):
        val = raw.get(key)
        if isinstance(val, list):
            return _valid_efforts(val)
    return None


def _valid_efforts(raw: list[Any]) -> list[str]:
    """Filter raw effort values to legal ids, de-duplicated, order-preserving."""
    out: list[str] = []
    for item in raw:
        if isinstance(item, str):
            eid = item.strip()
        elif isinstance(item, dict):
            eid = str(item.get("id") or item.get("name") or "").strip()
        else:
            continue
        if eid in EFFORT_LEVELS and eid not in out:
            out.append(eid)
    return out


def _effective_efforts(model_id: str, reported: Any = None) -> list[str]:
    """Resolve per-model effort levels: admin override > gateway-reported > heuristic."""
    override = _override_for(model_id)
    if override and override.get("efforts"):
        return list(override["efforts"])
    reported_efforts = _efforts_from_gateway_entry(reported) if isinstance(reported, dict) else None
    if reported_efforts:
        return reported_efforts
    return _heuristic_efforts(model_id)


def _effective_default_effort(model_id: str, efforts: list[str] | None = None) -> str:
    """Resolve per-model default effort. Admin override wins; otherwise prefer
    ``high`` when available (matches desktop pickDefaultEffort), else the last
    (highest) legal level, else ``medium`` as a last resort."""
    override = _override_for(model_id)
    if override and override.get("default_effort"):
        return str(override["default_effort"])
    levels = efforts or _effective_efforts(model_id)
    if "high" in levels:
        return "high"
    if levels:
        return levels[-1]
    return DEFAULT_EFFORT


def _efforts_meta(override: dict[str, Any] | None, reported: Any) -> dict[str, Any]:
    """Per-model effort metadata for catalog entries / agent_capabilities."""
    override_efforts = override.get("efforts") if override else None
    if override_efforts:
        efforts = list(override_efforts)
    else:
        efforts = _efforts_from_gateway_entry(reported) if isinstance(reported, dict) else None
        if not efforts:
            mid = str((reported or {}).get("id") or "").strip() if isinstance(reported, dict) else ""
            efforts = _heuristic_efforts(mid)
    return {"efforts": efforts, "defaultEffort": _effective_default_effort(mid_for(reported), efforts)}


def mid_for(reported: Any) -> str:
    """Best-effort model id from a raw gateway entry (used by effort fallbacks)."""
    if isinstance(reported, dict):
        return str(reported.get("id") or reported.get("model") or reported.get("name") or "").strip()
    return ""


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
    # shutil.which() walks PATH every call; agent_capabilities runs it per
    # session-open RPC and it was measurably slow/unstable inside uvicorn.
    # Cache the resolved path — the binary location is static for a container.
    key = (env_name, raw)
    hit = _resolve_absolute_cache.get(key)
    if hit is not None:
        return hit or None
    resolved = shutil.which(raw)
    _resolve_absolute_cache[key] = resolved or ""
    return resolved or None


_resolve_absolute_cache: dict[tuple[str, str], str] = {}


def _claude_code_version() -> str | None:
    """本节点实测的 claude 版本;探不到返回 None(engine_auth 内部按进程缓存)。"""
    from . import engine_auth

    return engine_auth.detect_claude_code_version()


def _upload_max_bytes() -> int:
    """Admin-configurable upload cap; falls back to 500MB."""
    from . import platform_settings as ps

    return ps.upload_max_bytes()


def alias_models() -> dict[str, str]:
    """Claude Code 的模型别名路由(``ANTHROPIC_DEFAULT_{SONNET,HAIKU,OPUS}_MODEL``)。

    Claude 内部按 sonnet / haiku / opus 这三个别名要模型(子代理、压缩等碎活走
    haiku)。网关里没有这些名字,不映射的话 Claude 会拿真实的 ``claude-*-haiku-*``
    去打网关、必然 404 —— 所以必须给出映射。

    取值只认**网关此刻真有的模型**:haiku 取第一个轻量档(没有就退回第一个),
    sonnet / opus 取第一个。管理端指定了辅助模型时,haiku 用它 —— 那本来就是
    「一个便宜且确认能用的模型」,语义正好对上。

    网关清单拿不到时返回空 dict:宁可不设,也不要把一个猜出来的模型名塞进每个
    Claude 子进程。
    """
    from . import platform_settings as ps

    ids = gateway_model_ids()
    if not ids:
        return {}
    # sonnet / opus 是大模型别名,haiku 是小模型别名 —— 按档位分,不要都取清单第一个
    # (网关清单顺序是任意的,第一个可能正好是个 flash)。某一档为空时互相顶上。
    lite = next((mid for mid in ids if is_lite_model(mid)), None)
    full = next((mid for mid in ids if not is_lite_model(mid)), None)
    primary = full or lite
    lite = lite or primary
    pinned = ps.oneshot_model()
    if pinned and pinned in ids:
        lite = pinned
    return {
        "ANTHROPIC_DEFAULT_SONNET_MODEL": primary,
        "ANTHROPIC_DEFAULT_OPUS_MODEL": primary,
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": lite,
    }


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


def allowed_model_ids(operator: Any) -> set[str] | None:
    """这个 operator 能用的模型 id；``None`` = 不限制。

    谁能用哪些模型，只由模型分组决定。没挂组、或挂的组在平台配置里查不到
    （CP 还没把新分组推下来），一律返回 None 走全放行 —— 上线那一刻不能让全员断供。
    显式配成空清单的分组返回空集合，那是管理员的选择，不是没配。
    """
    from . import platform_settings as ps

    group_id = str(getattr(operator, "model_group_id", "") or "").strip()
    if not group_id:
        return None
    groups = ps.model_groups()
    if group_id not in groups:
        return None
    return set(groups[group_id])


def _effective_context_window(model_id: str, reported: Any = None) -> int:
    """Resolve context window: admin override > gateway-reported > known > default."""
    from . import platform_settings as ps

    override = _override_for(model_id)
    if override and override.get("context_window"):
        return ps.normalize_context_window(model_id, int(override["context_window"]))
    if reported is not None:
        try:
            ctx = int(reported)
            if ctx > 0:
                return ps.normalize_context_window(model_id, ctx)
        except (TypeError, ValueError):
            pass
    known = _known_context_window(model_id)
    if known:
        return ps.normalize_context_window(model_id, known)
    return DEFAULT_CONTEXT_WINDOW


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
    from . import platform_settings as ps

    override = _override_for(model_id)
    if override and override.get("context_window"):
        return ps.normalize_context_window(model_id, int(override["context_window"]))
    known = _known_context_window(model_id)
    return ps.normalize_context_window(model_id, known) if known else None


def claude_runtime_model_id(model_id: str) -> str:
    """Return the model id sent by the real gateway-backed Claude runtime."""
    window = resolved_context_window(model_id)
    if window and window >= 1_000_000:
        return f"{model_id}[1m]"
    return model_id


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
            "efforts": _effective_efforts(mid, None),
            "default_effort": _effective_default_effort(mid),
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
    efforts = _effective_efforts(mid, raw)
    return {
        "id": mid,
        "name": _effective_display_name(mid, name),
        "display_name": _effective_display_name(mid, name),
        "context_window": context_window,
        "efforts": efforts,
        "default_effort": _effective_default_effort(mid, efforts),
        "mode": mode,
        "override": bool(_override_for(mid)),
    }


# Gateway model list TTL. The gateway probe is a full HTTP round-trip to
# ANTHROPIC_BASE_URL and every session open triggers model_list +
# agent_capabilities; without a cache the first message of a reconnected
# session pays 2-5s for an unchanged model list. 30s was too short: users
# typically space messages >30s apart, so every message re-hit the gateway.
# 5min keeps the list fresh (admin/gateway reconfig) while making the cache
# actually useful across consecutive messages.
_GATEWAY_MODELS_CACHE_TTL_SEC = 300.0
# (monotonic timestamp, (models, error)); only successful probes are cached and
# retained as last-known-good after TTL expiry.
_gateway_models_cache: tuple[float, tuple[list[dict[str, Any]], str | None]] | None = None


def gateway_model_ids() -> list[str]:
    """网关实时清单里的模型 id —— 网关能不能真的路由,只有它说了算。

    与 ``list_models()`` 的区别是**不含**管理端手工添加的模型:那些网关不一定供得
    出来,照发必然 404/503。挑辅助模型、别名路由这类「随便哪个能用的都行」的场景
    必须用这份,不能用目录。

    不按模型分组过滤:别名路由和辅助模型是平台内部挑一个便宜且能用的模型干碎活,
    用户在选择器里选不到它,跟着分组走只会让某些分组的人连子代理都起不来。
    """
    models, _ = _fetch_gateway_models()
    ids = [str(entry.get("id") or "").strip() for entry in models if isinstance(entry, dict)]
    return [mid for mid in ids if mid]


def invalidate_gateway_models_cache() -> None:
    """Drop cached gateway models after endpoint credentials change."""
    global _gateway_models_cache
    _gateway_models_cache = None


def invalidate_model_catalogs() -> None:
    """Drop both mode catalogs so a switch cannot reuse the other mode's list."""
    from . import engine_auth

    invalidate_gateway_models_cache()
    engine_auth.invalidate_subscription_catalog_cache()


def _fetch_gateway_models(
    timeout_sec: float = 5.0, *, force_refresh: bool = False
) -> tuple[list[dict[str, Any]], str | None]:
    global _gateway_models_cache
    now = time.monotonic()
    if not force_refresh and _gateway_models_cache is not None:
        cached_at, value = _gateway_models_cache
        if now - cached_at < _GATEWAY_MODELS_CACHE_TTL_SEC:
            # 必须发拷贝:list_models 会往返回的列表里 insert 默认模型、跑
            # apply_admin_overrides、再 sort。直接交出缓存对象等于让它把「网关到底
            # 有哪些模型」这个事实污染掉 —— 下一个读缓存的人会看到一个网关根本没有
            # 的模型,而这正是挑辅助模型时必须能区分开的那件事。
            models, error = value
            return [dict(entry) for entry in models], error
    stale = _gateway_models_cache[1][0] if _gateway_models_cache is not None else []

    def failed(error: str) -> tuple[list[dict[str, Any]], str]:
        return ([dict(m) for m in stale] if stale else []), error

    base = _gateway_base()
    if not base:
        return failed("ANTHROPIC_BASE_URL not set")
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
        return failed(f"gateway HTTP {e.code}")
    except Exception as e:  # noqa: BLE001 — probe must never crash RPC
        return failed(f"gateway probe failed: {e}")
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        return failed("gateway returned non-JSON")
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
    if not out:
        return failed("gateway returned no models")
    _gateway_models_cache = (now, (out, None))
    # 同上:缓存留原件,调用方拿拷贝。
    return [dict(entry) for entry in out], None


def _manual_override_models() -> list[dict[str, Any]]:
    """Entries for admin-configured models the gateway does NOT report."""
    from . import platform_settings as ps

    overrides = ps.model_overrides()
    out: list[dict[str, Any]] = []
    for mid, ov in overrides.items():
        display = _effective_display_name(mid, None)
        efforts = list(ov["efforts"]) if ov.get("efforts") else _heuristic_efforts(mid)
        out.append(
            {
                "id": mid,
                "name": display,
                "display_name": display,
                "context_window": _effective_context_window(mid, ov.get("context_window")),
                "efforts": efforts,
                "default_effort": _effective_default_effort(mid, efforts),
                "mode": "chat",
                "override": True,
            }
        )
    return out


def apply_admin_overrides(
    models: list[dict[str, Any]], *, inject_missing: bool = False
) -> list[dict[str, Any]]:
    """Stamp admin overrides onto a catalog in place.

    Gateway mode may inject ids the probe did not report (admin「添加模型」).
    Subscription mode only overlays attributes on ids already in the official
    catalog so a leftover gateway override cannot leak into the Claude list.
    """
    from . import platform_settings as ps

    ids = {str(m.get("id") or "") for m in models}
    if inject_missing:
        for entry in _manual_override_models():
            if entry["id"] not in ids:
                models.append(entry)
                ids.add(entry["id"])
    for entry in models:
        mid = str(entry.get("id") or "")
        ov = _override_for(mid)
        if not ov:
            if ps.is_claude_model_id(mid) and entry.get("context_window"):
                entry["context_window"] = ps.normalize_context_window(
                    mid, int(entry["context_window"])
                )
            continue
        if ov.get("context_window"):
            entry["context_window"] = ps.normalize_context_window(mid, int(ov["context_window"]))
        if ov.get("display_name"):
            entry["display_name"] = str(ov["display_name"])
            entry["name"] = str(ov["display_name"])
        if ov.get("efforts"):
            entry["efforts"] = list(ov["efforts"])
            entry["default_effort"] = _effective_default_effort(mid, list(ov["efforts"]))
        elif ov.get("default_effort"):
            entry["default_effort"] = str(ov["default_effort"])
        entry["override"] = True
    return models


def list_models(
    *,
    force_refresh: bool = False,
    operator: Any = None,
) -> dict[str, Any]:
    """RPC/HTTP payload: models + default + source.

    Branch on platform engine_auth mode:
    - gateway: probe ANTHROPIC_BASE_URL/v1/models (lab)
    - claude_subscription: official api.anthropic.com/v1/models (static fallback)

    ``operator`` 给出时按他的模型分组过滤 —— 客户端路径（model_list /
    agent_capabilities / 辅助模型）传;管理端目录不传,拿全量。两套认证模式走
    同一条过滤,分组绑的是模型 id,与模式无关。
    """
    from . import engine_auth

    allowed = allowed_model_ids(operator) if operator is not None else None

    def _visible(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if allowed is None:
            return entries
        return [m for m in entries if str(m.get("id") or "") in allowed]

    mode = engine_auth.get_mode()
    if mode == engine_auth.MODE_SUBSCRIPTION:
        meta = engine_auth.subscription_catalog_meta(force_refresh=force_refresh)
        models = _visible(
            apply_admin_overrides([dict(m) for m in meta["models"]], inject_missing=False)
        )
        st = engine_auth.status()
        return {
            "models": models,
            # 订阅模式同样没有「默认模型」：目录即事实，新会话取第一个。
            "default_model": None,
            "source": meta.get("source") or ("subscription" if st.ready else "subscription-unconfigured"),
            "gateway_base": None,
            "error": meta.get("error") or st.error,
            "permission_modes": CLAUDE_PERMISSION_MODES,
            "effort_levels": CLAUDE_EFFORTS,
            "engine": "claude",
            "auth_mode": mode,
        }

    if force_refresh:
        models, err = _fetch_gateway_models(force_refresh=True)
    else:
        models, err = _fetch_gateway_models()
    if models:
        source = "gateway-stale" if err else "gateway"
    else:
        # 以前这里叫 fallback,因为会合成一条默认模型顶上。现在目录就是空的,
        # 桌面据此显示「网关不可达」而不是列一个发过去会 404 的模型。
        source = "unavailable"
    # 网关清单就是全部事实。以前这里还会合成一条「默认模型」插到第 0 位 ——
    # 网关供不出来时那是个假条目:模型选择器会把它列出来、新会话默认选中它,
    # 发过去必然 404/503。清单为空时目录就是空的,由 error / source 告诉桌面
    # 「网关不可达」,而不是拿一个编出来的模型糊过去。
    # 兜底归一化：任何来源（网关 / 手工）漏掉 effort 字段时补齐，
    # 保证 list_models 输出永远带 per-model 档位。已带值的条目不动。
    for entry in models:
        if entry.get("efforts") is None:
            entry["efforts"] = _effective_efforts(str(entry.get("id") or ""), None)
        if entry.get("default_effort") is None:
            entry["default_effort"] = _effective_default_effort(
                str(entry.get("id") or ""), list(entry.get("efforts") or [])
            )
    apply_admin_overrides(models, inject_missing=True)
    models = _visible(models)
    models.sort(key=lambda m: m["id"])
    return {
        "models": models,
        # 网关模式没有「默认模型」这个概念:桌面新建会话取目录第一个。
        "default_model": None,
        "source": source,
        "gateway_base": _gateway_base() or None,
        "error": err,
        "permission_modes": CLAUDE_PERMISSION_MODES,
        "effort_levels": CLAUDE_EFFORTS,
        "engine": "claude",
        "auth_mode": mode,
    }


def agent_capabilities(agent: str = "claude-code", *, operator: Any = None) -> dict[str, Any]:
    """Claude-oriented capabilities for desktop PermissionSelector / ModelSelector."""
    catalog = list_models(operator=operator)
    available = [
        {
            "id": m["id"],
            "displayName": m.get("display_name") or m.get("name") or m["id"],
            "contextWindow": int(m.get("context_window") or 128_000),
            "efforts": m.get("efforts") or ["low", "medium", "high"],
            "defaultEffort": m.get("default_effort") or "medium",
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
            {"id": eid, "displayName": EFFORT_LEVELS[eid]}
            for eid in EFFORT_LEVELS
            if any(eid in (m.get("efforts") or []) for m in catalog["models"])
        ]
        or [{"id": e["id"], "displayName": e["display_name"]} for e in CLAUDE_EFFORTS],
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
        "auth_mode": catalog.get("auth_mode"),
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
        # 本节点 `claude --version` 的实测值,给桌面「关于」页显示。null = 没探到。
        # 桌面端不装本机 claude(AWB 产品模式短路了 agent-binaries),自己查只会
        # 永远显示「尚未就绪」——真正在跑的那份在这里。
        "claude_version": _claude_code_version(),
        # Admin-configurable single-file/archive upload cap (bytes). The desktop
        # packs local folders into a zip and enforces this cap before upload.
        "upload_max_bytes": _upload_max_bytes(),
        # AWB does not support session agent switch yet. Product plan mode is
        # desktop maker.setPlanMode on the live cc-mgr Session (or persist until
        # first spawn).
        "supportsSessionAgentSwitch": False,
        "supportsSessionAgentSwitchCas": False,
        "planMode": {"supported": True},
        "fork": {"supported": False, "reason": "not-implemented"},
        "rewind": {"supported": True},
        # Desktop ring / AWB Claude send /compact into the live cc-mgr query
        # (claude-input).
        "manualCompact": {"supported": True},
    }
