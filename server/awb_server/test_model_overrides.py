"""Unit tests for admin-configurable model overrides (context window / display name)."""

from __future__ import annotations

import json
import time

import pytest
from fastapi import HTTPException

from awb_server import engine_auth
from awb_server import models as modelsmod
from awb_server import platform_settings as platset
from awb_server.admin_service import AdminService
from awb_server.rpc import RpcRouter
from awb_server.store import AuthContext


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
    modelsmod.invalidate_gateway_models_cache()
    with engine_auth._lock:
        engine_auth._catalog_cache = None
        engine_auth._catalog_cache_at = 0.0
        engine_auth._catalog_cache_source = "static"
        engine_auth._catalog_last_source = "static"
        engine_auth._catalog_last_error = None


class _Response:
    def __init__(self, payload: object) -> None:
        self._body = json.dumps(payload).encode()

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self) -> bytes:
        return self._body



def test_gateway_force_refresh_bypasses_cache_and_keeps_last_known_good(monkeypatch) -> None:
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(modelsmod, "_gateway_key", lambda: "key")
    payloads: list[object] = [
        {"data": [{"id": "gateway-old"}]},
        {"data": [{"id": "gateway-new"}]},
        RuntimeError("offline"),
    ]

    def urlopen(*args: object, **kwargs: object) -> _Response:
        result = payloads.pop(0)
        if isinstance(result, Exception):
            raise result
        return _Response(result)

    monkeypatch.setattr(modelsmod.urllib.request, "urlopen", urlopen)

    first, err = modelsmod._fetch_gateway_models()
    cached, cached_err = modelsmod._fetch_gateway_models()
    refreshed, refresh_err = modelsmod._fetch_gateway_models(force_refresh=True)
    stale, stale_err = modelsmod._fetch_gateway_models(force_refresh=True)

    assert [m["id"] for m in first] == ["gateway-old"]
    assert cached == first and cached_err is None and err is None
    assert [m["id"] for m in refreshed] == ["gateway-new"]
    assert refresh_err is None
    assert [m["id"] for m in stale] == ["gateway-new"]
    assert stale_err == "gateway probe failed: offline"
    assert payloads == []


def test_gateway_refresh_marks_stale_and_first_failure_falls_back(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_GATEWAY)
    good = modelsmod._normalize_model_entry({"id": "gateway-known"})
    assert good is not None
    modelsmod._gateway_models_cache = (time.monotonic(), ([good], None))
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda: "")

    stale = modelsmod.list_models(force_refresh=True)
    assert stale["source"] == "gateway-stale"
    assert stale["error"] == "ANTHROPIC_BASE_URL not set"
    assert "gateway-known" in {m["id"] for m in stale["models"]}

    modelsmod.invalidate_gateway_models_cache()
    fallback = modelsmod.list_models(force_refresh=True)
    assert fallback["source"] == "fallback"
    assert fallback["error"] == "ANTHROPIC_BASE_URL not set"


def test_subscription_force_refresh_uses_last_known_good(monkeypatch) -> None:
    monkeypatch.setattr(platset, "subscription_default_model", lambda: "claude-known")
    monkeypatch.setattr(engine_auth, "load_oauth", lambda refresh_if_needed=True: {"accessToken": "x"})
    outcomes = [
        ([{"id": "claude-known", "name": "Known", "context_window": 200_000}], None),
        ([], "anthropic HTTP 503"),
    ]
    monkeypatch.setattr(engine_auth, "_fetch_official_models", lambda oauth: outcomes.pop(0))

    fresh = engine_auth.subscription_catalog_meta(force_refresh=True)
    stale = engine_auth.subscription_catalog_meta(force_refresh=True)

    assert fresh["source"] == "anthropic"
    assert fresh["error"] is None
    assert stale["source"] == "anthropic-stale"
    assert stale["error"] == "anthropic HTTP 503"
    assert [m["id"] for m in stale["models"]] == ["claude-known"]


def test_admin_model_catalog_refresh_is_admin_only_and_does_not_stop_daemon(monkeypatch) -> None:
    service = AdminService(_FakeStore())  # type: ignore[arg-type]
    stopped: list[bool] = []
    service.ccmgr = type("CcMgr", (), {"stop_all": lambda self: stopped.append(True)})()
    router = RpcRouter(_FakeStore(), admin=service)  # type: ignore[arg-type]
    catalog = {
        "models": [{"id": "m1"}],
        "default_model": "m1",
        "source": "gateway",
        "error": None,
        "auth_mode": "gateway",
    }
    monkeypatch.setattr(modelsmod, "list_models", lambda *, force_refresh=False: catalog)

    result = router.dispatch(AuthContext(kind="admin"), "admin_model_catalog_refresh", {})
    assert result["catalog"] == catalog
    assert result["stale"] is False
    assert stopped == []

    with pytest.raises(HTTPException) as exc:
        router.dispatch(AuthContext(kind="operator"), "admin_model_catalog_refresh", {})
    assert exc.value.status_code == 403


