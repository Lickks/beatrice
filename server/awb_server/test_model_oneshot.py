"""model_oneshot guards: input caps, model resolution, rate limit, usage."""

from __future__ import annotations

from typing import Any

import pytest

from awb_server import model_oneshot
from awb_server.model_oneshot import OneShotError, resolve_model_candidates, run_oneshot
from awb_server.store import Operator

CATALOG = {
    "models": [
        {"id": "claude-opus-5"},
        {"id": "claude-haiku-4-5"},
    ],
    "default_model": "claude-opus-5",
}


def _operator(op_id: str = "op1") -> Operator:
    return Operator(
        id=op_id,
        name=op_id,
        display_name=op_id,
        personal_root="/tmp/none",
        created_at="2026-08-22T00:00:00Z",
    )


class _Store:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def record_usage(self, operator: Operator, **kwargs: Any) -> dict[str, Any]:
        self.calls.append({"operator": operator.id, **kwargs})
        return {}


@pytest.fixture(autouse=True)
def _catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(model_oneshot.modelsmod, "list_models", lambda **_: CATALOG)
    # 网关清单缺省与目录一致；要测「目录里有、网关没有」的用例自己覆盖它。
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "gateway_model_ids",
        lambda: [m["id"] for m in CATALOG["models"]],
    )
    monkeypatch.setattr(model_oneshot.platset, "oneshot_model", lambda: "")
    # Every test gets a fresh limiter so ordering cannot leak between them.
    monkeypatch.setattr(
        model_oneshot, "_limiter", model_oneshot.RateLimiter(max_calls=10, window_sec=60.0)
    )


def test_candidates_put_the_lite_model_first() -> None:
    assert resolve_model_candidates(None) == ["claude-haiku-4-5", "claude-opus-5"]


def test_candidates_skip_a_model_the_gateway_cannot_serve(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """目录里被强插的默认模型不在网关清单里 —— 照发必然 503,不能进候选。"""
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "list_models",
        lambda **_: {
            "models": [{"id": "ghost-flash"}, {"id": "claude-haiku-4-5"}, {"id": "claude-opus-5"}],
            "default_model": "ghost-flash",
        },
    )
    assert resolve_model_candidates(None) == ["claude-haiku-4-5", "claude-opus-5"]


def test_pinned_model_leads_the_chain_but_keeps_the_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(model_oneshot.platset, "oneshot_model", lambda: "claude-opus-5")
    assert resolve_model_candidates(None) == ["claude-opus-5", "claude-haiku-4-5"]


def test_unserveable_pinned_model_is_ignored(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(model_oneshot.platset, "oneshot_model", lambda: "gpt-not-ours")
    assert resolve_model_candidates(None) == ["claude-haiku-4-5", "claude-opus-5"]


def test_an_explicit_model_never_falls_back_to_another_one() -> None:
    """Auto 审阅传会话自己的模型 —— 偷偷换一个会得出与会话不符的裁决。"""
    assert resolve_model_candidates("claude-opus-5") == ["claude-opus-5"]


def test_candidates_reject_an_unknown_id() -> None:
    with pytest.raises(OneShotError) as e:
        resolve_model_candidates("gpt-not-ours")
    assert e.value.code == "model_not_found"


@pytest.mark.parametrize("prompt", ["", "   ", None, 42])
def test_bad_prompts_are_rejected(prompt: object) -> None:
    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt=prompt)
    assert e.value.code == "bad_params"


def test_oversized_prompt_is_rejected() -> None:
    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="x" * (model_oneshot.MAX_PROMPT_CHARS + 1))
    assert e.value.code == "bad_params"


def test_max_tokens_is_clamped() -> None:
    assert model_oneshot._clamp_max_tokens(None) == model_oneshot.DEFAULT_MAX_TOKENS
    assert model_oneshot._clamp_max_tokens(0) == 1
    assert model_oneshot._clamp_max_tokens(10_000) == model_oneshot.MAX_MAX_TOKENS
    assert model_oneshot._clamp_max_tokens("nope") == model_oneshot.DEFAULT_MAX_TOKENS


def test_rate_limit_is_per_operator(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        model_oneshot, "_limiter", model_oneshot.RateLimiter(max_calls=1, window_sec=60.0)
    )
    # Fail after the limiter so the first call consumes the budget without
    # needing a live upstream.
    monkeypatch.setattr(
        model_oneshot,
        "_messages_target",
        lambda: (_ for _ in ()).throw(OneShotError("no upstream", "upstream_unreachable", 503)),
    )
    with pytest.raises(OneShotError) as first:
        run_oneshot(_Store(), _operator("op1"), prompt="hi")
    assert first.value.code == "upstream_unreachable"

    with pytest.raises(OneShotError) as second:
        run_oneshot(_Store(), _operator("op1"), prompt="hi")
    assert second.value.code == "rate_limited"

    # A different operator still has its own budget.
    with pytest.raises(OneShotError) as other:
        run_oneshot(_Store(), _operator("op2"), prompt="hi")
    assert other.value.code == "upstream_unreachable"


