"""Fork export contracts; Windows covers real git, not POSIX isolation.

Run directly with unittest to avoid the shared pytest/MySQL fixtures. The import
shim only supplies absent POSIX constants while loading the existing node
modules; no production POSIX copy/write boundary is simulated as a real OS test.
"""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

# Existing awb_common.ownership defines POSIX-only flags at import time.
with patch.object(os, "O_DIRECTORY", getattr(os, "O_DIRECTORY", 0), create=True), \
        patch.object(os, "O_NOFOLLOW", getattr(os, "O_NOFOLLOW", 0), create=True):
    from awb_node.git import savepoints
    from awb_node.team import fork_workspace as fork


def git(root: Path, *args: str) -> bytes:
    return subprocess.run(["git", *args], cwd=root, capture_output=True, check=True).stdout


def _test_operator(personal_root: Path) -> SimpleNamespace:
    if os.name == "posix":
        import pwd

        account = pwd.getpwuid(os.geteuid())
        return SimpleNamespace(personal_root=str(personal_root), name=account.pw_name,
                               unix_user=account.pw_name, unix_uid=account.pw_uid,
                               unix_gid=os.getegid(), home_dir=account.pw_dir)
    return SimpleNamespace(personal_root=str(personal_root), name="windows-test",
                           unix_user=None, unix_uid=None, unix_gid=None, home_dir=None)


class SnapshotExportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.personal = Path(self.temp.name) / "operator"
        self.source = self.personal / "workspaces" / "team-chat-source"
        self.source.mkdir(parents=True)
        self.op = _test_operator(self.personal)
        git(self.source, "init", "-q")
        git(self.source, "config", "user.email", "test@example.invalid")
        git(self.source, "config", "user.name", "Test")
        (self.source / "hello.txt").write_bytes(b"selected\n")
        git(self.source, "add", "hello.txt")
        git(self.source, "commit", "-qm", "seed")
        chown_compat = (patch.object(os, "chown", lambda *a, **k: None, create=True)
                        if os.name == "nt" else nullcontext())
        with chown_compat:
            self.snapshot = savepoints.capture(self.source, self.op, session_id="team-chat-source",
                                               kind="turn-start", anchor="run-selected")
        self.payload = {"chat_id": "source", "workspace": {"type": "scratch", "workspace": "team-chat-source"}}
        self.command = {"type": "fork", "target_chat_id": "target-123456789012", "anchor": {
            "run_id": "run-selected", "file_snapshot": {"session_id": "team-chat-source",
            "run_id": "run-selected", "commit": self.snapshot["commit"]}}}

    def test_registered_snapshot_reads_selected_blobs_without_touching_source(self):
        (self.source / "hello.txt").write_bytes(b"current\n")
        (self.source / "later.txt").write_bytes(b"later\n")
        git(self.source, "add", "later.txt")
        head = git(self.source, "rev-parse", "HEAD")
        index = (self.source / ".git" / "index").read_bytes()
        refs = git(self.source, "show-ref")
        entries = fork._registered_snapshot(self.source, self.op, self.payload, self.command)
        self.assertEqual([row[0] for row in entries], [("hello.txt",)])
        content = savepoints._run_ok(self.source, ["cat-file", "blob", entries[0][1]], op=self.op)
        self.assertEqual(content, b"selected\n")
        self.assertEqual((self.source / "hello.txt").read_bytes(), b"current\n")
        self.assertEqual((self.source / ".git" / "index").read_bytes(), index)
        self.assertEqual(git(self.source, "rev-parse", "HEAD"), head)
        self.assertEqual(git(self.source, "show-ref"), refs)

    def test_rejects_wrong_chat_run_or_unregistered_commit(self):
        for changes in ({"session_id": "team-chat-other"}, {"run_id": "other-run"},
                        {"commit": git(self.source, "rev-parse", "HEAD").decode().strip()}):
            snapshot = {**self.command["anchor"]["file_snapshot"], **changes}
            command = {**self.command, "anchor": {**self.command["anchor"], "file_snapshot": snapshot}}
            with self.subTest(changes=changes), self.assertRaises(fork.ForkWorkspaceError) as raised:
                fork._registered_snapshot(self.source, self.op, self.payload, command)
            self.assertEqual(raised.exception.code, "invalid_anchor")

    def test_export_only_writes_selected_blob_using_operator_git(self):
        entries = fork._registered_snapshot(self.source, self.op, self.payload, self.command)
        with patch.object(fork, "os", SimpleNamespace(dup=lambda fd: 51, close=lambda fd: None)), \
                patch.object(fork, "_write_file") as write, \
                patch.object(savepoints, "_run_ok", wraps=savepoints._run_ok) as run:
            fork._export_snapshot(self.source, self.op, 50, entries, 101, 102)
        self.assertEqual(write.call_args.args, (51, "hello.txt", (b"selected\n",), 0o644, 101, 102))
        self.assertEqual(run.call_args.kwargs["op"], self.op)
        self.assertEqual(run.call_args.args[1][0:2], ["cat-file", "blob"])


    def test_snapshot_budget_rejects_before_loading_blob(self):
        entries = [(("huge.bin",), "a" * 40, 0o644)]
        with patch.object(savepoints, "_run_ok", return_value=str(fork._MAX_FILE_BYTES + 1).encode()) as run:
            with self.assertRaises(fork.ForkWorkspaceError) as raised:
                fork._export_snapshot(self.source, self.op, 50, entries, 101, 102)
        self.assertEqual(raised.exception.code, "fork_workspace_too_large")
        self.assertEqual(run.call_count, 1)
        self.assertEqual(run.call_args.args[1][0:2], ["cat-file", "-s"])