def test_gateway_settings_invalidate_before_probe_and_stop_daemon(monkeypatch) -> None:
    service = AdminService(_FakeStore())  # type: ignore[arg-type]
    events: list[str] = []
    def stop_all() -> int:
        events.append("stop")
        return 1

    service.ccmgr = type("CcMgr", (), {"stop_all": lambda self: stop_all()})()
    monkeypatch.setattr(service, "_restart_gateway_proxy", lambda: "proxy")
    monkeypatch.setattr(service, "platform_settings_get", lambda: {})
    monkeypatch.setattr(modelsmod, "invalidate_gateway_models_cache", lambda: events.append("invalidate"))
    monkeypatch.setattr(
        service,
        "_probe_gateway",
        lambda *, force_refresh=False: events.append(f"probe:{force_refresh}") or {"ok": True},
    )

    result = service.platform_settings_set(
        {"gateway_base_url": "https://new.example", "gateway_api_key": "new-key"}
    )

    assert events == ["stop", "invalidate", "probe:True"]
    assert result["probe"] == {"ok": True}
    assert result["daemons_stopped"] == 1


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


def test_model_override_efforts_roundtrip() -> None:
    platset.set_model_override(
        "deepseek-v4-flash",
        context_window=1_000_000,
        efforts=["low", "medium", "high"],
        default_effort="high",
        actor="test",
    )
    ov = platset.model_overrides()
    assert ov["deepseek-v4-flash"]["efforts"] == ["low", "medium", "high"]
    assert ov["deepseek-v4-flash"]["default_effort"] == "high"

    # 改档位时旧 default 若不在新档位里必须报错（set_model_override 校验）。
    with pytest.raises(ValueError):
        platset.set_model_override(
            "deepseek-v4-flash",
            efforts=["low", "medium"],
            default_effort="high",
            actor="test",
        )

    # 清档位同时清掉 default_effort。
    platset.set_model_override("deepseek-v4-flash", efforts=[], actor="test")
    ov = platset.model_overrides()
    assert "efforts" not in ov["deepseek-v4-flash"]
    assert "default_effort" not in ov["deepseek-v4-flash"]

    # 仅清 default_effort（空串），保留 efforts。
    platset.set_model_override(
        "deepseek-v4-flash", efforts=["low", "high"], default_effort="high", actor="test"
    )
    platset.set_model_override("deepseek-v4-flash", default_effort="", actor="test")
    ov = platset.model_overrides()
    assert ov["deepseek-v4-flash"]["efforts"] == ["low", "high"]
    assert "default_effort" not in ov["deepseek-v4-flash"]


def test_effort_heuristics_and_gateway_capabilities(monkeypatch) -> None:
    # 轻量模型 → 三段；旗舰 → 五段
    assert modelsmod._heuristic_efforts("deepseek-v4-flash") == ["low", "medium", "high"]
    assert modelsmod._heuristic_efforts("claude-opus-4-6") == [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
    ]
    # 网关 capabilities.efforts 被解析
    assert modelsmod._efforts_from_gateway_entry(
        {"id": "m1", "capabilities": {"efforts": ["low", "high"]}}
    ) == ["low", "high"]
    assert modelsmod._efforts_from_gateway_entry(
        {"id": "m1", "capabilities": {"effort_levels": ["high", "max"]}}
    ) == ["high", "max"]
    # 非法值过滤 + 去重
    assert modelsmod._valid_efforts(["low", "bogus", "low", "max"]) == ["low", "max"]

    # _normalize_model_entry：capabilities.efforts 落进条目
    entry = modelsmod._normalize_model_entry(
        {"id": "gw-opus", "name": "GW Opus", "capabilities": {"efforts": ["low", "high", "max"]}}
    )
    assert entry["efforts"] == ["low", "high", "max"]
    assert entry["default_effort"] == "high"
    # 无能力 → 启发式
    entry = modelsmod._normalize_model_entry({"id": "gw-flash", "name": "GW Flash"})
    assert entry["efforts"] == ["low", "medium", "high"]

    # 覆盖优先级：override > 网关 > 启发式（mock 返回归一化后的真实形状）
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0: (
            [
                modelsmod._normalize_model_entry(
                    {"id": "gw-flash", "name": "GW Flash", "capabilities": {"efforts": ["low", "medium"]}}
                ),
                modelsmod._normalize_model_entry({"id": "gw-opus", "name": "GW Opus"}),
            ],
            None,
        ),
    )
    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert ids["gw-flash"]["efforts"] == ["low", "medium"]
    assert ids["gw-opus"]["efforts"] == ["low", "medium", "high", "xhigh", "max"]

    platset.set_model_override("gw-flash", efforts=["low"], default_effort="low", actor="test")
    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert ids["gw-flash"]["efforts"] == ["low"]
    assert ids["gw-flash"]["default_effort"] == "low"


def test_agent_capabilities_per_model_efforts(monkeypatch) -> None:
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0: (
            [
                modelsmod._normalize_model_entry(
                    {"id": "gw-opus", "name": "GW Opus", "capabilities": {"efforts": ["low", "high", "max"]}}
                ),
                modelsmod._normalize_model_entry({"id": "gw-flash", "name": "GW Flash"}),
            ],
            None,
        ),
    )
    caps = modelsmod.agent_capabilities()
    by_id = {m["id"]: m for m in caps["availableModels"]}
    assert by_id["gw-opus"]["efforts"] == ["low", "high", "max"]
    assert by_id["gw-opus"]["defaultEffort"] == "high"
    # flash 无能力 → 启发式三段
    assert by_id["gw-flash"]["efforts"] == ["low", "medium", "high"]
    assert by_id["gw-flash"]["defaultEffort"] == "high"
    # 全局 effortLevels 只列实际出现的档位（含 max，无 xhigh）
    level_ids = {e["id"] for e in caps["effortLevels"]}
    assert "max" in level_ids
    assert "xhigh" not in level_ids
