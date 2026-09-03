from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from awb_server.workspace import fs as fsmod


class ClaudeTranscriptTests(unittest.TestCase):
    """`list_claude_transcripts` / `read_claude_transcript` 的可读范围与增量语义。

    会话记录在工作区之外(operator HOME 的 claude-home),所以边界完全靠
    「HOME 归属 + projects/**.jsonl 形状」两条 —— 这组用例就是那条边界,
    外加 jsonl 增量读取必须整行对齐。
    """

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.projects = self.home / ".xdt-server" / "v1" / "claude-home" / "projects"
        self.projects.mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write(self, rel: str, text: str) -> Path:
        target = self.projects / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode("utf-8"))
        return target

    # --- list ---

    def test_lists_session_and_subagent_transcripts(self) -> None:
        self._write("-work-proj/aaa.jsonl", '{"a":1}\n')
        self._write("-work-proj/aaa/subagents/bbb.jsonl", '{"b":1}\n')
        self._write("-work-proj/notes.md", "ignored")
        res = fsmod.list_claude_transcripts(home_dir=self.home)
        names = sorted(Path(item["path"]).name for item in res["files"])
        self.assertEqual(names, ["aaa.jsonl", "bbb.jsonl"])
        self.assertFalse(res["truncated"])

    def test_missing_projects_dir_is_empty_not_error(self) -> None:
        empty_home = Path(self.tmp.name) / "fresh-operator"
        empty_home.mkdir()
        res = fsmod.list_claude_transcripts(home_dir=empty_home)
        self.assertEqual(res["files"], [])

    def test_since_ms_filters_old_files(self) -> None:
        old = self._write("-work-proj/old.jsonl", '{"a":1}\n')
        new = self._write("-work-proj/new.jsonl", '{"a":2}\n')
        os.utime(old, (1_000_000, 1_000_000))
        os.utime(new, (2_000_000, 2_000_000))
        res = fsmod.list_claude_transcripts(home_dir=self.home, since_ms=1_500_000_000)
        self.assertEqual([Path(f["path"]).name for f in res["files"]], ["new.jsonl"])

    def test_max_files_marks_truncated(self) -> None:
        for i in range(5):
            self._write(f"-work-proj/s{i}.jsonl", '{"a":1}\n')
        res = fsmod.list_claude_transcripts(home_dir=self.home, max_files=3)
        self.assertEqual(len(res["files"]), 3)
        self.assertTrue(res["truncated"])

    def test_symlinked_transcript_is_skipped(self) -> None:
        if os.name == "nt":
            self.skipTest("creating unprivileged symlinks requires Windows developer mode")
        outside = Path(self.tmp.name) / "outside.jsonl"
        outside.write_text('{"secret":1}\n', encoding="utf-8")
        link = self.projects / "-work-proj" / "link.jsonl"
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(outside)
        res = fsmod.list_claude_transcripts(home_dir=self.home)
        self.assertEqual(res["files"], [])

    # --- read ---

    def test_reads_whole_file(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n{"a":2}\n')
        res = fsmod.read_claude_transcript(str(target), home_dir=self.home)
        assert res is not None
        self.assertEqual(res["content"], '{"a":1}\n{"a":2}\n')
        self.assertTrue(res["eof"])
        self.assertEqual(res["nextOffset"], res["size"])
        self.assertFalse(res["reset"])

    def test_incremental_read_resumes_at_offset(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n')
        first = fsmod.read_claude_transcript(str(target), home_dir=self.home)
        assert first is not None
        target.write_bytes(b'{"a":1}\n{"a":2}\n')
        second = fsmod.read_claude_transcript(
            str(target), home_dir=self.home, offset=first["nextOffset"]
        )
        assert second is not None
        self.assertEqual(second["content"], '{"a":2}\n')

    def test_partial_line_is_left_for_next_round(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n{"a":2}\n{"a":3}\n')
        res = fsmod.read_claude_transcript(str(target), home_dir=self.home, max_bytes=12)
        assert res is not None
        # max_bytes 被抬到 64KiB 下限,所以这里应当一次读完并对齐到行尾。
        self.assertTrue(res["content"].endswith("\n"))
        self.assertTrue(res["eof"])

    def test_offset_beyond_size_resets(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n')
        res = fsmod.read_claude_transcript(str(target), home_dir=self.home, offset=9999)
        assert res is not None
        self.assertTrue(res["reset"])
        self.assertEqual(res["offset"], 0)
        self.assertEqual(res["content"], '{"a":1}\n')

    def test_missing_file_returns_none(self) -> None:
        res = fsmod.read_claude_transcript(
            str(self.projects / "-work-proj" / "gone.jsonl"), home_dir=self.home
        )
        self.assertIsNone(res)

    def test_rejects_path_outside_projects_root(self) -> None:
        outside = self.home / ".xdt-server" / "v1" / "claude-home" / "settings.jsonl"
        outside.write_text('{"token":"x"}\n', encoding="utf-8")
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_claude_transcript(str(outside), home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_rejects_non_jsonl_file(self) -> None:
        target = self._write("-work-proj/notes.md", "hi")
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_claude_transcript(str(target), home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_forbidden")

    def test_rejects_symlink_escaping_root(self) -> None:
        if os.name == "nt":
            self.skipTest("creating unprivileged symlinks requires Windows developer mode")
        outside = Path(self.tmp.name) / "outside.jsonl"
        outside.write_text('{"secret":1}\n', encoding="utf-8")
        link = self.projects / "-work-proj" / "link.jsonl"
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(outside)
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_claude_transcript(str(link), home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_rejects_relative_path(self) -> None:
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_claude_transcript("-work-proj/aaa.jsonl", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_invalid")


if __name__ == "__main__":
    unittest.main()
