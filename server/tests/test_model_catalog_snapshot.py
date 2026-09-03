from __future__ import annotations

import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from awb_server.engine.model_catalog_snapshot import ModelCatalogSnapshotManager
from awb_server.core.control_store import InMemoryControlStore


class ModelCatalogSnapshotTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = InMemoryControlStore()
        self.now = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)
        self.calls = 0

    def manager(self, fetch=None) -> ModelCatalogSnapshotManager:
        def default_fetch():
            self.calls += 1
            return {"source": "gateway", "models": [{"id": "model-a"}]}, "node_a"

        return ModelCatalogSnapshotManager(
            self.store,
            fetch or default_fetch,
            ttl_seconds=300,
            now=lambda: self.now,
        )

    def test_first_get_refreshes_once_and_persists(self) -> None:
        manager = self.manager()
        first = manager.get()
        self.assertIn(first["catalog_meta"]["ready"], (True, False))
        manager.wait_for_idle(2)
        ready = manager.get()
        self.assertTrue(ready["catalog_meta"]["ready"])
        self.assertEqual(ready["catalog"]["models"][0]["id"], "model-a")
        self.assertEqual(self.calls, 1)

        restored = self.manager()
        restored_ready = restored.get()
        self.assertTrue(restored_ready["catalog_meta"]["ready"])
        self.assertEqual(self.calls, 1)

    def test_stale_refresh_failure_keeps_last_success(self) -> None:
        manager = self.manager()
        manager.refresh()
        self.now += timedelta(seconds=301)

        def failed_fetch():
            raise RuntimeError("node offline")

        failing = self.manager(failed_fetch)
        stale = failing.get()
        self.assertTrue(stale["catalog_meta"]["ready"])
        self.assertTrue(stale["catalog_meta"]["stale"])
        failing.wait_for_idle(2)
        after = failing.get()
        self.assertEqual(after["catalog"]["models"][0]["id"], "model-a")
        self.assertEqual(after["catalog_meta"]["last_error"], "node offline")

    def test_single_flight_background_refresh(self) -> None:
        def slow_fetch():
            self.calls += 1
            time.sleep(0.05)
            return {"source": "gateway", "auth_mode": "gateway", "models": [{"id": "model-a"}]}, "node_a"

        manager = self.manager(slow_fetch)
        self.assertTrue(manager.refresh_background())
        self.assertFalse(manager.refresh_background())
        manager.wait_for_idle(2)
        self.assertEqual(self.calls, 1)

    def test_unlabeled_catalog_is_not_served_as_current_mode(self) -> None:
        self.store.set_platform_setting(
            "model.catalog.snapshot",
            {
                "by_mode": {
                    "gateway": {
                        "catalog": {"models": [{"id": "claude-sonnet-4-5"}]},
                        "auth_mode": "gateway",
                        "stale": False,
                        "fetched_at": self.now.isoformat(timespec="seconds"),
                        "expires_at": (self.now + timedelta(seconds=300)).isoformat(timespec="seconds"),
                    }
                }
            },
        )
        result = self.manager(lambda: (_ for _ in ()).throw(RuntimeError("do not refresh"))).get()
        ids = [m["id"] for m in (result["catalog"].get("models") or [])]
        self.assertNotIn("claude-sonnet-4-5", ids)
        self.assertFalse(result["catalog_meta"]["ready"])

    def test_unlabeled_refresh_does_not_poison_gateway_after_subscription(self) -> None:
        mode = {"value": "claude_subscription"}

        def fetch():
            self.calls += 1
            if mode["value"] == "claude_subscription":
                return {
                    "source": "anthropic",
                    "auth_mode": "claude_subscription",
                    "models": [{"id": "claude-sonnet-4-5"}],
                }, "node_a"
            return {"models": [{"id": "claude-sonnet-4-5"}]}, "node_a"

        manager = ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            current_mode=lambda: mode["value"],
        )
        manager.refresh()
        self.assertEqual(manager.get()["catalog"]["models"][0]["id"], "claude-sonnet-4-5")

        mode["value"] = "gateway"
        switched = manager.get()
        ids = [m["id"] for m in (switched["catalog"].get("models") or [])]
        self.assertNotIn("claude-sonnet-4-5", ids)
        self.assertFalse(switched["catalog_meta"]["ready"])

        manager.refresh()
        after = manager.get()
        ids = [m["id"] for m in (after["catalog"].get("models") or [])]
        self.assertNotIn("claude-sonnet-4-5", ids)
        self.assertEqual(after["catalog_meta"]["last_error"], "refreshed catalog has no auth_mode or source")

        mode["value"] = "claude_subscription"
        self.assertEqual(manager.get()["catalog"]["models"][0]["id"], "claude-sonnet-4-5")

    def test_secret_fields_are_removed(self) -> None:
        manager = self.manager(lambda: ({
            "models": [{"id": "model-a", "token": "secret"}],
            "api_key": "secret",
            "source": "gateway",
            "auth_mode": "gateway",
        }, "node_a"))
        result = manager.refresh()
        self.assertNotIn("api_key", result["catalog"])
        self.assertNotIn("token", result["catalog"]["models"][0])

    def test_mode_switch_does_not_serve_other_catalog(self) -> None:
        mode = {"value": "gateway"}

        def fetch():
            self.calls += 1
            if mode["value"] == "gateway":
                return {"source": "gateway", "auth_mode": "gateway", "models": [{"id": "deepseek-v4-flash"}]}, "node_a"
            return {"source": "anthropic", "auth_mode": "claude_subscription", "models": [{"id": "claude-sonnet-4-5"}]}, "node_a"

        manager = ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            current_mode=lambda: mode["value"],
        )
        manager.refresh()
        self.assertEqual(manager.get()["catalog"]["models"][0]["id"], "deepseek-v4-flash")

        mode["value"] = "claude_subscription"
        switched = manager.get()
        if switched["catalog"]:
            self.assertEqual(switched["catalog"]["models"][0]["id"], "claude-sonnet-4-5")
        else:
            self.assertFalse(switched["catalog_meta"]["ready"])
            manager.wait_for_idle(2)
            switched = manager.get()
            self.assertEqual(switched["catalog"]["models"][0]["id"], "claude-sonnet-4-5")
        restored = manager.get()
        self.assertEqual(restored["catalog"]["models"][0]["id"], "claude-sonnet-4-5")

        mode["value"] = "gateway"
        back = manager.get()
        self.assertEqual(back["catalog"]["models"][0]["id"], "deepseek-v4-flash")


if __name__ == "__main__":
    unittest.main()
