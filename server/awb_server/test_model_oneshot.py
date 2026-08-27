"""model_oneshot guards: input caps, model resolution, rate limit, usage."""

from __future__ import annotations

from typing import Any

import pytest

from awb_server import model_oneshot
from awb_server.model_oneshot import OneShotError, resolve_model, run_oneshot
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
    # Every test gets a fresh limiter so ordering cannot leak between them.
    monkeypatch.setattr(
        model_oneshot, "_limiter", model_oneshot.RateLimiter(max_calls=10, window_sec=60.0)
    )


def test_resolve_model_prefers_the_lite_model() -> None:
    assert resolve_model(None) == "claude-haiku-4-5"


def test_resolve_model_honours_an_explicit_catalog_id() -> None:
    assert resolve_model("claude-opus-5") == "claude-opus-5"


def test_resolve_model_rejects_an_unknown_id() -> None:
    with pytest.raises(OneShotError) as e:
        resolve_model("gpt-not-ours")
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


def test_rate_limit_env_override(monkeypatch: pytest.MonkeyPatch) -> None:
    """限流阈值可用 env 调,坏值一律落默认——不允许把桶配成 0 或负数把功能锁死。"""
    monkeypatch.delenv("AWB_ONESHOT_RATE_LIMIT_PER_MIN", raising=False)
    assert model_oneshot._rate_limit_per_min() == model_oneshot.DEFAULT_RATE_LIMIT_PER_MIN

    monkeypatch.setenv("AWB_ONESHOT_RATE_LIMIT_PER_MIN", "120")
    assert model_oneshot._rate_limit_per_min() == 120

    for bad in ("", "  ", "abc", "0", "-5"):
        monkeypatch.setenv("AWB_ONESHOT_RATE_LIMIT_PER_MIN", bad)
        assert model_oneshot._rate_limit_per_min() == model_oneshot.DEFAULT_RATE_LIMIT_PER_MIN
