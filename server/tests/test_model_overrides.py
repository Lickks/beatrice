"""Unit tests for admin-configurable model overrides (context window / display name)."""

from __future__ import annotations

import json
import time

import pytest

from awb_server.engine import engine_auth
from awb_server.engine import models as modelsmod
from awb_server.admin import platform_settings as platset
from awb_server.admin.admin_service import AdminService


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

    # 探测彻底失败且没有 last-known-good:目录就是空的。以前这里会合成一条
    # 「默认模型」顶上 —— 那是个网关供不出来的假条目,模型选择器照样会列它。
    modelsmod.invalidate_gateway_models_cache()
    unavailable = modelsmod.list_models(force_refresh=True)
    assert unavailable["source"] == "unavailable"
    assert unavailable["models"] == []
    assert unavailable["default_model"] is None
    assert unavailable["error"] == "ANTHROPIC_BASE_URL not set"


def test_subscription_force_refresh_uses_last_known_good(monkeypatch) -> None:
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


def test_claude_context_window_snaps_to_official_tiers() -> None:
    assert platset.normalize_context_window("claude-sonnet-4-5", 500_000) == 200_000
    assert platset.normalize_context_window("claude-opus-4-6", 999_999) == 200_000
    assert platset.normalize_context_window("claude-sonnet-4-5", 1_000_000) == 1_000_000
    assert platset.normalize_context_window("deepseek-v4-flash", 500_000) == 500_000
    assert platset.is_claude_model_id("claude-sonnet-4-5[1m]") is True
    assert platset.is_claude_model_id("deepseek-v4-flash") is False

    platset.set_model_override("claude-sonnet-4-5", context_window=500_000, actor="test")
    assert platset.model_overrides()["claude-sonnet-4-5"]["context_window"] == 200_000
    assert modelsmod.resolved_context_window("claude-sonnet-4-5") == 200_000
    assert modelsmod.claude_runtime_model_id("claude-sonnet-4-5") == "claude-sonnet-4-5"

    platset.set_model_override("claude-sonnet-4-5", context_window=1_000_000, actor="test")
    assert modelsmod.resolved_context_window("claude-sonnet-4-5") == 1_000_000
    assert modelsmod.claude_runtime_model_id("claude-sonnet-4-5") == "claude-sonnet-4-5[1m]"


def test_subscription_catalog_applies_admin_overrides(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(
        engine_auth,
        "subscription_catalog_meta",
        lambda force_refresh=False: {
            "models": [
                {
                    "id": "claude-sonnet-4-5",
                    "name": "Claude Sonnet 4.5",
                    "display_name": "Claude Sonnet 4.5",
                    "context_window": 200_000,
                    "mode": "chat",
                }
            ],
            "default_model": "claude-sonnet-4-5",
            "source": "anthropic",
            "error": None,
        },
    )
    monkeypatch.setattr(engine_auth, "status", lambda: type("S", (), {"ready": True, "error": None})())
    platset.set_model_override("claude-sonnet-4-5", context_window=500_000, actor="test")

    catalog = modelsmod.list_models()
    entry = next(m for m in catalog["models"] if m["id"] == "claude-sonnet-4-5")
    assert entry["context_window"] == 200_000
    assert entry["override"] is True

    platset.set_model_override("claude-sonnet-4-5", context_window=1_000_000, actor="test")
    catalog = modelsmod.list_models()
    entry = next(m for m in catalog["models"] if m["id"] == "claude-sonnet-4-5")
    assert entry["context_window"] == 1_000_000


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


def test_subscription_catalog_does_not_inject_gateway_overrides(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(
        engine_auth,
        "subscription_catalog_meta",
        lambda force_refresh=False: {
            "models": [
                {
                    "id": "claude-sonnet-4-5",
                    "name": "Claude Sonnet 4.5",
                    "display_name": "Claude Sonnet 4.5",
                    "context_window": 200_000,
                    "mode": "chat",
                }
            ],
            "default_model": "claude-sonnet-4-5",
            "source": "anthropic",
            "error": None,
        },
    )
    monkeypatch.setattr(engine_auth, "status", lambda: type("S", (), {"ready": True, "error": None})())
    platset.set_model_override("deepseek-v4-flash", context_window=1_000_000, actor="test")
    platset.set_model_override("claude-sonnet-4-5", display_name="Sonnet", actor="test")

    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert "deepseek-v4-flash" not in ids
    assert ids["claude-sonnet-4-5"]["display_name"] == "Sonnet"
    assert catalog["auth_mode"] == engine_auth.MODE_SUBSCRIPTION


def test_gateway_catalog_injects_admin_overrides(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_GATEWAY)
    platset.set_model_override("manual-model", context_window=1_000_000, actor="test")
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False: (
            [{"id": "deepseek-v4-flash", "name": "DS", "context_window": 1_000_000}],
            None,
        ),
    )

    catalog = modelsmod.list_models()
    ids = {m["id"] for m in catalog["models"]}
    assert "deepseek-v4-flash" in ids
    assert "manual-model" in ids
    assert catalog["auth_mode"] == engine_auth.MODE_GATEWAY


def test_engine_auth_set_invalidates_both_catalogs(monkeypatch) -> None:
    events: list[str] = []
    service = AdminService(_FakeStore())  # type: ignore[arg-type]
    service.settings.isolation_gateway_proxy = False
    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(engine_auth, "set_mode", lambda mode, actor="admin": mode)
    monkeypatch.setattr(modelsmod, "invalidate_model_catalogs", lambda: events.append("invalidate"))
    monkeypatch.setattr(
        engine_auth,
        "status",
        lambda: type(
            "S",
            (),
            {
                "to_public": staticmethod(
                    lambda: {
                        "mode": engine_auth.MODE_GATEWAY,
                        "ready": True,
                        "status": "ok",
                    }
                )
            },
        )(),
    )

    result = service.engine_auth_set(engine_auth.MODE_GATEWAY)

    assert events == ["invalidate"]
    assert result["mode"] == engine_auth.MODE_GATEWAY


def test_sdk_model_string_uses_override_window() -> None:
    # known 1M model stays 1M-suffixed by default
    assert modelsmod.claude_runtime_model_id("deepseek-v4-flash") == "deepseek-v4-flash[1m]"
    # unknown model without override: no suffix
    assert modelsmod.claude_runtime_model_id("custom-model") == "custom-model"

    # admin demotes deepseek to 200K -> suffix must disappear
    platset.set_model_override("deepseek-v4-flash", context_window=200_000, actor="test")
    assert modelsmod.claude_runtime_model_id("deepseek-v4-flash") == "deepseek-v4-flash"

    # admin promotes an unknown model to 1M -> suffix must appear
    platset.set_model_override("custom-model", context_window=1_000_000, actor="test")
    assert modelsmod.claude_runtime_model_id("custom-model") == "custom-model[1m]"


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


def _stub_gateway(monkeypatch, ids=("gw-opus", "gw-flash")) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False: (
            [modelsmod._normalize_model_entry({"id": mid, "name": mid}) for mid in ids],
            None,
        ),
    )


