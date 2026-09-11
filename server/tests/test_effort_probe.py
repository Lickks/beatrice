"""档位探测模块单测：上游自报解析、逐档扫判定、协议分派、原生通道哑时的 chat 兜底。

不真打网络：``_request`` 被替换成脚本化的假响应，逐模型断言判定结果。
"""

from __future__ import annotations

import json

import pytest

from awb_common.admin import platform_settings as platset
from awb_common.engine import effort_probe as ep


class _FakeStore:
    def __init__(self) -> None:
        self._data: dict[str, object] = {}

    def get_platform_setting(self, key: str) -> object | None:
        return self._data.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None) -> None:
        self._data[key] = value

    def delete_platform_setting(self, key: str) -> bool:
        return self._data.pop(key, None) is not None


@pytest.fixture(autouse=True)
def _configure(monkeypatch) -> None:
    platset.configure(store=_FakeStore(), settings=None)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gw.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "sk-test")


def _patch_requests(monkeypatch, handler):
    """把 _request 换成脚本化实现；handler(url, payload) -> (status, json, raw)。"""
    calls: list[dict] = []

    def fake(url, headers, payload, *, timeout):
        calls.append({"url": url, "headers": headers, "payload": payload})
        return handler(url, payload)

    monkeypatch.setattr(ep, "_request", fake)
    return calls


# ── 阶段 1：非法值自报 ────────────────────────────────────────────────────────


def test_self_report_parsed_from_error_text(monkeypatch) -> None:
    def handler(url, payload):
        return (
            400,
            {
                "error": {
                    "message": "Invalid value: 'zzz'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'."
                }
            },
            "",
        )

    calls = _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("gpt-5.4", engine="codex")
    assert out["ok"] is True
    assert out["method"] == "self_report"
    assert out["confidence"] == "high"
    assert out["native_effort_effective"] is True
    # Codex 可选集含 minimal，但不含 none（none 是关闭档，不进可选项）
    assert out["efforts"] == ["minimal", "low", "medium", "high", "xhigh", "max"]
    assert out["default_effort"] == "high"
    # 只打了 1 次（自报成功就不该再逐档扫）
    assert len(calls) == 1


def test_self_report_filters_to_engine_set(monkeypatch) -> None:
    """上游自报里带 ultra，但 Claude 引擎不该收（Claude Code 认不了）。"""

    def handler(url, payload):
        return (
            400,
            {"error": {"message": "Supported values are: 'low', 'medium', 'high', 'max', 'ultra'."}},
            "",
        )

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("m1", engine="claude")
    assert out["ok"] is True
    assert "ultra" not in out["efforts"]
    assert out["efforts"] == ["low", "medium", "high", "max"]


def test_deepseek_style_no_list_falls_back_to_sweep(monkeypatch) -> None:
    """只回「value invalid」不给列表 → 退回原生通道逐档实测。"""

    def handler(url, payload):
        effort = (payload.get("reasoning") or {}).get("effort")
        if effort == "__awb_probe__":
            return (400, {"error": {"message": "value `zzz` is invalid"}}, "")
        # max / ultra 上游明确拒绝；minimal 等同关闭（rt=0）；其余有思考产出。
        if effort in ("max", "ultra"):
            return (400, {"error": {"message": "unsupported"}}, "")
        rt = {"minimal": 0, "low": 50, "medium": 60, "high": 70, "xhigh": 55}.get(effort, 0)
        return (200, {"object": "response", "status": "completed", "usage": {"output_tokens_details": {"reasoning_tokens": rt}}}, "")

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("deepseek-v4-flash", engine="codex")
    assert out["ok"] is True
    assert out["method"] == "sweep"
    # 有档被上游明确拒绝 → 逐档校验成立，高置信。
    assert out["confidence"] == "high"
    assert out["native_effort_effective"] is True
    # max 被上游 400 拒 → 不在可选集；minimal 被接受（rt=0，等同关闭思考）→ 仍是合法最低档。
    assert out["efforts"] == ["minimal", "low", "medium", "high", "xhigh"]


def test_sweep_all_accepted_is_medium_not_low(monkeypatch) -> None:
    """逐档扫自身：所有档都被接受且无梯度 → 仍回「被接受的档」，标 medium，不谎报「没有档位」。

    这是 ``_sweep`` 的单元语义。整条链路下若这条通道还被判为「不校验」（非法值也 200），
    置信度会再被降到 low（见 both-mute 用例）—— 那是通道效力层面的判断，与这里不冲突。
    """

    def send(_level):
        return (200, {"status": "completed", "usage": {"output_tokens_details": {"reasoning_tokens": 100}}}, "")

    out = ep._sweep("grok-x", "codex", 0.0, send, protocol="responses")
    assert out["ok"] is True
    assert out["confidence"] == "medium"
    assert out["efforts"] == ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]


