"""Unit tests for admin-configurable model overrides (context window / display name)."""

from __future__ import annotations

import pytest

from awb_server import models as modelsmod
from awb_server import platform_settings as platset


class _FakeStore:
    """In-memory platform_settings store (mirrors Store.get/set/delete)."""

    def __init__(self) -> None:
        self._data: dict[str, object] = {}

    def get_platform_setting(self, key: str) -> object | None:
        return self._data.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None) -> None:
        self._data[key] = value

    def delete_platform_setting(self, key: str) -> bool:
        return self._data.pop(key, None) is not None


@pytest.fixture(autouse=True)
def _configure_store() -> None:
    platset.configure(store=_FakeStore(), settings=None)


def test_model_overrides_roundtrip() -> None:
    platset.set_model_override("deepseek-v4-flash", context_window=1_000_000, actor="test")
    ov = platset.model_overrides()
    assert ov == {"deepseek-v4-flash": {"context_window": 1_000_000}}

    platset.set_model_override("deepseek-v4-flash", display_name="DeepSeek Flash", actor="test")
    ov = platset.model_overrides()
    assert ov == {
        "deepseek-v4-flash": {
            "context_window": 1_000_000,
            "display_name": "DeepSeek Flash",
        }
    }

    assert platset.delete_model_override("deepseek-v4-flash", actor="test") is True
    assert platset.model_overrides() == {}
    assert platset.delete_model_override("deepseek-v4-flash", actor="test") is False


def test_model_override_rejects_bad_window() -> None:
    with pytest.raises(ValueError):
        platset.set_model_override("m1", context_window=100, actor="test")
    with pytest.raises(ValueError):
        platset.set_model_override("m1", context_window=99_000_000, actor="test")
    with pytest.raises(ValueError):
        platset.set_model_override("bad id!", actor="test")


def test_resolved_context_window_override_wins() -> None:
    # known table: deepseek-v4-flash -> 1M
    assert modelsmod.resolved_context_window("deepseek-v4-flash") == 1_000_000
    # unknown -> None (falls back to default elsewhere)
    assert modelsmod.resolved_context_window("custom-model") is None

    platset.set_model_override("deepseek-v4-flash", context_window=200_000, actor="test")
    assert modelsmod.resolved_context_window("deepseek-v4-flash") == 200_000

    platset.set_model_override("custom-model", context_window=1_000_000, actor="test")
    assert modelsmod.resolved_context_window("custom-model") == 1_000_000


def test_normalize_entry_applies_override() -> None:
    entry = modelsmod._normalize_model_entry("custom-model")
    assert entry["context_window"] == modelsmod.DEFAULT_CONTEXT_WINDOW

    platset.set_model_override(
        "custom-model", context_window=1_000_000, display_name="Custom", actor="test"
    )
    entry = modelsmod._normalize_model_entry("custom-model")
    assert entry["context_window"] == 1_000_000
    assert entry["display_name"] == "Custom"
    assert entry["override"] is True


def test_list_models_merges_manual_overrides(monkeypatch) -> None:
    # Simulate a gateway that returns one model, plus one admin-only model.
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0: (
            [{"id": "gw-model", "name": "GW", "context_window": 64_000}],
            None,
        ),
    )
    platset.set_model_override("manual-model", context_window=1_000_000, actor="test")
    platset.set_model_override("gw-model", context_window=200_000, actor="test")

    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert "manual-model" in ids
    assert ids["manual-model"]["context_window"] == 1_000_000
    assert ids["manual-model"]["override"] is True
    # admin override wins over gateway-reported 64K
    assert ids["gw-model"]["context_window"] == 200_000
    assert ids["gw-model"]["override"] is True
    assert catalog["source"] == "gateway"


def test_sdk_model_string_uses_override_window() -> None:
    from awb_server.runtime_claude import TurnRuntime

    rt = TurnRuntime.__new__(TurnRuntime)

    # known 1M model stays 1M-suffixed by default
    assert rt._sdk_model_string("deepseek-v4-flash") == "deepseek-v4-flash[1m]"
    # unknown model without override: no suffix
    assert rt._sdk_model_string("custom-model") == "custom-model"

    # admin demotes deepseek to 200K -> suffix must disappear
    platset.set_model_override("deepseek-v4-flash", context_window=200_000, actor="test")
    assert rt._sdk_model_string("deepseek-v4-flash") == "deepseek-v4-flash"

    # admin promotes an unknown model to 1M -> suffix must appear
    platset.set_model_override("custom-model", context_window=1_000_000, actor="test")
    assert rt._sdk_model_string("custom-model") == "custom-model[1m]"


def test_apply_patch_model_overrides() -> None:
    platset.apply_patch(
        {"model_overrides": {"a": {"context_window": 128_000}, "b": {"display_name": "B"}}},
        actor="test",
    )
    ov = platset.model_overrides()
    assert ov["a"] == {"context_window": 128_000}
    assert ov["b"] == {"display_name": "B"}

    platset.apply_patch({"model_overrides": {}}, actor="test")
    assert platset.model_overrides() == {}