class TreeSafetyTests(unittest.TestCase):
    def test_size_budgets_reject_growth_and_total_overflow(self):
        budget = fork._Budget()
        budget.consume(3, 3)
        with patch.object(fork, "_MAX_FILE_BYTES", 4), patch.object(fork, "_MAX_TOTAL_BYTES", 5):
            with self.assertRaises(fork.ForkWorkspaceError):
                budget.consume(1, 5)
            with self.assertRaises(fork.ForkWorkspaceError):
                budget.check_file(3)
            budget.check_file(2)

    def test_rejects_traversal_symlinks_gitlinks_and_ambiguous_names(self):
        oid = "a" * 40
        for entry in (f"100644 blob {oid}\t../escape", f"100644 blob {oid}\t/absolute",
                      f"100644 blob {oid}\ta\\b", f"100644 blob {oid}\tC:/escape",
                      f"120000 blob {oid}\tlink", f"160000 commit {oid}\tsubmodule",
                      f"100644 blob {oid}\tA\0" + f"100644 blob {oid}\ta"):
            with self.subTest(entry=entry), self.assertRaises(fork.ForkWorkspaceError):
                fork._snapshot_entries(entry.encode() + b"\0")

    def test_filters_credentials_and_operator_state(self):
        oid = "a" * 40
        names = ["ok.txt", ".git/config", ".ssh/id_rsa", "state/session", ".env",
                 "src/.env.production", ".codex/auth.json", "secret.pem", ".npmrc"]
        raw = b"".join(f"100644 blob {oid}\t{name}\0".encode() for name in names)
        self.assertEqual(fork._snapshot_entries(raw), [(("ok.txt",), oid, 0o644)])

    def test_shared_projects_keep_original_prepared_without_preparer_or_identity(self):
        for kind in ("git", "dir", "ssh"):
            prepared = {"cwd": "project-cwd", "workspace": object()}
            with patch.object(fork, "_identity", side_effect=AssertionError("identity not needed")):
                result = fork.prepare_fork_workspace(op=None, payload={"workspace": {"type": kind}},
                    command={}, source_prepared=prepared, prepare_workspace=lambda *a: self.fail("unexpected prepare"))
            self.assertIs(result, prepared)

    def test_windows_requires_real_posix_identity_for_filesystem_boundary(self):
        if os.name != "nt":
            self.skipTest("Windows capability refusal")
        with self.assertRaisesRegex(fork.ForkWorkspaceError, "POSIX"):
            fork._identity(SimpleNamespace(unix_uid=1001, unix_gid=1001))