# ── 原生通道哑时的 chat 兜底 ──────────────────────────────────────────────────


def test_claude_mute_native_falls_back_to_chat_self_report(monkeypatch) -> None:
    """lab 网关实测场景：/v1/messages 对 effort 静默 200 → 档位改从 chat 取，并标注通道不生效。

    原生通道既然不校验，就**不再逐档扫它**（扫了也永远无梯度、纯烧请求）；只留 1 次非法值
    请求判通道效力，档位全部问 chat。
    """

    def handler(url, payload):
        if "chat" in url:
            return (
                400,
                {
                    "error": {
                        "message": "Invalid value: '__awb_probe__'. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'."
                    }
                },
                "",
            )
        # 原生 messages 通道：对非法 effort 照单全收。
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    calls = _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("gpt-5.6-terra", engine="claude")
    assert out["ok"] is True
    assert out["method"] == "chat_self_report"
    assert out["protocol"] == "chat"
    assert out["native_protocol"] == "messages"
    assert out["native_effort_effective"] is False
    assert out["efforts"] == ["low", "medium", "high", "xhigh", "max"]
    assert "不校验 effort" in out["channel_note"]
    # 原生 messages 只被问了一次（判效力），档位全部走 chat —— 不再逐档扫 messages。
    native_calls = [c for c in calls if c["url"].endswith("/v1/messages")]
    assert len(native_calls) == 1
    assert native_calls[0]["payload"]["output_config"]["effort"] == "__awb_probe__"
    assert any(c["url"].endswith("/v1/chat/completions") for c in calls)


def test_both_channels_mute_marks_low_confidence(monkeypatch) -> None:
    """原生与 chat 都不校验 effort → 档位无从核实，标 low 并如实说明（不编）。

    注意：chat 通道会真的逐档扫（它是档位来源），但若它自己也不校验（全 200 无梯度），
    结论只能是「上游不校验的兜底集合」，不能当高置信真值。
    """

    def handler(url, payload):
        # 两条通道都对任何 effort 回 200、无梯度。
        if "chat" in url:
            return (200, {"choices": [{"message": {"content": "ok"}}], "usage": {}}, "")
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("weird-model", engine="claude")
    assert out["ok"] is True
    assert out["confidence"] == "low"
    assert out["native_effort_effective"] is False
    assert "都不校验" in out["channel_note"]


def test_sweep_transient_5xx_not_counted_as_rejected(monkeypatch) -> None:
    """网关 503 是「这次没答上来」，不是「该档不支持」——不能据此把档从集合里删掉。"""

    def handler(url, payload):
        effort = (payload.get("reasoning") or {}).get("effort")
        if effort == "__awb_probe__":
            return (400, {"error": {"message": "Supported values are: 'low', 'high'."}}, "")
        # high 这一档网关过载（503），不该被当成被上游拒绝。
        if effort == "high":
            return (503, {"error": {"message": "no available channel"}}, "")
        return (200, {"status": "completed", "usage": {"output_tokens_details": {"reasoning_tokens": 40}}}, "")

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("m1", engine="codex")
    # 自报已给集合，不会走到 sweep；直接验 sweep 路径。
    out = ep._sweep("m1", "codex", 0.0, lambda lvl: handler("x", {"reasoning": {"effort": lvl}}), protocol="responses")
    assert out["ok"] is True
    assert "high" in out["efforts"]
    assert out["confidence"] == "medium"  # 没有确定性拒绝证据，不吹成 high


def test_native_mute_chat_unavailable_marks_channel(monkeypatch) -> None:
    """原生通道哑、chat 也不可用时，仍回原生扫描结果，但如实标注「通道不识别 effort」。"""

    def handler(url, payload):
        if "chat" in url:
            return (503, {"error": {"message": "no available channel"}}, "")
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("opus", engine="claude")
    assert out["ok"] is True
    assert out["protocol"] == "messages"
    assert out["native_effort_effective"] is False
    assert "无法核实" in out["channel_note"]
    assert out["efforts"] == ["low", "medium", "high", "xhigh", "max"]


def test_no_gateway_returns_error(monkeypatch) -> None:
    monkeypatch.setattr(platset, "gateway_base", lambda: "")
    out = ep.probe_model_efforts("m1", engine="claude")
    assert out["ok"] is False
    assert out["code"] == "NO_GATEWAY"


