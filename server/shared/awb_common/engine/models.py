"""Gateway model discovery for AWB Server.

Fetches OpenAI-compatible ``/v1/models`` from ANTHROPIC_BASE_URL (lab gateway)
and falls back to configured ANTHROPIC_MODEL when the probe fails.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urljoin

from awb_common.engine import DEFAULT_ENGINE, ENGINE_CODEX, VALID_ENGINES

log = logging.getLogger("awb.engine.models")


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

# Codex 的权限模型是 approval policy + sandbox mode，不是 Claude 那套
# ask/acceptEdits/auto/bypassPermissions 四档。桌面侧 maker permissionMode 选择器对
# codex 只暴露 3 档（没有 acceptEdits），且展示文案不同 —— 取值抄自
# client/packages/maker-core/src/agents/codex/index.ts 的 CODEX_PERMISSION_MODES，
# 这是 codex 引擎真实接受、desktop 会原样发回来的 id，不是照 Claude 编的。
CODEX_PERMISSION_MODES: list[dict[str, str]] = [
    {
        "id": "ask",
        "display_name": "Default permissions",
        "description": "工作区内可读写，需要更多权限时询问",
    },
    {
        "id": "auto",
        "display_name": "Auto",
        "description": "工作区沙箱内自动执行，越界操作交给自动审查器；高风险操作可能拒绝或询问",
    },
    {
        "id": "bypassPermissions",
        "display_name": "Full access",
        "description": "可改任意文件、跑联网命令，免询问；风险高",
    },
]

# Codex 的 reasoning effort 档位，同样抄自 index.ts 的 CODEX_EFFORTS —— 6 档
# (low/medium/high/xhigh/max/ultra)，没有「minimal」：协议层 ReasoningEffort 虽然
# 定义了 minimal，但 index.ts 的 clampEffortForCodex 会把 minimal 收敛到 low
# （只有两个白名单模型例外），因此不作为通用可选档位下发。
CODEX_EFFORTS: list[dict[str, str]] = [
    {"id": "low", "display_name": "Low", "description": "Fast responses with minimal reasoning"},
    {"id": "medium", "display_name": "Medium", "description": "Balanced reasoning depth"},
    {"id": "high", "display_name": "High", "description": "Deeper reasoning for harder tasks"},
    {"id": "xhigh", "display_name": "Extra High", "description": "Extended reasoning budget"},
    {"id": "max", "display_name": "Max", "description": "Very high reasoning budget (model-dependent)"},
    {"id": "ultra", "display_name": "Ultra", "description": "Maximum reasoning budget (model-dependent)"},
]

# 本节点 codex 二进制的固定安装路径（codex-rs managed_install 的硬约束，
# 与 /opt/awb/cc-mgr 平级），跨组契约 §1 定死的路径，AWB_CODEX_BIN 可覆盖。
CODEX_DEFAULT_BIN = "/opt/awb/codex/packages/standalone/current/codex"

# 全量合法档位（CLAUDE_EFFORTS 之外追加 xhigh / max —— Claude Code 支持、桌面端
# maker-core 的 CLAUDE_EFFORTS 同款；ultra 是 codex 专属上限，见 CODEX_EFFORTS）。
# 网关只上报子集时从这份表里取 displayName；per-model 校验(_valid_efforts)也认它，
# 两个引擎共用同一份「合法 id 全集」，不是只给 Claude 用的表。
EFFORT_LEVELS: dict[str, str] = {
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "Extra High",
    "max": "Max",
    "ultra": "Ultra",
}

# 按模型 id 的启发式档位兜底（网关 capabilities 缺失时）。轻量模型(flash / lite /
# mini / haiku / nano)给三段，其余按当代旗舰给五段 —— 与桌面端
# model-discovery/anthropic 的 fallbackEffortBaseline 同策略。
_LITE_MODEL_PATTERN = re.compile(r"(?:flash|lite|mini|haiku|nano)\b")
HEURISTIC_FULL_EFFORTS: list[str] = ["low", "medium", "high", "xhigh", "max"]
HEURISTIC_LITE_EFFORTS: list[str] = ["low", "medium", "high"]
DEFAULT_EFFORT = "medium"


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


def _effective_efforts(
    model_id: str, reported: Any = None, *, engine: str = DEFAULT_ENGINE
) -> list[str]:
    """Resolve per-model effort levels: admin override > gateway-reported > heuristic.

    ``engine`` 决定读哪一份覆盖：两个引擎的档位集合本就不同（Codex 有 ultra），
    共用一个全局字典会把 Claude 的档位串到 Codex 上。
    """
    override = _override_for(model_id, engine)
    if override and override.get("efforts"):
        return list(override["efforts"])
    reported_efforts = _efforts_from_gateway_entry(reported) if isinstance(reported, dict) else None
    if reported_efforts:
        return reported_efforts
    return _heuristic_efforts(model_id)


def _effective_default_effort(
    model_id: str, efforts: list[str] | None = None, *, engine: str = DEFAULT_ENGINE
) -> str:
    """Resolve per-model default effort. Admin override wins; otherwise prefer
    ``high`` when available (matches desktop pickDefaultEffort), else the last
    (highest) legal level, else ``medium`` as a last resort."""
    override = _override_for(model_id, engine)
    if override and override.get("default_effort"):
        return str(override["default_effort"])
    levels = efforts or _effective_efforts(model_id, engine=engine)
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
    from awb_common.admin import platform_settings as ps

    return ps.gateway_base()


def _gateway_key() -> str:
    from awb_common.admin import platform_settings as ps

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
    from awb_common.engine import engine_auth

    return engine_auth.detect_claude_code_version()


# "" 哨兵 = 探过但没探到，与 _resolve_absolute_cache 同款写法（models.py 已有的
# 轻量缓存惯例），不引入新的锁：探测结果对同一容器是幂等的，竞态最多多跑一次
# 子进程，不影响正确性。
_codex_version_cache: dict[str, str] = {}
_CODEX_VERSION_CACHE_KEY = "codex_version"


def _codex_version() -> str | None:
    """本节点实测的 `codex --version`；探不到返回 None，与 `_claude_code_version()`
    同款降级语义——桌面「关于」页据此显示「尚未就绪」，不能拿别的值冒充探测成功。

    不经 engine_auth/codex_auth 转手：这只是"跑一下二进制读版本号"，不涉及订阅
    凭证，不需要过凭证边界那层。
    """
    hit = _codex_version_cache.get(_CODEX_VERSION_CACHE_KEY)
    if hit is not None:
        return hit or None
    import subprocess

    version: str | None = None
    binary = _resolve_absolute("AWB_CODEX_BIN", CODEX_DEFAULT_BIN)
    if binary:
        try:
            proc = subprocess.run(
                [binary, "--version"],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            text = (proc.stdout or proc.stderr or "").strip()
            for token in text.replace(",", " ").split():
                if token[:1].isdigit() and "." in token:
                    version = token.lstrip("v")
                    break
        except (OSError, subprocess.SubprocessError):
            pass
    _codex_version_cache[_CODEX_VERSION_CACHE_KEY] = version or ""
    return version


def _upload_max_bytes() -> int:
    """Admin-configurable upload cap; falls back to 500MB."""
    from awb_common.admin import platform_settings as ps

    return ps.upload_max_bytes()


def _ssh_upload_enabled() -> bool:
    """Admin switch for uploading into ssh:// projects; defaults to off."""
    from awb_common.admin import platform_settings as ps

    return ps.ssh_upload_enabled()