@unittest.skipUnless(os.name == "posix", "real fd/UID/GID boundary requires POSIX; Windows is not proof")
class PosixForkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.personal = Path(self.temp.name)
        self.root = self.personal / "workspaces"
        self.source = self.root / "team-chat-source"
        self.source.mkdir(parents=True)
        self.op = _test_operator(self.personal)
        self.payload = {"chat_id": "source", "run_id": "run-source", "workspace": {
            "type": "scratch", "workspace": self.source.name}}
        self.command = {"type": "fork", "target_chat_id": "tchat_123456789012", "anchor": {"run_id": "run-source"}}
        self.prepared = {"cwd": str(self.source), "workspace": object()}
        self.calls = []

    def prepare(self, op, payload):
        self.calls.append(payload)
        path = self.root / payload["workspace"]["workspace"]
        path.mkdir(exist_ok=True)
        return {"cwd": str(path), "workspace": SimpleNamespace(path=str(path))}

    def perform(self):
        return fork.prepare_fork_workspace(op=self.op, payload=self.payload, command=self.command,
            source_prepared=self.prepared, prepare_workspace=self.prepare)

    def test_current_copy_is_independent_and_targets_followup_workspace(self):
        (self.source / "src").mkdir()
        (self.source / "src" / "main.py").write_bytes(b"original")
        (self.source / ".env").write_bytes(b"secret")
        result = self.perform()
        target = self.root / "team-chat-123456789012"
        self.assertEqual(result["cwd"], str(target))
        self.assertEqual(result["file_state"], "current")
        self.assertEqual(self.calls[0]["chat_id"], self.command["target_chat_id"])
        self.assertEqual(self.calls[0]["workspace"]["workspace"], target.name)
        self.assertEqual(self.payload["chat_id"], "source")
        self.assertFalse((target / ".env").exists())
        (target / "src" / "main.py").write_bytes(b"fork")
        self.assertEqual((self.source / "src" / "main.py").read_bytes(), b"original")
        self.assertEqual((target / "src" / "main.py").stat().st_uid, os.getuid())

    def test_existing_user_data_is_never_deleted(self):
        target = self.root / "team-chat-123456789012"
        target.mkdir()
        (target / "precious.txt").write_bytes(b"keep")
        with self.assertRaisesRegex(fork.ForkWorkspaceError, "not empty"):
            self.perform()
        self.assertEqual((target / "precious.txt").read_bytes(), b"keep")
        self.assertEqual(self.calls, [])

    def test_links_and_special_files_are_refused(self):
        (self.source / "link").symlink_to(self.personal / "outside")
        with self.assertRaises(fork.ForkWorkspaceError):
            self.perform()

    def test_hardlinks_are_refused(self):
        outside = self.personal / "outside"
        outside.write_bytes(b"private")
        os.link(outside, self.source / "hardlink")
        with self.assertRaises(fork.ForkWorkspaceError):
            self.perform()
        self.assertEqual(outside.read_bytes(), b"private")

    def test_snapshot_export_contains_selected_history_and_no_source_git(self):
        git(self.source, "init", "-q")
        (self.source / "x.txt").write_bytes(b"selected")
        snapshot = savepoints.capture(self.source, self.op, session_id="team-chat-source",
                                       kind="turn-start", anchor="run-source")
        self.command["anchor"]["file_snapshot"] = {"session_id": "team-chat-source",
            "run_id": "run-source", "commit": snapshot["commit"]}
        (self.source / "x.txt").write_bytes(b"current")
        result = self.perform()
        target = Path(result["cwd"])
        self.assertEqual(result["file_state"], "snapshot")
        self.assertEqual((target / "x.txt").read_bytes(), b"selected")
        self.assertFalse((target / ".git").exists())
        self.assertEqual((self.source / "x.txt").read_bytes(), b"current")

    def test_foreign_owner_and_wrong_target_are_refused(self):
        with self.assertRaises(fork.ForkWorkspaceError):
            fork._owned(SimpleNamespace(st_uid=os.getuid() + 1, st_gid=os.getgid()), os.getuid(), os.getgid())
        self.command["target_chat_id"] = "../../escape"
        with self.assertRaises(fork.ForkWorkspaceError):
            self.perform()


if __name__ == "__main__":
    unittest.main()
