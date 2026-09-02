"""Workspace content search: what it finds, what it skips, where it stops."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from awb_server import fs as fsmod


class FsGrepTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def write(self, rel: str, data: bytes | str) -> Path:
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data.encode("utf-8") if isinstance(data, str) else data)
        return p

    def grep(self, pattern: str, **kw):
        return fsmod.fs_grep(self.root, pattern=pattern, **kw)

    def test_finds_line_with_byte_spans(self) -> None:
        self.write("src/app.py", "import os\nprint('needle here')\n")
        res = self.grep("needle")
        self.assertEqual(len(res["matches"]), 1)
        m = res["matches"][0]
        self.assertEqual(m["relPath"], "src/app.py")
        self.assertEqual(m["lineNumber"], 2)
        self.assertEqual(m["lineText"], "print('needle here')")
        self.assertEqual(m["submatches"], [{"start": 7, "end": 13}])
        self.assertFalse(res["truncated"])

    def test_span_offsets_are_utf8_bytes_not_characters(self) -> None:
        # 中文 prefix is 3 bytes per char — a char-index span would say 3, not 9.
        self.write("doc.md", "中文中needle\n")
        (m,) = self.grep("needle")["matches"]
        self.assertEqual(m["submatches"], [{"start": 9, "end": 15}])

    def test_case_insensitive_by_default_and_sensitive_on_request(self) -> None:
        self.write("a.txt", "Needle\n")
        self.assertEqual(len(self.grep("needle")["matches"]), 1)
        self.assertEqual(self.grep("needle", case_sensitive=True)["matches"], [])

    def test_query_is_literal_not_regex(self) -> None:
        self.write("a.txt", "a.b\naxb\n")
        (m,) = self.grep("a.b")["matches"]
        self.assertEqual(m["lineNumber"], 1)

    def test_multiple_hits_in_one_line(self) -> None:
        self.write("a.txt", "xx hit hit xx\n")
        (m,) = self.grep("hit")["matches"]
        self.assertEqual(m["submatches"], [{"start": 3, "end": 6}, {"start": 7, "end": 10}])

    def test_skips_binary_ignored_dirs_dotfiles_and_big_files(self) -> None:
        self.write("bin.dat", b"needle\x00\x01")
        self.write("node_modules/lib.js", "needle")
        self.write(".secret/notes.txt", "needle")
        self.write(".env", "needle")
        self.write("huge.log", "needle" + "x" * fsmod.FS_GREP_MAX_FILE_BYTES)
        self.assertEqual(self.grep("needle")["matches"], [])

    def test_searches_dot_claude(self) -> None:
        self.write(".claude/settings.json", "needle")
        self.assertEqual(len(self.grep("needle")["matches"]), 1)

    def test_stops_at_max_matches_and_reports_truncated(self) -> None:
        self.write("a.txt", "needle\n" * 50)
        res = self.grep("needle", max_matches=5)
        self.assertEqual(len(res["matches"]), 5)
        self.assertTrue(res["truncated"])

    def test_long_line_is_cut_and_spans_past_the_cut_dropped(self) -> None:
        tail_hit = "x" * fsmod.FS_GREP_MAX_LINE_BYTES + "needle"
        self.write("min.js", f"needle{tail_hit}\n")
        (m,) = self.grep("needle")["matches"]
        self.assertEqual(len(m["lineText"]), fsmod.FS_GREP_MAX_LINE_BYTES)
        self.assertEqual(m["submatches"], [{"start": 0, "end": 6}])

    def test_span_straddling_the_cut_is_clamped_to_the_sent_text(self) -> None:
        head = "x" * (fsmod.FS_GREP_MAX_LINE_BYTES - 3)
        self.write("min.js", f"{head}needle\n")
        (m,) = self.grep("needle")["matches"]
        self.assertEqual(m["submatches"][0]["end"], len(m["lineText"]))

    def test_scoped_search_returns_workspace_root_relative_paths(self) -> None:
        # Same shape as fs_tree: the desktop strips one worktree prefix off both.
        self.write("wt/src/app.py", "needle")
        (m,) = fsmod.fs_grep(self.root, rel="wt", pattern="needle")["matches"]
        self.assertEqual(m["relPath"], "wt/src/app.py")

    def test_empty_pattern_rejected(self) -> None:
        with self.assertRaises(fsmod.FsError):
            self.grep("")

    def test_missing_dir_rejected(self) -> None:
        with self.assertRaises(fsmod.FsError):
            fsmod.fs_grep(self.root, rel="nope", pattern="x")


if __name__ == "__main__":
    unittest.main()
