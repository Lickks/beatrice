from __future__ import annotations

import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from awb_server.model_catalog_snapshot import ModelCatalogSnapshotManager
from awb_server.control_store import InMemoryControlStore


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
            return {"models": [{"id": "model-a"}]}, "node_a"

        manager = self.manager(slow_fetch)
        self.assertTrue(manager.refresh_background())
        self.assertFalse(manager.refresh_background())
        manager.wait_for_idle(2)
        self.assertEqual(self.calls, 1)

    def test_secret_fields_are_removed(self) -> None:
        manager = self.manager(lambda: ({
            "models": [{"id": "model-a", "token": "secret"}],
            "api_key": "secret",
        }, "node_a"))
        result = manager.refresh()
        self.assertNotIn("api_key", result["catalog"])
        self.assertNotIn("token", result["catalog"]["models"][0])


if __name__ == "__main__":
    unittest.main()