class _Op:
    """够 allowed_model_ids 用的最小 operator。"""

    def __init__(self, model_group_id=None, op_id="user_alice") -> None:
        self.id = op_id
        self.model_group_id = model_group_id


def test_model_group_filters_client_catalog(monkeypatch) -> None:
    """分组：挂组的人只看得到组里的模型；管理端目录不传 operator，拿全量。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_basic": ["gw-flash"]}}, actor="test")

    assert {m["id"] for m in modelsmod.list_models()["models"]} == {"gw-opus", "gw-flash"}
    grouped = modelsmod.list_models(operator=_Op("mgrp_basic"))
    assert {m["id"] for m in grouped["models"]} == {"gw-flash"}
    caps = modelsmod.agent_capabilities(operator=_Op("mgrp_basic"))
    assert {m["id"] for m in caps["availableModels"]} == {"gw-flash"}

    # 没挂组 = 全放行
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {
        "gw-opus",
        "gw-flash",
    }
    # 挂了个还没推下来的组 = 全放行，不能让全员断供
    assert {m["id"] for m in modelsmod.list_models(operator=_Op("mgrp_unknown"))["models"]} == {
        "gw-opus",
        "gw-flash",
    }


def test_model_group_empty_list_means_nothing(monkeypatch) -> None:
    """显式配成空清单的分组是管理员的选择，不是没配。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_none": []}}, actor="test")
    assert modelsmod.list_models(operator=_Op("mgrp_none"))["models"] == []


def test_model_group_does_not_touch_alias_routing(monkeypatch) -> None:
    """别名路由 / 辅助模型是平台内部碎活，不跟分组走 —— 否则子代理都起不来。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_basic": ["gw-flash"]}}, actor="test")
    assert modelsmod.gateway_model_ids() == ["gw-opus", "gw-flash"]
    assert set(modelsmod.alias_models().values()) == {"gw-opus", "gw-flash"}


def test_model_group_subscription_mode(monkeypatch) -> None:
    """订阅模式走同一条过滤：分组绑的是模型 id，与认证模式无关。"""
    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(
        engine_auth,
        "subscription_catalog_meta",
        lambda force_refresh=False: {
            "models": [
                {"id": "claude-opus-4-6", "name": "Opus"},
                {"id": "claude-haiku-4-5", "name": "Haiku"},
            ],
            "source": "subscription",
            "error": None,
        },
    )
    monkeypatch.setattr(
        engine_auth,
        "status",
        lambda: type("S", (), {"ready": True, "error": None})(),
    )
    platset.apply_patch({"model_groups": {"mgrp_lite": ["claude-haiku-4-5"]}}, actor="test")
    grouped = modelsmod.list_models(operator=_Op("mgrp_lite"))
    assert {m["id"] for m in grouped["models"]} == {"claude-haiku-4-5"}
    assert {m["id"] for m in modelsmod.list_models()["models"]} == {
        "claude-opus-4-6",
        "claude-haiku-4-5",
    }


def test_default_model_group_catches_ungrouped(monkeypatch) -> None:
    """没挂组的账号落到默认分组；不设默认分组时仍是全放行。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_basic": ["gw-flash"]}}, actor="test")

    # 没设默认分组：没挂组 = 全放行
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {
        "gw-opus",
        "gw-flash",
    }

    platset.apply_patch({"default_model_group_id": "mgrp_basic"}, actor="test")
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {"gw-flash"}
    # 账号自己挂的组优先于默认分组
    platset.apply_patch({"model_groups": {
        "mgrp_basic": ["gw-flash"], "mgrp_full": ["gw-opus", "gw-flash"],
    }}, actor="test")
    assert {m["id"] for m in modelsmod.list_models(operator=_Op("mgrp_full"))["models"]} == {
        "gw-opus",
        "gw-flash",
    }
    # 清掉默认分组后回到全放行
    platset.apply_patch({"default_model_group_id": ""}, actor="test")
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {
        "gw-opus",
        "gw-flash",
    }


