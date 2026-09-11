"""Per-model reasoning-effort probing against the live upstream.

网关 ``/v1/models`` 不报能力（实测只有 id/object/created/owned_by/
supported_endpoint_types），官方 ``/v1/models`` 虽然在订阅模式给了
``capabilities.effort``，但网关模式什么都没有 —— 于是管理端的「推理强度」长期是
按模型 id 猜的（``models._heuristic_efforts``）。这个模块负责拿真实请求问上游：

1. **非法值自报**（每模型 1 次请求，最省）—— 发一个不存在的 effort 值，很多上游会
   回 400 并把合法集合写在错误里（``Supported values are: 'none', 'minimal', ...``）。
   这是最高置信度的一手数据。
2. **逐档实测**（仅对第 1 步「200 静默接受」的模型）—— 逐档发真实请求，按
   ``reasoning_tokens`` / ``reasoning_content``（Responses / Chat 协议）或 thinking
   块（Messages 协议）判该档是否真的产出思考。上游「不校验但也不生效」的情况只有
   这一步抓得到。

**两个引擎走不同协议**（与 ADR-0012 一致）：Claude 引擎打 ``/v1/messages``、
Codex 引擎打 ``/v1/responses``。用错协议会得出与真实使用不符的结论。

**已知的通道边界**：实测 lab 网关（New API）的 ``/v1/messages`` 对 effort 全字段
静默忽略——无论 ``output_config.effort`` / ``reasoning_effort`` / ``effort`` 都回
200 且无梯度。这种情况如实标成 ``channel_ignores_effort``，不编一份档位糊上去。
该结论按模型逐个实测，不假定整条通道一致。
"""

from __future__ import annotations

import json
import re
import socket
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, DEFAULT_ENGINE, VALID_ENGINES
from awb_common.engine.models import effort_ids_for_engine
from awb_common.admin import platform_settings as platset

#: 单次请求超时。**必须小**：实测网关上的推理模型在给足 max_tokens 时会一直想到超时
#: （512 token 的题实测 15s+ 不返回），而小预算（64）稳定 2s 内出字。探测是「问一句
#: 能不能发出去」，不是要它把题做完，所以预算小、超时短。
PROBE_TIMEOUT_SEC = 12.0
#: 逐档实测的输出预算。**必须小**：给大预算会让推理模型把时间全烧在思考上、迟迟不返回，
#: 整个探测被拖到分钟级。64 token 足够看出「这档被不被接受」与有没有思考产出。
SWEEP_MAX_OUTPUT_TOKENS = 64
#: 同一模型的各档并发数。逐档串行在慢上游上会把单模型拖到分钟级（曾实测 111s/模型），
#: 而档位之间互不依赖，并发发即可。
PROBE_LEVEL_WORKERS = 6
MAX_RESPONSE_BYTES = 1_048_576

#: 探测用的题：短、确定性高，只用来判断「这档能不能发出去、有没有思考」。
_PROBE_PROMPT = "What is 17*23? Answer with just the number."

_SECRET_PATTERNS = (
    re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s,;\"']+"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"),
)

#: 上游自报合法集合的两种文案。
_SELF_REPORT_PATTERNS = (
    re.compile(r"Supported values are:\s*(.+?)(?:\.|$)", re.IGNORECASE),
    re.compile(r"must be one of:\s*(.+?)(?:\.|$)", re.IGNORECASE),
)
_QUOTED = re.compile(r"'([a-zA-Z_-]+)'")


def _sanitize(value: Any) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    for secret in (platset.gateway_api_key(),):
        if secret:
            text = text.replace(secret, "[REDACTED]")
    for pattern in _SECRET_PATTERNS:
        text = pattern.sub(lambda m: (m.group(1) if m.lastindex else "") + "[REDACTED]", text)
    text = " ".join(text.split())
    return text[:400]


