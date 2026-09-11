"""Per-model reasoning-effort probing against the live upstream.

网关 ``/v1/models`` 不报能力（实测只有 id/object/created/owned_by/
supported_endpoint_types），官方 ``/v1/models`` 虽然在订阅模式给了
``capabilities.effort``，但网关模式什么都没有 —— 于是管理端的「推理强度」长期是
按模型 id 猜的（``models._heuristic_efforts``）。这个模块负责拿真实请求问上游。

**两个问题分开问，别混成一个「置信度」**（这是上一版的教训）：

1. **这个模型支持哪些档位**（档位集合）—— 问**会校验 effort 的那条通道**。先试该引擎
   的原生协议（Claude→``/v1/messages``、Codex→``/v1/responses``）：原生若会校验，它才是
   引擎真正发送的通道，档位也从它实测。但实测 lab 网关（New API）的 ``/v1/messages`` 是
   Anthropic→OpenAI 的翻译壳，**对 effort 全字段静默 200、也不回 thinking 块** —— 在这条
   通道上逐档实测注定无梯度（上一版据此把「网关不认 effort」误报成「模型没有区分度」）。
   **原生不校验就直接不扫它**，改问 ``/v1/chat/completions``：它**会**校验（非法值 400 +
   自报集合）且**会**给 ``reasoning_tokens`` 梯度，用它拿真实档位集合。
2. **该引擎真正发送的那条通道认不认 effort**（通道效力）—— 单独记一个
   ``native_effort_effective``。原生通道对非法值照单全收（200）即为不认；这正是原生那次
   非法值请求唯一的用途（不再逐档扫它）。明细字段 ``channel_note`` 给管理员一句人话。
   档位是真的、但这条网关的 Anthropic 端点不生效，两件事都要如实说，不能互相盖掉。

探测手法（对每条通道各自适用）：

1. **非法值自报**（每模型 1 次请求，最省）—— 发一个不存在的 effort 值，很多上游会
   回 400 并把合法集合写在错误里（``Supported values are: 'none', 'minimal', ...``）。
2. **逐档实测**（自报拿不到时）—— 逐档发真实请求，按 HTTP 4xx（明确拒绝）与非 4xx
   （接受）定出集合；再按 ``reasoning_tokens`` / ``reasoning_content``（Responses /
   Chat 协议）或 thinking 块（Messages 协议）看档间有没有梯度。

**两个引擎走不同协议**（与 ADR-0012 一致）：Claude 引擎原生打 ``/v1/messages``、
Codex 引擎原生打 ``/v1/responses``。用错协议会得出与真实使用不符的结论。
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
#: 整个探测被拖到分钟级。64 token 足够看出「这档被不被接受」；梯度观察在小预算下会被
#: 截平，所以「全档接受且无梯度」只标 medium，不会据此判成「没有档位」。
SWEEP_MAX_OUTPUT_TOKENS = 64
#: 同一模型的各档并发数。逐档串行在慢上游上会把单模型拖到分钟级（曾实测 111s/模型），
#: 而档位之间互不依赖，并发发即可。
PROBE_LEVEL_WORKERS = 6
MAX_RESPONSE_BYTES = 1_048_576

#: 探测结果的格式版本。**探测方法学变了就+1**：结果按版本读，旧版本条目一律当没探过
#: （回落上报 / 启发式），否则旧方法学算出来的错结论会一直挂在管理端。v2 起区分
#: 「档位集合」与「引擎原生通道认不认 effort」两件事；v3 起原生不校验时不再扫它
#: （档位直接取 chat），旧 v2 条目里「原生扫出来的 medium/无法核实」因此作废重探。
PROBE_VERSION = 3

#: 探测用的题：短、确定性高，只用来判断「这档能不能发出去、有没有思考」。
_PROBE_PROMPT = "What is 17*23? Answer with just the number."

#: 非法 effort 值：上游若校验就会回 400 并自报合法集合；若静默 200 则说明这条通道不认它。
_ILLEGAL_LEVEL = "__awb_probe__"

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

#: 协议标签。``messages`` / ``responses`` 是引擎原生通道，``chat`` 是校验兜底通道。
PROTOCOL_MESSAGES = "messages"
PROTOCOL_RESPONSES = "responses"
PROTOCOL_CHAT = "chat"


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


def _reasoning_signal(payload: Any, *, protocol: str) -> int | None:
    """这次响应里「思考」的量。返回 None 表示协议形状不认识（不是「没有思考」）。

    - ``responses``：``usage.output_tokens_details.reasoning_tokens``
    - ``chat``：``usage.completion_tokens_details.reasoning_tokens``，或
      ``choices[0].message.reasoning_content`` 字数；正常返回但无 thinking 字段算 0。
    - ``messages``：thinking / redacted_thinking 块字数。
    """
    if not isinstance(payload, dict):
        return None
    if protocol in (PROTOCOL_RESPONSES, PROTOCOL_CHAT):
        usage = payload.get("usage")
        if isinstance(usage, dict):
            details = usage.get("output_tokens_details") or usage.get("completion_tokens_details")
            if isinstance(details, dict) and isinstance(details.get("reasoning_tokens"), int):
                return int(details["reasoning_tokens"])
            if isinstance(usage.get("reasoning_tokens"), int):
                return int(usage["reasoning_tokens"])
        if protocol == PROTOCOL_RESPONSES:
            return 0 if payload.get("status") in ("completed", "incomplete", "in_progress") else None
        choices = payload.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            message = choices[0].get("message")
            if isinstance(message, dict):
                reasoning = message.get("reasoning_content")
                if isinstance(reasoning, str):
                    return len(reasoning)
                if message.get("content") is not None:
                    return 0
        return None
    # Claude 引擎（Messages 协议）
    content = payload.get("content")
    if isinstance(content, list):
        total = 0
        for block in content:
            if isinstance(block, dict) and block.get("type") in ("thinking", "redacted_thinking"):
                total += len(str(block.get("thinking") or ""))
        return total
    return None


def _claude_request_spec(level: str | None) -> tuple[dict[str, Any], dict[str, str]]:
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
    return payload, {"anthropic-beta": "oauth-2025-04-20,effort-2025-11-24"}


def _codex_request_spec(level: str | None) -> tuple[dict[str, Any], dict[str, str]]:
    """Codex 引擎（Responses 协议）的一次探测请求。"""
    payload: dict[str, Any] = {
        "model": "",  # 调用方填
        "input": _PROBE_PROMPT,
        "max_output_tokens": SWEEP_MAX_OUTPUT_TOKENS,
    }
    if level is not None:
        payload["reasoning"] = {"effort": level}
    return payload, {}


def _chat_request_spec(level: str | None) -> tuple[dict[str, Any], dict[str, str]]:
    """校验兜底通道（Chat Completions 协议）的一次探测请求。

    档位字段是 OpenAI 风格的顶层 ``reasoning_effort``；这是网关**会**校验的那条路
    （实测非法值 400 + 自报集合），原生通道哑了时用它拿真实档位。
    """
    payload: dict[str, Any] = {
        "model": "",  # 调用方填
        "max_tokens": SWEEP_MAX_OUTPUT_TOKENS,
        "messages": [{"role": "user", "content": _PROBE_PROMPT}],
    }
    if level is not None:
        payload["reasoning_effort"] = level
    return payload, {}


#: 网关抖动/过载时会回的瞬时状态码：这是「这次没答上来」，不是「上游拒绝该档」。
#: 探测必须把它和确定性 4xx（400/422 = 明确不支持）分开，否则会把网关打嗝误判成
#: 「该档不支持」，进而给出错的档位集合。
_TRANSIENT_STATUSES = frozenset({429, 500, 502, 503, 504})


def _send_retry(send: Any, level: str | None) -> tuple[int | None, Any, str]:
    """发一次请求，网络类失败与瞬时 5xx/429 各重试一次。

    网关抖动是常态（实测同一请求 2s→11.5s→超时，模型映射/限流时回 503），一次失败
    不足以断定「通道不认 effort」「该档不支持」或「上游不可达」。400/422 是确定性答复，
    不重试。
    """
    status: int | None = None
    payload: Any = None
    raw = ""
    for _attempt in range(3):
        status, payload, raw = send(level)
        if status is not None and status not in _TRANSIENT_STATUSES:
            break
    return status, payload, raw


def _native_endpoint(engine: str) -> tuple[str, str]:
    """该引擎原生通道的 URL 与协议标签。"""
    base = (platset.gateway_base() or "").rstrip("/")
    if engine == ENGINE_CODEX:
        return f"{base}/v1/responses", PROTOCOL_RESPONSES
    return f"{base}/v1/messages", PROTOCOL_MESSAGES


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

    native_url, native_protocol = _native_endpoint(eng)
    base_headers = {"Accept": "application/json", "Content-Type": "application/json", "Authorization": f"Bearer {key}"}
    native_headers = dict(base_headers)
    if eng == ENGINE_CLAUDE:
        native_headers["x-api-key"] = key
        native_headers["anthropic-version"] = "2023-06-01"

    def send_native(level: str | None) -> tuple[int | None, Any, str]:
        spec, extra = _codex_request_spec(level) if eng == ENGINE_CODEX else _claude_request_spec(level)
        spec["model"] = model_id
        return _request(native_url, {**native_headers, **extra}, spec, timeout=timeout_sec)

    def send_chat(level: str | None) -> tuple[int | None, Any, str]:
        spec, extra = _chat_request_spec(level)
        spec["model"] = model_id
        return _request(
            f"{base}/v1/chat/completions", {**base_headers, **extra}, spec, timeout=timeout_sec
        )

    # ── 阶段 1：非法值自报（原生通道）────────────────────────────────────
    status, payload, raw = _send_retry(send_native, _ILLEGAL_LEVEL)
    if status is None:
        return _result(
            model_id, eng, started, ok=False, code="UPSTREAM_UNREACHABLE", detail=raw,
            protocol=native_protocol,
        )
    native_effective: bool
    if status >= 400:
        detail = _error_text(payload, raw)
        reported = _parse_self_reported_levels(detail)
        if reported:
            levels = _legal_levels(reported, eng)
            if levels:
                return _result(
                    model_id, eng, started, ok=True, efforts=levels, default=_pick_default(levels),
                    method="self_report", confidence="high", protocol=native_protocol,
                    native_protocol=native_protocol, native_effort_effective=True,
                    detail=f"upstream declared: {', '.join(levels)}",
                )
        # 400 但没自报列表：可能是「这个值非法但我列不出来」，也可能是参数压根不认。
        # 退回逐档实测，让真实产出说话。
        if status not in (400, 422):
            return _result(
                model_id, eng, started, ok=False, code=f"HTTP_{status}", detail=_sanitize(detail),
                protocol=native_protocol,
            )
        native_effective = True  # 上游拒绝了非法值 → 这条通道确实在解析 effort
    else:
        # 非法值回 200 = 这条通道对 effort 照单全收、不做校验（实测 lab 网关的
        # /v1/messages 翻译壳就是这样）。原生通道不能拿来定档位。
        native_effective = False

    # ── 阶段 2：档位从哪里取 ────────────────────────────────────────────
    if native_effective:
        # 原生通道会校验（拒绝非法值）→ 它才是引擎真正发送的通道，档位也从它实测。
        native_sweep = _sweep(model_id, eng, started, send_native, protocol=native_protocol)
        if native_sweep.get("ok"):
            native_sweep["native_protocol"] = native_protocol
            native_sweep["native_effort_effective"] = True
        return native_sweep

    # 原生通道对 effort 照单全收（不校验）→ 在这条通道上逐档扫注定无梯度，**不再扫**，
    # 直接问会校验的 chat 通道拿真实档位集合。原生那次非法值请求留着的唯一作用，是回答
    # 「引擎真正发送的这条通道认不认 effort」（管理端的通道提醒就来自它）。
    chat = _probe_chat(model_id, eng, started, send_chat)
    if chat is not None and chat.get("ok"):
        chat["native_protocol"] = native_protocol
        chat["native_effort_effective"] = False
        # 只有 chat 自己也在校验（拒绝了非法值 / 有档被拒）时，它的档位集合才可信。
        # 两条通道都静默接受 → 档位无从核实，标 low（管理端显示「上游不校验」）+ 如实说明。
        chat_validated = chat.get("method") == "chat_self_report" or bool(chat.get("validated"))
        if chat_validated:
            chat["channel_note"] = (
                f"本网关 {native_protocol} 通道不校验 effort（非法值照 200）；"
                f"档位取自 {PROTOCOL_CHAT} 通道，该通道经 {native_protocol} 发送时 effort 可能不生效"
            )
        else:
            chat["confidence"] = "low"
            chat["channel_note"] = (
                f"本网关 {native_protocol} 与 {PROTOCOL_CHAT} 通道都不校验 effort，档位无法核实"
            )
        return chat
    # chat 通道也不可用（例如纯 Anthropic 代理没有 /v1/chat/completions）：退回原生扫描
    # 兜底。档位集合无法核实（原生不校验），如实标注，不编造。
    native_sweep = _sweep(model_id, eng, started, send_native, protocol=native_protocol)
    if native_sweep.get("ok"):
        native_sweep["native_protocol"] = native_protocol
        native_sweep["native_effort_effective"] = False
        native_sweep["channel_note"] = (
            f"{native_protocol} 通道不识别 effort，且 {PROTOCOL_CHAT} 通道探测不可用，档位无法核实"
        )
    return native_sweep


def _probe_chat(
    model_id: str, engine: str, started: float, send_chat: Any
) -> dict[str, Any] | None:
    """在会校验的 chat 通道上定档位。通道不可用（网络 / 非 4xx 硬错）返回 None。"""
    status, payload, raw = _send_retry(send_chat, _ILLEGAL_LEVEL)
    if status is None:
        return None
    if status >= 400:
        if status not in (400, 422):
            return None
        reported = _parse_self_reported_levels(_error_text(payload, raw))
        if reported:
            levels = _legal_levels(reported, engine)
            if levels:
                return _result(
                    model_id, engine, started, ok=True, efforts=levels, default=_pick_default(levels),
                    method="chat_self_report", confidence="high", protocol=PROTOCOL_CHAT,
                    detail=f"upstream declared (chat): {', '.join(levels)}",
                )
    out = _sweep(model_id, engine, started, send_chat, protocol=PROTOCOL_CHAT)
    if out.get("method") == "sweep":
        out["method"] = "chat_sweep"
    return out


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
    - HTTP 4xx（400/422 等）：上游**明确拒绝**这一档 → 不在可选集里。有任一档被拒即
      说明上游逐档校验，集合可信。
    - HTTP 200：上游接受 → 该档可选。
    - 网络失败 / 瞬时 5xx（重试后仍失败）：**探不出结论**。此时档位**保留在集合里**
      （保守包含：客户端滑杆本就会按引擎 clamp，漏掉一个真档比多留一个的代价大），
      但不再宣称高置信。

    「接受但产出为 0」的档（如 deepseek 的 ``minimal`` 等同关闭思考）仍算可选 ——
    那是真实的「最低档」，不是不存在。客户端滑杆要能选到它。
    """
    levels = list(effort_ids_for_engine(engine))

    def probe_one(level: str) -> tuple[str, int | None]:
        status, payload, _raw = _send_retry(send, level)
        if status is None:
            return level, None  # 网络异常重试后仍失败，这一档探不出结论
        if status in _TRANSIENT_STATUSES:
            return level, None  # 网关过载/抖动，不是「该档不支持」
        if status >= 400:
            return level, -1  # 上游明确拒绝该档（400/422 等确定性 4xx）
        return level, _reasoning_signal(payload, protocol=protocol)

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

    rejected = [lvl for lvl, v in known.items() if v == -1]
    unknown = [lvl for lvl, v in observed.items() if v is None]
    # 未探出结论的档按「保留」处理：不因网关打嗝把一个真档从滑杆上抹掉。
    accepted = [lvl for lvl, v in observed.items() if v != -1]
    # 所有档都被上游明确拒绝 → 这个模型在该协议下没有可用档。
    if not accepted:
        return _result(
            model_id, engine, started, ok=True, efforts=[], default=None, method="sweep",
            confidence="high", protocol=protocol,
            detail="no effort level accepted by upstream",
        )

    ordered = sorted(accepted, key=_level_order(engine))
    rejected.sort(key=_level_order(engine))
    unknown.sort(key=_level_order(engine))
    gradient = len({v for v in known.values() if v != -1}) > 1
    if rejected:
        confidence = "high"
        detail = f"upstream rejected {rejected}; accepted {ordered}"
    elif gradient:
        confidence = "high"
        detail = f"reasoning output varies by level: {known}"
    else:
        confidence = "medium"
        detail = "upstream accepts every level; output shows no gradient (levels unvalidated)"
    if unknown:
        confidence = "medium"  # 有档没问出来，不吹成高置信
        detail = f"{detail}; undetermined (kept): {unknown}"
    out = _result(
        model_id, engine, started, ok=True, efforts=ordered, default=_pick_default(ordered),
        method="sweep", confidence=confidence, protocol=protocol, detail=detail,
    )
    out["validated"] = bool(rejected)
    out["gradient"] = gradient
    return out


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
    native_protocol: str | None = None,
    native_effort_effective: bool | None = None,
    channel_note: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "model_id": model_id,
        "engine": engine,
        "ok": ok,
        "probe_version": PROBE_VERSION,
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
    if native_protocol:
        out["native_protocol"] = native_protocol
    if native_effort_effective is not None:
        out["native_effort_effective"] = native_effort_effective
    if channel_note:
        out["channel_note"] = _sanitize(channel_note)
    return out


__all__ = ["probe_model_efforts", "PROBE_TIMEOUT_SEC"]
