from __future__ import annotations

import importlib.util
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("migrate_legacy_multinode.py")
SPEC = importlib.util.spec_from_file_location("migrate_legacy_multinode", SCRIPT)
assert SPEC and SPEC.loader
migration = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = migration
SPEC.loader.exec_module(migration)


class MigrationHelperTests(unittest.TestCase):
    def sample(self):
        operators = [
            {"id": "op_a", "name": "alice", "display_name": "Alice", "created_at": "now", "active": 1, "password_hash": "scrypt$1$1$1$00$00", "isolation_mode": "off"},
            {"id": "op_b", "name": "bob", "display_name": "Bob", "created_at": "now", "active": 1, "password_hash": "scrypt$1$1$1$00$00", "isolation_mode": "os_user"},
        ]
        workspaces = [
            {"id": "ws_a", "operator_id": "op_a", "name": "proj", "path": "/old/alice/workspaces/proj", "created_at": "now"},
            {"id": "ws_b", "operator_id": "op_b", "name": "proj", "path": "/old/bob/workspaces/proj", "created_at": "now"},
        ]
        sessions = [
            {"id": "sess_a", "operator_id": "op_a", "workspace_id": "ws_a"},
            {"id": "sess_b", "operator_id": "op_b", "workspace_id": "ws_b"},
        ]
        turns = [
            {"id": "turn_a", "operator_id": "op_a", "session_id": "sess_a", "input_tokens": 10, "output_tokens": 2, "cache_read_tokens": None, "cache_creation_tokens": 1, "total_cost_usd": 0.5},
            {"id": "turn_b", "operator_id": "op_b", "session_id": "sess_b", "input_tokens": 7, "output_tokens": 3, "cache_read_tokens": 4, "cache_creation_tokens": 0, "total_cost_usd": 0.25},
        ]
        approvals = [{"id": "appr_a", "turn_id": "turn_a", "session_id": "sess_a"}]
        return {"operators": operators, "workspaces": workspaces, "sessions": sessions, "turns": turns, "approvals": approvals, "platform_settings": []}

    def test_routes_rows_and_preserves_foreign_key_groups(self):
        legacy = self.sample()
        routed = migration.route_rows(legacy, {"alice": "node_a", "bob": "node_b"})
        self.assertEqual([row["id"] for row in routed["node_a"]["operators"]], ["op_a"])
        self.assertEqual([row["id"] for row in routed["node_a"]["approvals"]], ["appr_a"])
        self.assertEqual([row["session_id"] for row in routed["node_b"]["turns"]], ["sess_b"])
        self.assertEqual(migration.orphan_checks(legacy), [])

    def test_orphan_check_reports_broken_fk(self):
        legacy = self.sample()
        legacy["turns"][0]["session_id"] = "missing"
        issues = migration.orphan_checks(legacy)
        self.assertEqual(issues[0]["table"], "turns")
        self.assertEqual(issues[0]["sample"], ["missing"])

    def test_operator_name_and_workspace_path_use_user_id(self):
        operator = self.sample()["operators"][0]
        workspace = self.sample()["workspaces"][0]
        target = Path("/data/node-a")
        projected = migration.transformed_operator(operator, target)
        rewritten = migration.transformed_workspace(workspace, operator, target)
        self.assertEqual(projected["name"], "op_a")
        self.assertEqual(projected["isolation_mode"], "os_user_sandbox")
        self.assertEqual(projected["personal_root"], str((target / "operators" / "op_a").resolve()))
        self.assertEqual(rewritten["path"], str((target / "operators" / "op_a" / "workspaces" / "proj").resolve()))

    def test_all_legacy_isolation_modes_become_sandbox(self):
        operators = self.sample()["operators"]
        projected = [migration.transformed_operator(row, Path("/data/node")) for row in operators]
        self.assertEqual({row["isolation_mode"] for row in projected}, {"os_user_sandbox"})

    def test_usage_and_counts_are_per_user_without_join_multiplication(self):
        legacy = self.sample()
        self.assertEqual(migration.user_counts(legacy)["alice"]["turns"], 1)
        usage = migration.usage_summary(legacy)
        self.assertEqual(usage["alice"]["input_tokens"], 10)
        self.assertEqual(usage["alice"]["cache_read_tokens"], 0)
        self.assertEqual(usage["bob"]["total_cost_usd"], 0.25)

    def test_sqlite_is_difference_only(self):
        legacy = self.sample()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "awb.sqlite3"
            conn = sqlite3.connect(path)
            for table in migration.BUSINESS_TABLES:
                conn.execute(f"CREATE TABLE {table}(id TEXT PRIMARY KEY)")
            conn.execute("INSERT INTO operators(id) VALUES('sqlite-only')")
            conn.commit()
            conn.close()
            report = migration.sqlite_difference(path, legacy)
        self.assertEqual(report["tables"]["operators"]["only_sqlite_count"], 1)
        self.assertEqual(report["tables"]["operators"]["only_mysql_count"], 2)

    def test_manifest_and_file_swap_are_content_stable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, destination = root / "source", root / "destination"
            source.mkdir()
            (source / "a.txt").write_text("new", encoding="utf-8")
            destination.mkdir()
            (destination / "old.txt").write_text("old", encoding="utf-8")
            swap = migration.FileSwap(source, destination)
            swap.prepare()
            swap.install()
            self.assertEqual((destination / "a.txt").read_text(encoding="utf-8"), "new")
            self.assertEqual(migration.manifest(source)["manifest_sha256"], migration.manifest(destination)["manifest_sha256"])
            swap.rollback()
            self.assertEqual((destination / "old.txt").read_text(encoding="utf-8"), "old")

    def test_pair_parser_rejects_duplicates(self):
        with self.assertRaises(migration.MigrationError):
            migration.parse_pairs(["alice=node_a", "alice=node_b"], "--map")


if __name__ == "__main__":
    unittest.main()
