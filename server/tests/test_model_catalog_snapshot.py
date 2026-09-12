from __future__ import annotations

import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_cp.model_catalog import ModelCatalogSnapshotManager
from test_control_plane import sqlite_control_store


class ModelCatalogSnapshotTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sqlite_control_store()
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

        # 上面这次 get() 发现桶是空的,已经在后台起了一轮刷新;不等它落地就再 refresh(),
        # 这次调用会退化成「等别人刷完」,拿到 last_error 直接抛出来。要验的是刷新本身
        # 的行为,不是这个竞态。
        manager.wait_for_idle(2)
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


class ModelCatalogEngineDimensionTests(unittest.TestCase):
    """engine 维度分桶不能串味:claude / codex 两份目录必须互不可见。"""

    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.now = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)

    def _manager(self, fetch, *, engine: str) -> ModelCatalogSnapshotManager:
        return ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            engine=engine,
        )

    def test_claude_and_codex_share_store_without_leaking_models(self) -> None:
        claude_mgr = self._manager(
            lambda: (
                {"source": "gateway", "auth_mode": "gateway", "engine": "claude", "models": [{"id": "claude-x"}]},
                "node_a",
            ),
            engine=ENGINE_CLAUDE,
        )
        codex_mgr = self._manager(
            lambda: (
                {"source": "gateway", "auth_mode": "gateway", "engine": "codex", "models": [{"id": "codex-y"}]},
                "node_a",
            ),
            engine=ENGINE_CODEX,
        )

        claude_mgr.refresh()
        codex_mgr.refresh()

        claude_ids = [m["id"] for m in claude_mgr.get()["catalog"]["models"]]
        codex_ids = [m["id"] for m in codex_mgr.get()["catalog"]["models"]]
        self.assertEqual(claude_ids, ["claude-x"])
        self.assertEqual(codex_ids, ["codex-y"])
        self.assertNotIn("codex-y", claude_ids)
        self.assertNotIn("claude-x", codex_ids)

        # 同一份 store 换一个新实例读回来也一样分得开(不是进程内缓存凑巧对了)。
        reread_claude = self._manager(lambda: (_ for _ in ()).throw(RuntimeError("no refetch")), engine=ENGINE_CLAUDE)
        reread_codex = self._manager(lambda: (_ for _ in ()).throw(RuntimeError("no refetch")), engine=ENGINE_CODEX)
        self.assertEqual([m["id"] for m in reread_claude.get()["catalog"]["models"]], ["claude-x"])
        self.assertEqual([m["id"] for m in reread_codex.get()["catalog"]["models"]], ["codex-y"])

    def test_wrong_engine_fetch_is_rejected_not_served(self) -> None:
        # claude 实例的 fetch_catalog 接错了源,返回了 codex 的数据。
        claude_mgr = self._manager(
            lambda: (
                {"source": "gateway", "auth_mode": "gateway", "engine": "codex", "models": [{"id": "codex-y"}]},
                "node_a",
            ),
            engine=ENGINE_CLAUDE,
        )
        claude_mgr.refresh()
        result = claude_mgr.get()
        ids = [m["id"] for m in (result["catalog"].get("models") or [])]
        self.assertNotIn("codex-y", ids)
        self.assertFalse(result["catalog_meta"]["ready"])
        self.assertIn("engine=codex", result["catalog_meta"]["last_error"] or "")

    def test_missing_engine_tag_defaults_to_this_instance_engine(self) -> None:
        # 向后兼容:engine 维度上线前写入的数据没有 "engine" 键,按本实例的引擎解释,
        # 不当成"取不到就退回 claude"的运行时兜底 —— codex 实例照样能正常收进自己的桶。
        codex_mgr = self._manager(
            lambda: ({"source": "gateway", "auth_mode": "gateway", "models": [{"id": "legacy-model"}]}, "node_a"),
            engine=ENGINE_CODEX,
        )
        codex_mgr.refresh()
        result = codex_mgr.get()
        self.assertTrue(result["catalog_meta"]["ready"])
        self.assertEqual(result["catalog_meta"]["engine"], "codex")
        self.assertEqual(result["catalog"]["models"][0]["id"], "legacy-model")

    def test_default_engine_is_claude(self) -> None:
        # engine kwarg 不传时行为与加入这个维度之前完全一致。
        manager = ModelCatalogSnapshotManager(
            self.store,
            lambda: ({"source": "gateway", "auth_mode": "gateway", "models": [{"id": "model-a"}]}, "node_a"),
            ttl_seconds=300,
            now=lambda: self.now,
        )
        self.assertEqual(manager.engine, ENGINE_CLAUDE)
        manager.refresh()
        self.assertEqual(manager.get()["catalog_meta"]["engine"], "claude")