def test_upstream_unreachable(monkeypatch) -> None:
    _patch_requests(monkeypatch, lambda url, payload: (None, None, "timeout"))
    out = ep.probe_model_efforts("m1", engine="claude")
    assert out["ok"] is False
    assert out["code"] == "UPSTREAM_UNREACHABLE"


# ── 协议分派 ──────────────────────────────────────────────────────────────────


def test_claude_engine_hits_messages_with_effort_beta(monkeypatch) -> None:
    calls = _patch_requests(
        monkeypatch,
        lambda url, payload: (
            400,
            {"error": {"message": "Supported values are: 'low', 'medium', 'high'."}},
            "",
        ),
    )
    ep.probe_model_efforts("opus", engine="claude")
    assert calls[0]["url"].endswith("/v1/messages")
    assert "effort-2025-11-24" in calls[0]["headers"].get("anthropic-beta", "")
    assert calls[0]["payload"]["output_config"]["effort"] == "__awb_probe__"


def test_codex_engine_hits_responses(monkeypatch) -> None:
    calls = _patch_requests(
        monkeypatch,
        lambda url, payload: (
            400,
            {"error": {"message": "Supported values are: 'low', 'high'."}},
            "",
        ),
    )
    ep.probe_model_efforts("gpt-5.6-sol", engine="codex")
    assert calls[0]["url"].endswith("/v1/responses")
    assert calls[0]["payload"]["reasoning"]["effort"] == "__awb_probe__"


def test_secret_redaction_in_detail(monkeypatch) -> None:
    _patch_requests(
        monkeypatch,
        lambda url, payload: (500, {"error": {"message": "boom sk-test leaked"}}, ""),
    )
    out = ep.probe_model_efforts("m1", engine="claude")
    assert "sk-test" not in json.dumps(out)


# ── admin_service 结果投影 ────────────────────────────────────────────────────


def test_admin_service_projection_keeps_channel_fields(monkeypatch) -> None:
    """admin_service.effort_probe 的结果投影必须带上通道字段。

    上一版这里按字段白名单重建 dict，漏了 native_effort_effective / channel_note，
    管理端拿到的探测结果里通道效力永远是 None——档位是真的但「这条通道不生效」的
    提醒整个丢了。
    """

    def fake_probe(model_id, *, engine="claude", timeout_sec=None):
        return {
            "model_id": model_id,
            "ok": True,
            "efforts": ["low", "medium", "high"],
            "default_effort": "high",
            "method": "chat_self_report",
            "confidence": "high",
            "probe_version": ep.PROBE_VERSION,
            "protocol": "chat",
            "native_protocol": "messages",
            "native_effort_effective": False,
            "channel_note": "messages 通道不校验 effort",
            "detail": "upstream declared (chat)",
            "probed_at": 123,
        }

    monkeypatch.setattr(ep, "probe_model_efforts", fake_probe)
    from awb_common.admin.admin_service import AdminService

    svc = AdminService(store=_FakeStore())
    out = svc.effort_probe(models=["m1"], engine="claude")
    entry = out["results"]["m1"]
    assert entry["native_protocol"] == "messages"
    assert entry["native_effort_effective"] is False
    assert entry["channel_note"] == "messages 通道不校验 effort"
    assert entry["probe_version"] == ep.PROBE_VERSION


# ── 版本门禁：旧方法学的结果当没探过 ─────────────────────────────────────────


def test_stale_probe_version_ignored_on_read() -> None:
    """老方法学（无 probe_version / 低版本）的结果一律丢弃，回落上报 / 启发式。

    探测方法学变了，旧结论就是错的；不能让它继续挂在管理端。``effort_probe`` 与
    ``effort_probes`` 两个读口都要挡。
    """
    platset.set_effort_probes(
        "claude",
        {
            "old-model": {"efforts": ["low", "high"], "probe_version": ep.PROBE_VERSION - 1},
            "legacy-model": {"efforts": ["low", "high"]},  # v1：没有版本字段
            "new-model": {
                "efforts": ["low", "medium", "high"],
                "probe_version": ep.PROBE_VERSION,
            },
        },
        actor="test",
    )
    assert platset.effort_probe("old-model", engine="claude") is None
    assert platset.effort_probe("legacy-model", engine="claude") is None
    assert platset.effort_probe("new-model", engine="claude") is not None
    assert set(platset.effort_probes(engine="claude")) == {"new-model"}
