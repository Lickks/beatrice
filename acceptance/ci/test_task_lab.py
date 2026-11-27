import contextlib
from io import StringIO
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import task_lab


class TaskLabTest(unittest.TestCase):
    def test_empty_web_stdin_fails_before_provisioning(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, "home", return_value=Path(directory)), \
                patch.object(task_lab.sys, "stdin", StringIO(" ")), patch.object(task_lab.signal, "signal"), \
                patch.object(task_lab, "command") as run:
            self.assertEqual(task_lab.main(["task-7", "a" * 40, "--web", "-"]), 1)
        run.assert_not_called()

    def test_slots_are_task_scoped_and_desktop_waits(self):
        with tempfile.TemporaryDirectory() as directory:
            locks = Path(directory)
            with contextlib.ExitStack() as active:
                for index in range(task_lab.SLOT_COUNT):
                    active.enter_context(task_lab.reserve(locks, str(index), False))
                with self.assertRaisesRegex(task_lab.Busy, "同一任务"):
                    with task_lab.reserve(locks, "0", False):
                        self.fail("同一任务应排队")
                with self.assertRaisesRegex(task_lab.Busy, "名额"):
                    with task_lab.reserve(locks, "extra", False):
                        self.fail("满员应排队")
                with self.assertRaisesRegex(task_lab.Busy, "桌面"):
                    with task_lab.reserve(locks, "desktop", True):
                        self.fail("桌面编译应等其他独立 lab 退出")
            with task_lab.reserve(locks, "desktop", True):
                with self.assertRaises(task_lab.Busy):
                    with task_lab.reserve(locks, "new-web", False):
                        self.fail("桌面编译期间网页应排队")

    def test_cleanup_removes_only_resources_with_run_label(self):
        calls = []

        def docker(*args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, "owned\n", "")

        with patch.object(task_lab, "command", side_effect=docker):
            task_lab.cleanup("beatrice-task-0123456789abcdef")
        label = "label=beatrice.task-lab.run=beatrice-task-0123456789abcdef"
        self.assertTrue(all(label in args for args in calls[::2]))
        self.assertEqual(calls[1::2], [
            ("docker", "rm", "-fv", "owned"),
            ("docker", "network", "rm", "owned"),
            ("docker", "volume", "rm", "owned"),
        ])

    def test_recovery_skips_live_or_unrecognized_runs(self):
        live = "beatrice-task-0123456789abcdef"
        dead = "beatrice-task-123456789abcdef0"
        with tempfile.TemporaryDirectory() as directory:
            locks = Path(directory)
            (locks / f"{dead}.lock").touch()
            with (locks / f"{live}.lock").open("w") as owner:
                task_lab.fcntl.flock(owner, task_lab.fcntl.LOCK_EX)
                listed = subprocess.CompletedProcess([], 0, f"{live}\n{dead}\nbeatrice-lab\n", "")
                with patch.object(task_lab, "command", return_value=listed), patch.object(task_lab, "cleanup") as clean:
                    task_lab.recover_abandoned_labs(locks)
                clean.assert_called_once_with(dead)


if __name__ == "__main__":
    unittest.main()
