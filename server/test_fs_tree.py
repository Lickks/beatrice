"""Unit tests for fs_tree one-shot workspace walk (desktop @ scan)."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from awb_server import fs as fsmod


class FsTreeTests(unittest.TestCase):
    def test_walks_nested_and_ignores_noise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("hi", encoding="utf-8")
            (root / "src").mkdir()
            (root / "src" / "main.py").write_text("x", encoding="utf-8")
            (root / "node_modules").mkdir()
            (root / "node_modules" / "pkg").mkdir()
            (root / "node_modules" / "pkg" / "index.js").write_text("1", encoding="utf-8")
            (root / ".git").mkdir()
            (root / ".git" / "config").write_text("x", encoding="utf-8")
            (root / ".claude").mkdir()
            (root / ".claude" / "agents").mkdir()
            (root / ".claude" / "agents" / "helper.md").write_text("a", encoding="utf-8")

            res = fsmod.fs_tree(root, cap=2000)
            paths = {item["relPath"] for item in res["items"]}
            self.assertIn("README.md", paths)
            self.assertIn("src", paths)
            self.assertIn("src/main.py", paths)
            self.assertIn(".claude", paths)
            self.assertIn(".claude/agents", paths)
            self.assertIn(".claude/agents/helper.md", paths)
            self.assertNotIn("node_modules", paths)
            self.assertNotIn("node_modules/pkg/index.js", paths)
            self.assertNotIn(".git", paths)
            self.assertFalse(res["truncated"])
            readme = next(item for item in res["items"] if item["relPath"] == "README.md")
            self.assertEqual(readme["size"], 2)
            self.assertGreater(readme["mtime"], 0)
            src = next(item for item in res["items"] if item["relPath"] == "src")
            self.assertEqual(src["type"], "dir")
            self.assertEqual(src["size"], 0)
            self.assertGreater(src["mtime"], 0)

    def test_cap_truncates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for i in range(30):
                (root / f"f{i}.txt").write_text("x", encoding="utf-8")
            res = fsmod.fs_tree(root, cap=5)
            self.assertEqual(len(res["items"]), 5)
            self.assertTrue(res["truncated"])

    def test_missing_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(fsmod.FsError) as ctx:
                fsmod.fs_tree(root, rel="nope")
            self.assertEqual(ctx.exception.code, "fs_not_found")


if __name__ == "__main__":
    unittest.main()