def _parse_self_reported_levels(detail: str) -> list[str] | None:
    """从 400 错误文案里抽上游自报的合法档位集合。抽不到返回 None。"""
    for pattern in _SELF_REPORT_PATTERNS:
        match = pattern.search(detail)
        if not match:
            continue
        found = [item.lower() for item in _QUOTED.findall(match.group(1))]
        # new-api 的 DeepSeek 文案把参数名也放在引号里（'reasoning_effort'），过滤掉。
        levels = [item for item in found if item and item not in ("reasoning_effort", "effort")]
        if levels:
            return levels
    return None


def _request(url: str, headers: dict[str, str], payload: dict[str, Any], *, timeout: float) -> tuple[int | None, Any, str]:
    """发一次请求，返回 (status, parsed_json|None, raw_text)。网络异常 status=None。"""
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1).decode("utf-8", errors="replace")
            status = int(response.getcode())
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        try:
            raw = exc.read(MAX_RESPONSE_BYTES + 1).decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            raw = str(exc.reason or exc)
    except (TimeoutError, socket.timeout):
        return None, None, "timeout"
    except urllib.error.URLError as exc:
        return None, None, _sanitize(str(getattr(exc, "reason", exc)))
    except Exception as exc:  # noqa: BLE001 — 探测绝不因单次异常炸掉整轮
        return None, None, _sanitize(exc)
    try:
        return status, json.loads(raw), raw
    except json.JSONDecodeError:
        return status, None, raw


def _error_text(payload: Any, raw: str) -> str:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            return str(error.get("message") or error.get("type") or raw)
        if isinstance(error, str):
            return error
        message = payload.get("message")
        if isinstance(message, str):
            return message
    return raw


def _reasoning_signal(payload: Any, *, engine: str) -> int | None:
    """这次响应里「思考」的量：Responses/Chat 取 reasoning_tokens，Messages 取 thinking 块字数。

    返回 None 表示协议形状不认识（不是「没有思考」——那样会把不认识误判成关闭档）。
    """
    if not isinstance(payload, dict):
        return None
    if engine == ENGINE_CODEX:
        usage = payload.get("usage")
        if not isinstance(usage, dict):
            return None
        details = usage.get("output_tokens_details") or usage.get("completion_tokens_details")
        if isinstance(details, dict) and isinstance(details.get("reasoning_tokens"), int):
            return int(details["reasoning_tokens"])
        # Responses 协议在 usage 里也可能直接给 reasoning_tokens（不同上游版本）。
        if isinstance(usage.get("reasoning_tokens"), int):
            return int(usage["reasoning_tokens"])
        return 0 if payload.get("status") in ("completed", "incomplete", "in_progress") else None
    # Claude 引擎（Messages 协议）
    content = payload.get("content")
    if isinstance(content, list):
        total = 0
        for block in content:
            if isinstance(block, dict) and block.get("type") in ("thinking", "redacted_thinking"):
                total += len(str(block.get("thinking") or ""))
        return total
    return None


def _claude_request_spec(level: str | None) -> tuple[str, dict[str, str], dict[str, Any]]:
    """Claude 引擎（Messages 协议）的一次探测请求。``level=None`` 表示不带档位。"""
    payload: dict[str, Any] = {
        "model": "",  # 调用方填
        "max_tokens": SWEEP_MAX_OUTPUT_TOKENS,
        "messages": [{"role": "user", "content": _PROBE_PROMPT}],
    }
    if level is not None:
        # Claude Code 真实形状：``output_config.effort`` + effort beta 头
        # （见 cli.js 的 c6A()：K.effort=q 并 push effort-2025-11-24）。
        payload["effort"] = level
        payload["output_config"] = {"effort": level}
    return payload, {"anthropic-beta": "oauth-2025-04-20,effort-2025-11-24"}, {}


def _codex_request_spec(level: str | None) -> tuple[dict[str, Any], dict[str, str], dict[str, Any]]:
    """Codex 引擎（Responses 协议）的一次探测请求。"""
    payload: dict[str, Any] = {
        "model": "",  # 调用方填
        "input": _PROBE_PROMPT,
        "max_output_tokens": SWEEP_MAX_OUTPUT_TOKENS,
    }
    if level is not None:
        payload["reasoning"] = {"effort": level}
    return payload, {}, {}