def _ssh_fileservice_enabled() -> bool:
    """Admin switch for installing a remote file service on SSH hosts; defaults to off."""
    from awb_common.admin import platform_settings as ps

    return ps.ssh_fileservice_enabled()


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
    from awb_common.admin import platform_settings as ps

    ids = gateway_model_ids()
    if not ids:
        return {}
    # sonnet / opus 是大模型别名,haiku 是小模型别名 —— 按档位分,不要都取清单第一个
    # (网关清单顺序是任意的,第一个可能正好是个 flash)。某一档为空时互相顶上。
    lite = next((mid for mid in ids if is_lite_model(mid)), None)
    full = next((mid for mid in ids if not is_lite_model(mid)), None)
    primary = full or lite
    lite = lite or primary
    pinned = ps.oneshot_model(DEFAULT_ENGINE)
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


def _override_for(model_id: str, engine: str = DEFAULT_ENGINE) -> dict[str, Any] | None:
    """Admin-configured override entry for a model id under one engine, if any.

    engine 是覆盖的第二层键：同一个 id 在两个引擎下各有一份，互不覆盖。
    """
    from awb_common.admin import platform_settings as ps

    return ps.model_overrides(engine).get(model_id)


def allowed_model_ids(operator: Any, engine: str = DEFAULT_ENGINE) -> set[str] | None:
    """这个 operator 在这个引擎下能用的模型 id；``None`` = 不限制。

    谁能用哪些模型，只由模型分组决定。账号自己挂的组优先，没挂就落到平台的
    默认分组；两个都没有就返回 None 走全放行 —— 上线那一刻不能让全员断供。

    挂的组在平台配置里查不到（CP 还没把新分组推下来）同样按全放行处理。
    显式配成空清单的分组返回空集合，那是管理员的选择，不是没配。

    按引擎取：网关模式下两个引擎共享同一份 id 清单，只绑裸 id 等于「勾一个就对
    两个引擎同时放行」，想只给一边做不到。
    """
    from awb_common.admin import platform_settings as ps

    group_id = str(getattr(operator, "model_group_id", "") or "").strip()
    if not group_id:
        group_id = ps.default_model_group()
    if not group_id:
        return None
    groups = ps.model_groups()
    if group_id not in groups:
        return None
    return set(groups[group_id].get(engine) or [])


