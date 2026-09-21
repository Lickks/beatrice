"""C1（冻结决策）管理端 HTTP 面：目录刷新 RPC 立即返回 pending，后台收敛。

旧实现把「等节点回报 applied（0.5s 轮询，最长 30s）+ 逐节点串行 RPC」全放在请求
线程里，最坏 45s+，点什么卡什么。新契约：

- 刷新 RPC 立即返回（pending/loading 标志在 catalog_meta 里）；
- 探节点 + 收敛在后台 singleflight 里跑，同引擎并发刷新去重；
- 120 秒未收敛由看门狗记明确失败（last_error），last-good 目录原样保留；
- 两引擎各写各的存储 key，绝不在同一个 JSON 上做 read-modify-write。
"""

from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from awb_common.config import Settings
from awb_cp.app import create_control_plane_app
from awb_cp.model_catalog import MODEL_CATALOG_REFRESH_TIMEOUT_SEC
from test_control_plane import sqlite_control_store


class _NodeResponse:
    def __init__(self, payload: dict) -> None:
        self.payload = payload

    def __enter__(self) -> "_NodeResponse":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def read(self) -> bytes:
        return json.dumps(self.payload).encode("utf-8")


def _catalog_result(model_id: str = "claude-sonnet-4-5") -> dict:
    return {
        "result": {
            "catalog": {
                "source": "gateway",
                "auth_mode": "gateway",
                "models": [{"id": model_id}],
            }
        }
    }