class CatalogPruneCallbackTests(unittest.TestCase):
    """刷新成功时把「同一桶里少掉的 id」交给回调（B：下架模型自动移出分组）。"""

    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.now = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)
        self.removed: list[tuple[str, set[str]]] = []

    def _manager(self, fetch, *, engine: str = ENGINE_CLAUDE) -> ModelCatalogSnapshotManager:
        return ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            engine=engine,
            on_models_removed=lambda eng, ids: self.removed.append((eng, set(ids))),
        )

    def test_first_refresh_does_not_prune(self) -> None:
        """第一次刷新没有「上一次目录」，差集为空，不该剪任何东西。"""
        mgr = self._manager(
            lambda: ({"source": "gateway", "auth_mode": "gateway", "models": [{"id": "a"}, {"id": "b"}]}, "n")
        )
        mgr.refresh()
        self.assertEqual(self.removed, [])

    def test_removed_models_are_reported_once(self) -> None:
        state = {"ids": ["a", "b", "c"]}

        def fetch():
            return {"source": "gateway", "auth_mode": "gateway", "models": [{"id": i} for i in state["ids"]]}, "n"

        mgr = self._manager(fetch)
        mgr.refresh()
        # 上游下架 b：下次刷新报出 {b}
        state["ids"] = ["a", "c"]
        mgr.refresh()
        self.assertEqual(self.removed, [(ENGINE_CLAUDE, {"b"})])
        # 没再变化就不重复报
        self.removed.clear()
        mgr.refresh()
        self.assertEqual(self.removed, [])

    def test_mode_switch_does_not_prune_other_modes_models(self) -> None:
        """切认证模式时，另一个模式的模型绝不能进差集（否则会把分组清空）。"""
        mode = {"v": "gateway"}

        def fetch():
            ids = ["gw-a", "gw-b"] if mode["v"] == "gateway" else ["sub-x"]
            return {"source": "gateway", "auth_mode": mode["v"], "engine": "claude", "models": [{"id": i} for i in ids]}, "n"

        mgr = ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=0,  # 每次 get 都刷新
            now=lambda: self.now,
            current_mode=lambda: mode["v"],
            on_models_removed=lambda eng, ids: self.removed.append((eng, set(ids))),
        )
        mgr.refresh()
        mode["v"] = "claude_subscription"
        mgr.refresh()
        # subscription 桶是独立的，第一次就是「首次刷新」，不产生差集。
        self.assertEqual(self.removed, [])

    def test_failed_refresh_does_not_prune(self) -> None:
        """刷新失败（保留上次成功目录）不该剪 —— 一次抖动不能清空分组。"""

        def ok():
            return {"source": "gateway", "auth_mode": "gateway", "models": [{"id": "a"}, {"id": "b"}]}, "n"

        mgr = self._manager(ok)
        mgr.refresh()
        self.removed.clear()

        def boom():
            raise RuntimeError("gateway down")

        failing = ModelCatalogSnapshotManager(
            self.store,
            boom,
            ttl_seconds=300,
            now=lambda: self.now,
            engine=ENGINE_CLAUDE,
            on_models_removed=lambda eng, ids: self.removed.append((eng, set(ids))),
        )
        with self.assertRaises(Exception):
            failing.refresh()
        self.assertEqual(self.removed, [])


if __name__ == "__main__":
    unittest.main()
