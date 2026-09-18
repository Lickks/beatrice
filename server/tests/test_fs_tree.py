"""Unit tests for fs_tree one-shot workspace walk (desktop @ scan)."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

import pytest
from awb_node.workspace import fs as fsmod


class FsTreeTests(unittest.TestCase):
    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 fd 二进制（本机没有，起不来）')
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

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 fd 二进制（本机没有，起不来）')
    def test_surfaces_both_engines_dot_dirs(self) -> None:
        """`@` 扫描必须同时放行两个引擎的点目录与它们共享的 .agents。

        桌面侧走的是 fs_tree 这条路(fsBridge 的白名单只兜 fs_list BFS 那条
        fallback),所以这里漏了就是 Codex 会话在 `@` 里看不到自己的技能目录 ——
        实测过:只放 .claude 时客户端拿到的清单里 .codex / .agents 直接消失。
        """
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for engine_dir in (".claude", ".codex", ".agents"):
                (root / engine_dir / "skills" / "demo").mkdir(parents=True)
                (root / engine_dir / "skills" / "demo" / "SKILL.md").write_text(
                    "x", encoding="utf-8"
                )
            # 其它点目录仍要藏住 —— 放行是白名单,不是"点目录全放开"
            (root / ".awb-upload-tmp").mkdir()
            (root / ".awb-upload-tmp" / "junk").write_text("x", encoding="utf-8")
            (root / ".env").write_text("SECRET=1", encoding="utf-8")

            paths = {item["relPath"] for item in fsmod.fs_tree(root, cap=2000)["items"]}
            for engine_dir in (".claude", ".codex", ".agents"):
                self.assertIn(engine_dir, paths)
                self.assertIn(f"{engine_dir}/skills/demo/SKILL.md", paths)
            self.assertNotIn(".awb-upload-tmp", paths)
            self.assertNotIn(".env", paths)

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 fd 二进制（本机没有，起不来）')
    def test_cap_truncates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for i in range(30):
                (root / f"f{i}.txt").write_text("x", encoding="utf-8")
            res = fsmod.fs_tree(root, cap=5)
            self.assertEqual(len(res["items"]), 5)
            self.assertTrue(res["truncated"])

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 fd 二进制（本机没有，起不来）')
    def test_empty_dir_survives(self) -> None:
        """`fd --type d` reports directories directly, so an empty one still
        shows up — unlike a files-only walk (e.g. `rg --files`), which would
        never see a directory with nothing in it."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "empty").mkdir()
            paths = {item["relPath"] for item in fsmod.fs_tree(root, cap=2000)["items"]}
            self.assertIn("empty", paths)

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 fd 二进制（本机没有，起不来）')
    def test_gitignored_file_still_shown(self) -> None:
        """The file tree shows the workspace as it actually is, not a search
        index — `.gitignore` must not hide anything from it."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".gitignore").write_text("generated/\n", encoding="utf-8")
            (root / "generated").mkdir()
            (root / "generated" / "out.js").write_text("x", encoding="utf-8")
            paths = {item["relPath"] for item in fsmod.fs_tree(root, cap=2000)["items"]}
            self.assertIn("generated", paths)
            self.assertIn("generated/out.js", paths)

    def test_missing_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(fsmod.FsError) as ctx:
                fsmod.fs_tree(root, rel="nope")
            self.assertEqual(ctx.exception.code, "fs_not_found")


if __name__ == "__main__":
    unittest.main()