class ModelCatalogRefreshRpcTests(unittest.TestCase):
    def _app_client(self, store, urlopen) -> _PatchedClient:
        """在 patch 生效期内建 TestClient。"""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        settings = Settings(
            role="control-plane",
            data_dir=Path(tmp.name),
            admin_token="admin-test",
            control_signing_key_path=Path(tmp.name) / "signing.key",
        )
        with patch("awb_cp.control_store.ControlStore", return_value=store):
            app = create_control_plane_app(settings)
        return _PatchedClient(app, urlopen)

    def _applied_node(self, service, store, name: str) -> dict:
        node = service.create_node(name=name, public_url=f"https://{name}.example")["node"]
        revision = int(service.runtime_config()["revision"])
        store.update_node(
            node["id"],
            status="online",
            desired_config_revision=revision,
            applied_config_revision=revision,
            config_sync_status="applied",
        )
        return node

    def test_refresh_rpc_returns_immediately_with_pending(self) -> None:
        """点刷新：RPC 在节点还在慢慢回答时就返回，目录位先给 pending。"""
        store = sqlite_control_store()
        requests: list[dict] = []
        release = threading.Event()

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            requests.append(body)
            # 节点 3 秒后才回答——旧实现在请求线程里等它，这条断言立刻红。
            release.wait(3)
            return _NodeResponse(_catalog_result())

        with self._app_client(store, urlopen) as (client, service):
            self._applied_node(service, store, "slow-node")
            headers = {"Authorization": "Bearer admin-test"}
            started = time.monotonic()
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            elapsed = time.monotonic() - started
            release.set()

            self.assertEqual(response.status_code, 200, response.text)
            self.assertLess(elapsed, 1.0, f"刷新 RPC 耗时 {elapsed:.2f}s——还在请求线程里等节点")
            result = response.json()["result"]
            self.assertTrue(result["catalog_meta"]["loading"])
            self.assertTrue(result["catalog_meta"]["pending"])

            # 后台收敛：singleflight 等它落地，然后设置里能看到目录。
            client.app.state.model_catalog_snapshots.wait_for_idle(5)
            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(settings["catalog"]["source"], "gateway")
            self.assertTrue(settings["catalog_meta"]["ready"])
            self.assertFalse(settings["catalog_meta"]["loading"])

    def test_concurrent_refresh_rpcs_singleflight_one_node_call(self) -> None:
        """同引擎并发刷新去重：两个管理员同时点，节点只被探一次。"""
        store = sqlite_control_store()
        requests: list[dict] = []
        release = threading.Event()

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            requests.append(body)
            release.wait(3)
            return _NodeResponse(_catalog_result())

        with self._app_client(store, urlopen) as (client, service):
            self._applied_node(service, store, "dedup-node")
            headers = {"Authorization": "Bearer admin-test"}
            # 两连击都落在第一轮还在跑的窗口里（release 未 set）：
            # 第二发必须命中 singleflight，节点只被探一次。
            first = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            second = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            release.set()
            client.app.state.model_catalog_snapshots.wait_for_idle(5)
            self.assertEqual(first.status_code, 200, first.text)
            self.assertEqual(second.status_code, 200, second.text)
            # 只数 claude 引擎的刷新：codex 空桶在 settings_get 里会自己起后台刷新，
            # 那是另一条链路的合法调用，与「claude 并发刷新去重」无关。
            catalog_refreshes = [
                row for row in requests
                if row["method"] == "model_catalog_refresh"
                and not (row.get("params") or {}).get("engine")
            ]
            self.assertEqual(len(catalog_refreshes), 1)

    def test_pending_node_converges_in_background(self) -> None:
        """节点还没回报 applied：RPC 先回 pending，后台等它应用完再收敛。

        旧契约是「请求线程里等节点」，这里改判：请求立刻回来，收敛发生在后台。
        """
        store = sqlite_control_store()

        def urlopen(request, timeout=None):
            return _NodeResponse(_catalog_result())

        with self._app_client(store, urlopen) as (client, service):
            revision = int(service.runtime_config()["revision"])
            node = service.create_node(name="late", public_url="https://late.example")["node"]
            store.update_node(
                node["id"],
                status="online",
                desired_config_revision=revision,
                applied_config_revision=0,
                config_sync_status="pending",
            )

            def apply_soon() -> None:
                time.sleep(0.3)
                store.update_node(
                    node["id"],
                    status="online",
                    desired_config_revision=revision,
                    applied_config_revision=revision,
                    config_sync_status="applied",
                )

            threading.Thread(target=apply_soon, daemon=True).start()
            headers = {"Authorization": "Bearer admin-test"}
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            self.assertTrue(response.json()["result"]["catalog_meta"]["loading"])

            client.app.state.model_catalog_snapshots.wait_for_idle(10)
            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(settings["catalog"]["source"], "gateway")

    def test_failed_node_reports_error_in_meta_not_http(self) -> None:
        """没有节点应用了当前配置：不再是 HTTP 400，而是 pending + 后台记 last_error。"""
        store = sqlite_control_store()

        def urlopen(request, timeout=None):  # pragma: no cover - 不应被调用
            raise AssertionError("no node applied; node RPC must not fire")

        with self._app_client(store, urlopen) as (client, service):
            revision = int(service.runtime_config()["revision"])
            node = service.create_node(name="broken", public_url="https://broken.example")["node"]
            store.update_node(
                node["id"],
                status="online",
                desired_config_revision=revision,
                applied_config_revision=0,
                config_sync_status="failed",
            )
            headers = {"Authorization": "Bearer admin-test"}
            started = time.monotonic()
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertLess(time.monotonic() - started, 1.0)
            self.assertEqual(response.status_code, 200, response.text)
            result = response.json()["result"]
            self.assertFalse(result["catalog_meta"]["ready"])

            client.app.state.model_catalog_snapshots.wait_for_idle(5)
            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertIn(
                "applied the current runtime config", settings["catalog_meta"]["last_error"]
            )
            self.assertTrue(settings["catalog_meta"]["stale"])

    def test_refresh_deadline_is_120_seconds(self) -> None:
        with self._app_client(sqlite_control_store(), lambda *a, **k: None) as (client, _service):
            self.assertEqual(
                client.app.state.model_catalog_snapshots.refresh_timeout_seconds,
                MODEL_CATALOG_REFRESH_TIMEOUT_SEC,
            )
            self.assertEqual(MODEL_CATALOG_REFRESH_TIMEOUT_SEC, 120.0)
            self.assertEqual(
                client.app.state.codex_model_catalog_snapshots.refresh_timeout_seconds,
                MODEL_CATALOG_REFRESH_TIMEOUT_SEC,
            )

    def test_codex_refresh_rpc_returns_immediately(self) -> None:
        store = sqlite_control_store()
        requests: list[dict] = []
        release = threading.Event()

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            requests.append(body)
            release.wait(3)
            payload = _catalog_result("codex-model")
            payload["result"]["catalog"]["engine"] = "codex"
            return _NodeResponse(payload)

        with self._app_client(store, urlopen) as (client, service):
            self._applied_node(service, store, "codex-node")
            headers = {"Authorization": "Bearer admin-test"}
            started = time.monotonic()
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_codex_model_catalog_refresh", "params": {}},
            )
            elapsed = time.monotonic() - started
            release.set()
            self.assertEqual(response.status_code, 200, response.text)
            self.assertLess(elapsed, 1.0)
            self.assertTrue(response.json()["result"]["codex_catalog_meta"]["loading"])
            client.app.state.codex_model_catalog_snapshots.wait_for_idle(5)


class _PatchedClient:
    """TestClient + urlopen patch 的组合：patch 要覆盖请求全程，不能只罩住建 app。"""

    def __init__(self, app, urlopen) -> None:
        from fastapi.testclient import TestClient

        self._patcher = patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen)
        self._client = TestClient(app)

    def __enter__(self) -> tuple[Any, Any]:
        self._patcher.start()
        return self, self._client.app.state.control_plane

    def __exit__(self, *_: object) -> None:
        self._patcher.stop()

    def post(self, *args: Any, **kwargs: Any):
        return self._client.post(*args, **kwargs)

    @property
    def app(self):
        return self._client.app


if __name__ == "__main__":
    unittest.main()