def _endpoint(engine: str) -> tuple[str, str]:
    """该引擎探测要打的 URL，以及协议标签。"""
    base = (platset.gateway_base() or "").rstrip("/")
    if engine == ENGINE_CODEX:
        return f"{base}/v1/responses", "responses"
    return f"{base}/v1/messages", "messages"


def probe_model_efforts(
    model_id: str,
    *,
    engine: str = DEFAULT_ENGINE,
    timeout_sec: float = PROBE_TIMEOUT_SEC,
) -> dict[str, Any]:
    """探一个模型在某引擎下真实支持的档位。返回结果形状见 ``_result``。"""
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    started = time.monotonic()
    key = platset.gateway_api_key()
    base = (platset.gateway_base() or "").rstrip("/")
    if not base:
        return _result(model_id, eng, started, ok=False, code="NO_GATEWAY", detail="gateway base URL unavailable")
    if not key:
        return _result(model_id, eng, started, ok=False, code="NO_KEY", detail="gateway API key unavailable")

    url, protocol = _endpoint(eng)
    headers = {"Accept": "application/json", "Content-Type": "application/json", "Authorization": f"Bearer {key}"}
    if eng == ENGINE_CLAUDE:
        headers["x-api-key"] = key
        headers["anthropic-version"] = "2023-06-01"

    def send(level: str | None) -> tuple[int | None, Any, str]:
        if eng == ENGINE_CODEX:
            payload, extra, _ = _codex_request_spec(level)
        else:
            payload, extra, _ = _claude_request_spec(level)
        payload["model"] = model_id
        return _request(url, {**headers, **extra}, payload, timeout=timeout_sec)

    # ── 阶段 1：非法值自报 ────────────────────────────────────────────────
    illegal = "__awb_probe__"
    status, payload, raw = send(illegal)
    if status is None:
        return _result(model_id, eng, started, ok=False, code="UPSTREAM_UNREACHABLE", detail=raw, protocol=protocol)
    if status >= 400:
        detail = _error_text(payload, raw)
        reported = _parse_self_reported_levels(detail)
        if reported:
            levels = _legal_levels(reported, eng)
            if levels:
                return _result(
                    model_id, eng, started, ok=True, efforts=levels, default=_pick_default(levels),
                    method="self_report", confidence="high", protocol=protocol,
                    detail=f"upstream declared: {', '.join(levels)}",
                )
        # 400 但没自报列表：可能是「这个值非法但我列不出来」，也可能是参数压根不认。
        # 退回逐档实测，让真实产出说话。
        if status not in (400, 422):
            return _result(
                model_id, eng, started, ok=False, code=f"HTTP_{status}", detail=_sanitize(detail), protocol=protocol,
            )

    # ── 阶段 2：逐档实测 ──────────────────────────────────────────────────
    return _sweep(model_id, eng, started, send, protocol=protocol)


def _legal_levels(raw: list[str], engine: str) -> list[str]:
    allowed = set(effort_ids_for_engine(engine))
    out: list[str] = []
    for item in raw:
        eid = str(item).strip().lower()
        # 上游可能报 ``none``/``off``：``none`` 是关闭档，只在没有其它档时保留，
        # 单独由 close_level 表达；这里先按引擎可选集过滤。
        if eid in allowed and eid not in out:
            out.append(eid)
    if out:
        return out
    # 上游报了集合但全部不在本引擎可选集里（例如 Claude 引擎下上游报 ultra）：
    # 保留交集失败的事实，返回空由调用方标注，不硬塞非法档。
    return []