def _effective_context_window(
    model_id: str, reported: Any = None, *, engine: str = DEFAULT_ENGINE
) -> int:
    """Resolve context window: admin override > gateway-reported > known > default."""
    from awb_common.admin import platform_settings as ps

    override = _override_for(model_id, engine)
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


def _effective_display_name(
    model_id: str, reported: str | None, *, engine: str = DEFAULT_ENGINE
) -> str:
    override = _override_for(model_id, engine)
    if override and override.get("display_name"):
        return str(override["display_name"])
    return reported or model_id


def resolved_context_window(model_id: str, engine: str = DEFAULT_ENGINE) -> int | None:
    """Context window authoritative for the runtime (`[1m]` suffix math).

    Admin override wins; otherwise the known-window table. The gateway-reported
    window is intentionally NOT consulted here: runtime lookup must be cheap and
    deterministic (no /v1/models probe), and matches pre-override behavior.
    """
    from awb_common.admin import platform_settings as ps

    override = _override_for(model_id, engine)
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


def _normalize_model_entry(raw: Any, engine: str = DEFAULT_ENGINE) -> dict[str, Any] | None:
    """一个网关条目 → 目录条目。``engine`` 决定读哪一份管理端覆盖。"""
    if isinstance(raw, str):
        mid = raw.strip()
        if not mid:
            return None
        return {
            "id": mid,
            "name": _effective_display_name(mid, mid, engine=engine),
            "display_name": _effective_display_name(mid, mid, engine=engine),
            "context_window": _effective_context_window(mid, engine=engine),
            "efforts": _effective_efforts(mid, None, engine=engine),
            "default_effort": _effective_default_effort(mid, engine=engine),
            "mode": "chat",
            "override": bool(_override_for(mid, engine)),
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
        context_window = _effective_context_window(mid, ctx, engine=engine)
    except (TypeError, ValueError):
        context_window = _effective_context_window(mid, engine=engine)
    if context_window <= 0:
        context_window = _effective_context_window(mid, engine=engine)
    mode = str(raw.get("mode") or raw.get("type") or "chat").strip() or "chat"
    efforts = _effective_efforts(mid, raw, engine=engine)
    return {
        "id": mid,
        "name": _effective_display_name(mid, name, engine=engine),
        "display_name": _effective_display_name(mid, name, engine=engine),
        "context_window": context_window,
        "efforts": efforts,
        "default_effort": _effective_default_effort(mid, efforts, engine=engine),
        "mode": mode,
        "override": bool(_override_for(mid, engine)),
    }


# Codex Responses 能力探测缓存。网关名录只说明「注册了哪些模型」，不保证 Codex
# 那套协议（/v1/responses）能把请求转出去。探测是真打一次最小请求，比较贵，所以
# 按 (gateway_base, model_id) 缓存。
_CODEX_PROBE_CACHE_TTL_SEC = 600.0
_codex_probe_cache: dict[str, tuple[float, bool | None]] = {}


def _codex_probe_verdict(model_id: str, base: str, *, allow_probe: bool) -> bool | None:
    """这个模型在 Responses 协议下可用吗。

    True/False = 有确定结论；None = 没有结论（没缓存 + 这次不允许探，或探不动）
    —— 一律**按可用处理**，不因为缺结论就把模型从选择器里藏掉。

    ``allow_probe=False`` 时不发请求，只读缓存：``list_models`` 在开会话的热路径上
    被调用，不能因为缓存过期就同步打十来个真实请求、把用户挡在门外。真探只发生在
    显式刷新目录时（``force_refresh=True``）。

    只把确定性的协议级拒绝当不可用：模型不存在 / 端点不存在 / 协议不兼容 / 无权限。
    超时不等于不支持（实测踩过：推理模型在小输出预算下会卡到超时，给足预算就正常），
    所以超时归 None。
    """
    key = f"{base}|{model_id}"
    now = time.monotonic()
    hit = _codex_probe_cache.get(key)
    if hit is not None and now - hit[0] < _CODEX_PROBE_CACHE_TTL_SEC:
        return hit[1]
    if not allow_probe:
        return None
    from awb_common.engine import model_connection_test as mct

    try:
        result = mct.test_codex_model_responses(model_id)
    except Exception as e:  # noqa: BLE001 — 探测失败不该让目录整个挂掉
        log.warning("codex responses probe for %s failed: %s", model_id, e)
        return None
    if result.get("ok"):
        verdict: bool | None = True
    else:
        code = str(result.get("code") or "")
        # 确定性拒绝才算「不可用」；其余（TIMEOUT / UPSTREAM_* / INVALID_RESPONSE）
        # 是「这次没探明白」，按可用放行。
        definitive = {"MODEL_NOT_FOUND", "ENDPOINT_NOT_FOUND", "WIRE_INCOMPATIBLE", "AUTH_FORBIDDEN"}
        if code in definitive:
            verdict = False
        else:
            # AUTH_INVALID 是整个网关的凭据问题（平台级故障，不是单模型），其余是
            # 没探明白 —— 都不下「不可用」的结论。
            verdict = None
    _codex_probe_cache[key] = (now, verdict)
    return verdict


def invalidate_codex_probe_cache() -> None:
    _codex_probe_cache.clear()


def _filter_codex_serveable(
    models: list[dict[str, Any]], *, force_refresh: bool = False
) -> list[dict[str, Any]]:
    """按真实 Responses 能力过滤 Codex 目录。

    - 探到确定不支持 → 从目录里去掉，不列给用户（列了也选不中、发了必失败）。
    - 探不动 / 没缓存且这次不许探 → 保留。宁可列一个可能失败的，也不因为一次探测
      抖动或缺结论就把可用模型藏掉。
    - 一个都没剩时不返回空目录：全判为不可用更可能是探测链路本身出了问题，此时
      退回网关名录（带 error 由上层表达）。

    真探只发生在 ``force_refresh``（管理端点刷新）时；开会话的热路径只读缓存结论。
    """
    base = _gateway_base()
    if not base:
        return models
    if force_refresh:
        invalidate_codex_probe_cache()
    # 每个模型的探测是一次真实 HTTP 往返（约 2-3s），串行探十来个要半分钟。并发探，
    # 总量由线程池上限兜住；探测本身失败一律按可用放行，不放大成目录清空。
    from concurrent.futures import ThreadPoolExecutor

    ids = [str(entry.get("id") or "") for entry in models]
    allow_probe = force_refresh
    verdicts: dict[str, bool | None] = {}
    if allow_probe:
        with ThreadPoolExecutor(max_workers=min(6, max(1, len(ids)))) as pool:
            futures = {
                mid: pool.submit(_codex_probe_verdict, mid, base, allow_probe=allow_probe)
                for mid in ids if mid
            }
            for mid, fut in futures.items():
                try:
                    verdicts[mid] = fut.result()
                except Exception:  # noqa: BLE001 — 单个模型的探测异常不该影响其余
                    verdicts[mid] = None
    else:
        for mid in ids:
            if mid:
                verdicts[mid] = _codex_probe_verdict(mid, base, allow_probe=False)
    kept: list[dict[str, Any]] = []
    dropped: list[str] = []
    for entry in models:
        mid = str(entry.get("id") or "")
        if mid and verdicts.get(mid) is False:
            dropped.append(mid)
            continue
        kept.append(entry)
    if dropped:
        log.info("codex catalog: dropped %d model(s) unsupported by Responses: %s",
                 len(dropped), ", ".join(dropped))
    return kept or models


# Gateway model list TTL. The gateway probe is a full HTTP round-trip to
# ANTHROPIC_BASE_URL and every session open triggers model_list +
# agent_capabilities; without a cache the first message of a reconnected
# session pays 2-5s for an unchanged model list. 30s was too short: users
# typically space messages >30s apart, so every message re-hit the gateway.
# 5min keeps the list fresh (admin/gateway reconfig) while making the cache
# actually useful across consecutive messages.
_GATEWAY_MODELS_CACHE_TTL_SEC = 300.0
# (monotonic timestamp, raw items) —— 缓存的是网关原样返回的条目，不带任何引擎的
# 管理端覆盖。规范化按引擎每次现做：缓存已应用覆盖的结果会让先读的那个引擎把自己的
# 显示名/上下文窗口写进缓存，另一个引擎照抄过去 —— 正是这次要消除的串味。
_gateway_raw_cache: tuple[float, list[Any]] | None = None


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
    global _gateway_raw_cache
    _gateway_raw_cache = None
    # 网关地址/key 变了，Responses 能力判定也要重探：新网关的模型供给可能与旧的不同。
    _codex_probe_cache.clear()


def invalidate_model_catalogs() -> None:
    """Drop both mode catalogs so a switch cannot reuse the other mode's list."""
    from awb_common.engine import engine_auth

    invalidate_gateway_models_cache()
    engine_auth.invalidate_subscription_catalog_cache()


def _normalize_gateway_items(items: list[Any], engine: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items:
        entry = _normalize_model_entry(raw, engine)
        if not entry or entry["id"] in seen:
            continue
        seen.add(entry["id"])
        out.append(entry)
    return out


def _fetch_gateway_models(
    timeout_sec: float = 5.0, *, force_refresh: bool = False, engine: str = DEFAULT_ENGINE
) -> tuple[list[dict[str, Any]], str | None]:
    global _gateway_raw_cache
    now = time.monotonic()
    if not force_refresh and _gateway_raw_cache is not None:
        cached_at, items = _gateway_raw_cache
        if now - cached_at < _GATEWAY_MODELS_CACHE_TTL_SEC:
            return _normalize_gateway_items(items, engine), None
    stale = _gateway_raw_cache[1] if _gateway_raw_cache is not None else []

    def failed(error: str) -> tuple[list[dict[str, Any]], str]:
        return (_normalize_gateway_items(stale, engine) if stale else []), error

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
    out = _normalize_gateway_items(items, engine)
    if not out:
        return failed("gateway returned no models")
    _gateway_raw_cache = (now, items)
    return out, None


def _manual_override_models(engine: str = DEFAULT_ENGINE) -> list[dict[str, Any]]:
    """Entries for admin-configured models the gateway does NOT report."""
    from awb_common.admin import platform_settings as ps

    overrides = ps.model_overrides(engine)
    out: list[dict[str, Any]] = []
    for mid, ov in overrides.items():
        display = _effective_display_name(mid, None, engine=engine)
        efforts = list(ov["efforts"]) if ov.get("efforts") else _heuristic_efforts(mid)
        out.append(
            {
                "id": mid,
                "name": display,
                "display_name": display,
                "context_window": _effective_context_window(
                    mid, ov.get("context_window"), engine=engine
                ),
                "efforts": efforts,
                "default_effort": _effective_default_effort(mid, efforts, engine=engine),
                "mode": "chat",
                "override": True,
            }
        )
    return out


def apply_admin_overrides(
    models: list[dict[str, Any]], *, inject_missing: bool = False, engine: str = DEFAULT_ENGINE
) -> list[dict[str, Any]]:
    """Stamp one engine's admin overrides onto a catalog in place.

    Gateway mode may inject ids the probe did not report (admin「添加模型」).
    Subscription mode only overlays attributes on ids already in the official
    catalog so a leftover gateway override cannot leak into the Claude list.

    ``engine`` 决定用哪一份覆盖表：两个引擎各一份，互不注入对方的模型。
    """
    from awb_common.admin import platform_settings as ps

    ids = {str(m.get("id") or "") for m in models}
    if inject_missing:
        for entry in _manual_override_models(engine):
            if entry["id"] not in ids:
                models.append(entry)
                ids.add(entry["id"])
    for entry in models:
        mid = str(entry.get("id") or "")
        ov = _override_for(mid, engine)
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
            entry["default_effort"] = _effective_default_effort(
                mid, list(ov["efforts"]), engine=engine
            )
        elif ov.get("default_effort"):
            entry["default_effort"] = str(ov["default_effort"])
        entry["override"] = True
    return models


def list_models(
    *,
    force_refresh: bool = False,
    operator: Any = None,
    engine: str = "claude",
) -> dict[str, Any]:
    """RPC/HTTP payload: models + default + source.

    Branch on platform engine_auth mode:
    - gateway: probe ANTHROPIC_BASE_URL/v1/models (lab)
    - claude_subscription: official api.anthropic.com/v1/models (static fallback)

    ``operator`` 给出时按他的模型分组过滤 —— 客户端路径（model_list /
    agent_capabilities / 辅助模型）传;管理端目录不传,拿全量。两套认证模式走
    同一条过滤,分组绑的是模型 id,与模式无关。

    ``engine="codex"`` 整段委派给 `_list_codex_models` —— 一份独立的平行实现，
    不在下面的 Claude 实现里加 if 分支。默认值 "claude" 保持所有既有调用方
    （rpc.py / model_oneshot.py / admin_service.py 都不传这个新参数）行为不变。
    """
    if engine == "codex":
        return _list_codex_models(force_refresh=force_refresh, operator=operator)

    from awb_common.engine import engine_auth

    allowed = allowed_model_ids(operator, DEFAULT_ENGINE) if operator is not None else None

    def _visible(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if allowed is None:
            return entries
        return [m for m in entries if str(m.get("id") or "") in allowed]

    mode = engine_auth.get_mode(DEFAULT_ENGINE)
    if mode == engine_auth.MODE_SUBSCRIPTION:
        meta = engine_auth.subscription_catalog_meta(force_refresh=force_refresh)
        models = _visible(
            apply_admin_overrides(
                [dict(m) for m in meta["models"]],
                inject_missing=False,
                engine=DEFAULT_ENGINE,
            )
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
        models, err = _fetch_gateway_models(force_refresh=True, engine=DEFAULT_ENGINE)
    else:
        models, err = _fetch_gateway_models(engine=DEFAULT_ENGINE)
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
            entry["efforts"] = _effective_efforts(
                str(entry.get("id") or ""), None, engine=DEFAULT_ENGINE
            )
        if entry.get("default_effort") is None:
            entry["default_effort"] = _effective_default_effort(
                str(entry.get("id") or ""),
                list(entry.get("efforts") or []),
                engine=DEFAULT_ENGINE,
            )
    apply_admin_overrides(models, inject_missing=True, engine=DEFAULT_ENGINE)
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


def _list_codex_models(*, force_refresh: bool = False, operator: Any = None) -> dict[str, Any]:
    """Codex 版 list_models —— 与上面的 Claude 实现平行、互不改写。

    只接了网关模式:codex 与 Claude 共用同一个 lab 网关
    (ANTHROPIC_BASE_URL/ANTHROPIC_API_KEY)，B 组的出口 proxy 只是换成
    codex 走的 Responses API 协议、不换目标，所以模型名录同源，直接复用
    `_fetch_gateway_models` 的探测结果，不重新打一次请求。

    Codex 侧目录**不镜像 Claude 的覆盖**：网关名录虽同源，管理端的显示名、上下文
    窗口、推理档位都按 engine 各存一份（`engine=codex`），所以同一个 id 可以给两个
    引擎配出不同的样子。手工添加的模型也只注入到它所属的引擎。

    订阅模式的官方目录解析器归 `codex_auth.py`（尚未落地）—— 这里如实返回空目录 +
    明确 error，不编造数据，也不允许悄悄退回 Claude 的目录（那是明令禁止的
    「读不到就退回 claude」兜底）。
    """
    from awb_common.engine import engine_auth

    allowed = allowed_model_ids(operator, ENGINE_CODEX) if operator is not None else None

    def _visible(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if allowed is None:
            return entries
        return [m for m in entries if str(m.get("id") or "") in allowed]

    mode = engine_auth.get_mode(ENGINE_CODEX)
    if mode == engine_auth.MODE_SUBSCRIPTION:
        return {
            "models": [],
            "default_model": None,
            "source": "subscription-unconfigured",
            "gateway_base": None,
            "error": "codex subscription catalog not implemented",
            "permission_modes": CODEX_PERMISSION_MODES,
            "effort_levels": CODEX_EFFORTS,
            "engine": "codex",
            "auth_mode": mode,
        }

    models, err = _fetch_gateway_models(force_refresh=force_refresh, engine=ENGINE_CODEX)
    # 网关名录不代表 Codex 协议真能用：网关列着、但 /v1/responses 下超时或 5xx 的
    # 模型确实存在。所以 Codex 目录不是镜像，而是按真实 Responses 能力过滤过的。
    # 探测有缓存（见下），只在刷新/过期时真打请求，不在热路径上。
    models = _filter_codex_serveable(models, force_refresh=force_refresh)
    for entry in models:
        if entry.get("efforts") is None:
            entry["efforts"] = _effective_efforts(
                str(entry.get("id") or ""), None, engine=ENGINE_CODEX
            )
        if entry.get("default_effort") is None:
            entry["default_effort"] = _effective_default_effort(
                str(entry.get("id") or ""),
                list(entry.get("efforts") or []),
                engine=ENGINE_CODEX,
            )
    apply_admin_overrides(models, inject_missing=True, engine=ENGINE_CODEX)
    models = _visible(models)
    models.sort(key=lambda m: m["id"])
    source = "unavailable" if not models else ("gateway-stale" if err else "gateway")
    return {
        "models": models,
        # 网关模式没有「默认模型」这个概念:桌面新建会话取目录第一个。
        "default_model": None,
        "source": source,
        "gateway_base": _gateway_base() or None,
        "error": err,
        "permission_modes": CODEX_PERMISSION_MODES,
        "effort_levels": CODEX_EFFORTS,
        "engine": "codex",
        "auth_mode": mode,
    }


def agent_capabilities(agent: str = "claude-code", *, operator: Any = None) -> dict[str, Any]:
    """Claude-oriented capabilities for desktop PermissionSelector / ModelSelector.

    ``agent == "codex"`` delegates entirely to `_codex_agent_capabilities` — a
    parallel implementation, not a branch inside the Claude body below.
    """
    if agent == "codex":
        return _codex_agent_capabilities(operator=operator)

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
        # ssh:// 项目的文件树能不能上传本机文件到远端机器。默认关:目标机器不归
        # Beatrice 管,往上写要管理员在平台设置里明确打开。桌面端据此藏入口,
        # 真正的闸在 ssh_fs_write_chunk / ssh_fs_mkdir。
        "ssh_upload_enabled": _ssh_upload_enabled(),
        # 能不能在登记的 SSH 主机上安装 ~/.beatrice-fs 远端文件服务。默认关。
        "ssh_fileservice_enabled": _ssh_fileservice_enabled(),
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


def _codex_agent_capabilities(*, operator: Any = None) -> dict[str, Any]:
    """Codex 版 agent_capabilities —— 与上面的 Claude 实现平行、互不改写。

    ``permissionModes`` / ``effortLevels`` 取值来自 CODEX_PERMISSION_MODES /
    CODEX_EFFORTS（approval policy + sandbox mode 语义，low/medium/high/xhigh/
    max/ultra 档位），不是 Claude 的 ask/acceptEdits/auto/bypassPermissions 四档。
    """
    from awb_common.engine import engine_auth

    catalog = list_models(operator=operator, engine="codex")
    codex_effort_ids = [e["id"] for e in CODEX_EFFORTS]
    available = [
        {
            "id": m["id"],
            "displayName": m.get("display_name") or m.get("name") or m["id"],
            "contextWindow": int(m.get("context_window") or DEFAULT_CONTEXT_WINDOW),
            "efforts": m.get("efforts") or codex_effort_ids,
            "defaultEffort": m.get("default_effort") or DEFAULT_EFFORT,
            "mode": m.get("mode") or "chat",
            "group": "china" if "deepseek" in m["id"].lower() else "ungrouped",
            "supportsFastMode": False,
        }
        for m in catalog["models"]
    ]
    return {
        "agent": "codex",
        "availableModels": available,
        "hasFastMode": False,
        # 固定取 CODEX_EFFORTS 全集，不像 Claude 分支那样按「目录里有没有模型报告
        # 这个档位」二次收窄 —— codex 网关目录目前是共享的 Claude 名录镜像（见
        # `_list_codex_models`），用它反推档位可用性没有意义。
        "effortLevels": [{"id": e["id"], "displayName": e["display_name"]} for e in CODEX_EFFORTS],
        "permissionModes": [
            {
                "id": p["id"],
                "displayName": p["display_name"],
                "description": p.get("description"),
            }
            for p in CODEX_PERMISSION_MODES
        ],
        "defaultModel": catalog["default_model"],
        "source": catalog["source"],
        "auth_mode": catalog.get("auth_mode"),
        "gateway_base": catalog.get("gateway_base"),
        "error": catalog.get("error"),
        # 本节点 codex 二进制路径，对齐 claude_bin 给桌面 codex-cc.ts 的二进制解析用。
        "codex_bin": _resolve_absolute("AWB_CODEX_BIN", CODEX_DEFAULT_BIN) or CODEX_DEFAULT_BIN,
        # 本节点 `codex --version` 实测值；探不到是 None，桌面「关于」页据此显示
        # 「尚未就绪」而不是编一个版本号 —— 对齐 claude_version 的降级语义。
        "codex_version": _codex_version(),
        # codex 的出站是否经 loopback proxy。桌面 codex-cc.ts 读它，maker-core 用
        # 它开 recoveryRules（encrypted_content 等三条 strip+重试）—— 没有 proxy
        # 撞上那类上游错误就是硬失败，所以这个布尔值必须由服务端给准。
        #
        # 判据是「平台是否配置成让 codex 走 proxy」，不是「此刻该 operator 的
        # proxy 进程起没起」：proxy 是 daemon spawn 时按 operator 懒创建的
        # (gateway_proxy.ensure_codex_proxy_for_operator)，而这条 RPC 会在任何
        # 会话起来之前就被调用，问「进程在不在」必然答 False，反而把 recoveryRules
        # 永久关死。网关模式 + 网关凭证已配 = 之后每个 codex daemon 都会挂 proxy。
        "codex_proxy_active": (
            catalog.get("auth_mode") == engine_auth.MODE_GATEWAY
            and bool(catalog.get("gateway_base"))
        ),
        "upload_max_bytes": _upload_max_bytes(),
        "ssh_upload_enabled": _ssh_upload_enabled(),
        "ssh_fileservice_enabled": _ssh_fileservice_enabled(),
        "supportsSessionAgentSwitch": False,
        "supportsSessionAgentSwitchCas": False,
        # AWB 侧尚未接 codex 的 plan mode / fork / rollback / compact 桥接，如实报
        # 不支持，不要提前声明成 True 让桌面走一条服务端还没搭好的路。
        "planMode": {"supported": False, "reason": "not-implemented"},
        "fork": {"supported": False, "reason": "not-implemented"},
        "rewind": {"supported": False, "reason": "not-implemented"},
        "manualCompact": {"supported": False, "reason": "not-implemented"},
    }