def test_successful_call_returns_text_and_records_usage(monkeypatch: pytest.MonkeyPatch) -> None:
    store = _Store()
    monkeypatch.setattr(model_oneshot, "_messages_target", lambda: ("http://x/v1/messages", {}))

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return (
                b'{"content":[{"type":"text","text":"fix(x): \xe4\xbf\xae"}],'
                b'"usage":{"input_tokens":12,"output_tokens":7}}'
            )

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", lambda *_a, **_k: _Response())

    result = run_oneshot(store, _operator(), prompt="diff...")

    assert result["text"] == "fix(x): 修"
    assert result["model"] == "claude-haiku-4-5"
    assert store.calls == [
        {
            "operator": "op1",
            "input_tokens": 12,
            "output_tokens": 7,
            "cache_read_tokens": 0,
            "cache_creation_tokens": 0,
            "model": "claude-haiku-4-5",
            "source": "oneshot",
        }
    ]


def test_empty_model_output_is_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(model_oneshot, "_messages_target", lambda: ("http://x/v1/messages", {}))

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return b'{"content":[]}'

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", lambda *_a, **_k: _Response())

    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="diff...")
    assert e.value.code == "upstream_failed"


def _responder(monkeypatch: pytest.MonkeyPatch, by_model: dict[str, bytes]) -> list[str]:
    """按请求体里的 model 返回不同响应；返回实际被请求过的模型顺序。"""
    seen: list[str] = []

    class _Response:
        def __init__(self, body: bytes) -> None:
            self._body = body

        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return self._body

    def _urlopen(request: Any, **_k: Any) -> _Response:
        import json as _json

        model = _json.loads(request.data.decode())["model"]
        seen.append(model)
        body = by_model.get(model)
        if body is None:
            raise model_oneshot.urllib.error.HTTPError(
                "http://x", 503, "no channel", {}, None  # type: ignore[arg-type]
            )
        return _Response(body)

    monkeypatch.setattr(model_oneshot, "_messages_target", lambda: ("http://x/v1/messages", {}))
    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)
    return seen


_OK_BODY = b'{"content":[{"type":"text","text":"\xe6\xa0\x87\xe9\xa2\x98"}],"usage":{}}'


def test_a_model_the_gateway_cannot_route_falls_through_to_the_next(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen = _responder(monkeypatch, {"claude-opus-5": _OK_BODY})  # haiku → 503

    result = run_oneshot(_Store(), _operator(), prompt="hi")

    assert result["model"] == "claude-opus-5"
    assert seen == ["claude-haiku-4-5", "claude-opus-5"]


def test_an_empty_answer_also_falls_through(monkeypatch: pytest.MonkeyPatch) -> None:
    """推理模型把预算全花在思考上、一个 text block 都不吐 —— 换下一个,别整体哑掉。"""
    seen = _responder(
        monkeypatch,
        {"claude-haiku-4-5": b'{"content":[{"type":"text","text":""}]}', "claude-opus-5": _OK_BODY},
    )

    assert run_oneshot(_Store(), _operator(), prompt="hi")["model"] == "claude-opus-5"
    assert seen == ["claude-haiku-4-5", "claude-opus-5"]


def test_auth_failure_does_not_burn_the_other_candidates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """401/403 换谁都一样,试第二个只是白付一次延迟。"""
    seen: list[str] = []

    def _urlopen(request: Any, **_k: Any) -> Any:
        import json as _json

        seen.append(_json.loads(request.data.decode())["model"])
        raise model_oneshot.urllib.error.HTTPError("http://x", 401, "nope", {}, None)  # type: ignore[arg-type]

    monkeypatch.setattr(model_oneshot, "_messages_target", lambda: ("http://x/v1/messages", {}))
    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="hi")
    assert e.value.code == "auth_invalid"
    assert seen == ["claude-haiku-4-5"]


def test_the_chain_is_capped(monkeypatch: pytest.MonkeyPatch) -> None:
    """全挂时最多试 MAX_MODEL_ATTEMPTS 个,不能把 best-effort 调用拖成长等待。"""
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "list_models",
        lambda **_: {"models": [{"id": f"m{i}-mini"} for i in range(6)], "default_model": "m0-mini"},
    )
    monkeypatch.setattr(
        model_oneshot.modelsmod, "gateway_model_ids", lambda: [f"m{i}-mini" for i in range(6)]
    )
    seen = _responder(monkeypatch, {})  # 全部 503

    with pytest.raises(OneShotError):
        run_oneshot(_Store(), _operator(), prompt="hi")
    assert len(seen) == model_oneshot.MAX_MODEL_ATTEMPTS


def test_rate_limit_env_override(monkeypatch: pytest.MonkeyPatch) -> None:
    """限流阈值可用 env 调,坏值一律落默认——不允许把桶配成 0 或负数把功能锁死。"""
    monkeypatch.delenv("AWB_ONESHOT_RATE_LIMIT_PER_MIN", raising=False)
    assert model_oneshot._rate_limit_per_min() == model_oneshot.DEFAULT_RATE_LIMIT_PER_MIN

    monkeypatch.setenv("AWB_ONESHOT_RATE_LIMIT_PER_MIN", "120")
    assert model_oneshot._rate_limit_per_min() == 120

    for bad in ("", "  ", "abc", "0", "-5"):
        monkeypatch.setenv("AWB_ONESHOT_RATE_LIMIT_PER_MIN", bad)
        assert model_oneshot._rate_limit_per_min() == model_oneshot.DEFAULT_RATE_LIMIT_PER_MIN