# --- models 表：属性与派生的 override 线格式 ---


def _mem_store():
    from awb_server.core.control_store import InMemoryControlStore

    store = InMemoryControlStore()
    store.sync_models([{"id": "gw-opus", "name": "GW Opus"}], origin="gateway")
    return store


def test_model_attributes_partial_write_keeps_others() -> None:
    """只发一个字段不该清掉别的覆盖 —— 「设为辅助模型」是最常见的单字段调用。"""
    store = _mem_store()
    store.set_model_attributes("gw-opus", display_name_override="定制名", context_window=200_000)
    store.set_model_attributes("gw-opus", is_oneshot=True)
    assert store.model_override_map()["gw-opus"] == {
        "display_name": "定制名",
        "context_window": 200_000,
        "oneshot": True,
    }


def test_model_oneshot_is_exclusive() -> None:
    store = _mem_store()
    store.sync_models([{"id": "gw-flash"}], origin="gateway")
    store.set_model_attributes("gw-opus", is_oneshot=True)
    store.set_model_attributes("gw-flash", is_oneshot=True)
    flagged = [mid for mid, ov in store.model_override_map().items() if ov.get("oneshot")]
    assert flagged == ["gw-flash"]


def test_manual_model_row_exists_without_probe() -> None:
    """手工添加的模型直接落一行，不用等目录刷新就能被分组勾上。"""
    store = _mem_store()
    store.set_model_attributes("hand-added", context_window=128_000)
    assert [row["id"] for row in store.list_model_registry()] == ["gw-opus", "hand-added"]
    group = store.create_model_group(name="g")
    assert store.set_model_group_models(group["id"], ["hand-added"])["model_ids"] == ["hand-added"]


def test_clear_attributes_drops_unprobed_manual_row_only() -> None:
    """删配置：探测到过的模型回到探测值留着行，纯手工加的整行删掉。"""
    store = _mem_store()
    store.set_model_attributes("gw-opus", display_name_override="定制名")
    store.set_model_attributes("hand-added", context_window=128_000)

    assert store.clear_model_attributes("hand-added") is True
    assert [row["id"] for row in store.list_model_registry()] == ["gw-opus"]

    assert store.clear_model_attributes("gw-opus") is True
    assert [row["id"] for row in store.list_model_registry()] == ["gw-opus"]
    assert store.model_override_map() == {}


def test_probe_never_clobbers_attributes_or_drops_rows() -> None:
    """探测只 upsert：不碰管理端覆盖，也不删这次没探到的行。"""
    store = _mem_store()
    store.set_model_attributes("gw-opus", display_name_override="定制名")
    store.sync_models([{"id": "gw-new"}], origin="gateway")
    assert {row["id"] for row in store.list_model_registry()} == {"gw-opus", "gw-new"}
    assert store.model_override_map()["gw-opus"]["display_name"] == "定制名"


def test_legacy_override_import_is_idempotent() -> None:
    """v4→v5 搬迁：从 runtime.config 读旧 JSON 补进表，重复跑不覆盖已有值。"""
    from awb_server.core.control_store import ControlStore, InMemoryControlStore

    store = InMemoryControlStore()
    store.sync_models([{"id": "gw-opus"}], origin="gateway")
    store.set_platform_setting("runtime.config", {"settings": {"model_overrides": {
        "gw-opus": {"display_name": "旧名", "context_window": 200_000},
        "hand-added": {"context_window": 128_000, "oneshot": True},
    }}})

    # 搬迁逻辑只依赖 Protocol 上的几个方法，在内存实现上照跑。
    ControlStore._import_legacy_model_overrides(store)
    assert store.model_override_map() == {
        "gw-opus": {"display_name": "旧名", "context_window": 200_000},
        "hand-added": {"context_window": 128_000, "oneshot": True},
    }
    # 手工模型有了真行，来源标 manual
    assert {row["id"]: row["origin"] for row in store.list_model_registry()} == {
        "gw-opus": "gateway",
        "hand-added": "manual",
    }

    # 再跑一次不覆盖：先改掉一个值，搬迁不应把它改回去
    store.set_model_attributes("gw-opus", display_name_override="新名")
    ControlStore._import_legacy_model_overrides(store)
    assert store.model_override_map()["gw-opus"]["display_name"] == "新名"