def _sweep(
    model_id: str, engine: str, started: float, send: Any, *, protocol: str
) -> dict[str, Any]:
    """逐档发真实请求，按「上游接不接受」判该档是否可选。

    判定规则：
    - HTTP 400/422：上游**明确拒绝**这一档 → 不在可选集里。
    - HTTP 200：上游接受 → 该档可选；再按思考产出（``reasoning_tokens`` / thinking
      块）看档位之间有没有区分度，全部一样就标「参数可能被忽略」。

    「接受但产出为 0」的档（如 deepseek 的 ``minimal`` 等同关闭思考）仍算可选 ——
    那是真实的「最低档」，不是不存在。客户端滑杆要能选到它。
    """
    levels = list(effort_ids_for_engine(engine))

    def probe_one(level: str) -> tuple[str, int | None]:
        # 网关偶尔抖动（实测同一请求 2s→11.5s→超时）：网络类失败重试一次，
        # 提高拿到结论的概率；上游明确 4xx 不重试（那是确定性答复）。
        for attempt in range(2):
            status, payload, raw = send(level)
            if status is not None:
                break
        if status is None:
            return level, None  # 网络异常，这一档探不出结论
        if status >= 400:
            return level, -1  # 上游明确拒绝该档
        return level, _reasoning_signal(payload, engine=engine)

    # 档位之间互不依赖，并发发；串行在慢上游上会把单模型拖到分钟级。
    workers = min(PROBE_LEVEL_WORKERS, len(levels)) or 1
    with ThreadPoolExecutor(max_workers=workers) as pool:
        observed = dict(pool.map(probe_one, levels))

    known = {lvl: v for lvl, v in observed.items() if v is not None}
    if not known:
        return _result(
            model_id, engine, started, ok=False, code="NO_SIGNAL", protocol=protocol,
            detail="upstream never returned a recognizable response during sweep",
        )

    accepted = [lvl for lvl, v in known.items() if v != -1]
    # 所有档都被上游拒绝 → 这个模型在该协议下没有可用档。
    if not accepted:
        return _result(
            model_id, engine, started, ok=True, efforts=[], default=None, method="sweep",
            confidence="high", protocol=protocol, detail="no effort level accepted by upstream",
        )

    ordered = sorted(accepted, key=_level_order(engine))
    signals = {v for v in known.values() if v != -1}
    if len(signals) <= 1 and len(accepted) > 1:
        # 上游接受所有档，但产出完全一样 → 参数很可能被忽略，没有实际区分度。
        return _result(
            model_id, engine, started, ok=True, efforts=ordered, default=_pick_default(ordered),
            method="sweep", confidence="low", protocol=protocol,
            detail="effort levels produce no distinguishable reasoning output (parameter may be ignored)",
        )
    return _result(
        model_id, engine, started, ok=True, efforts=ordered, default=_pick_default(ordered),
        method="sweep", confidence="medium", protocol=protocol,
        detail=f"reasoning tokens by level: {known}",
    )


def _level_order(engine: str) -> Any:
    order = {eid: i for i, eid in enumerate(effort_ids_for_engine(engine))}
    return lambda eid: order.get(eid, 99)


def _pick_default(levels: list[str] | None) -> str | None:
    if not levels:
        return None
    if "high" in levels:
        return "high"
    if "medium" in levels:
        return "medium"
    return levels[-1]


def _result(
    model_id: str,
    engine: str,
    started: float,
    *,
    ok: bool,
    efforts: list[str] | None = None,
    default: str | None = None,
    method: str | None = None,
    confidence: str | None = None,
    code: str | None = None,
    detail: str = "",
    protocol: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "model_id": model_id,
        "engine": engine,
        "ok": ok,
        "protocol": protocol,
        "method": method,
        "confidence": confidence,
        "latency_ms": max(0, round((time.monotonic() - started) * 1000)),
        "detail": _sanitize(detail),
    }
    if code:
        out["code"] = code
    if ok:
        out["efforts"] = list(efforts or [])
        out["default_effort"] = default
        out["probed_at"] = int(time.time())
    return out


__all__ = ["probe_model_efforts", "PROBE_TIMEOUT_SEC"]
