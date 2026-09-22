from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from fastapi import HTTPException

from awb_node.workspace import fs as fsmod
from awb_common.config import Settings
from awb_node.rpc import RpcRouter
from awb_common.store.types import AuthContext
from test_mysql_util import store_for_test
from awb_node.workspace.workspace_exec import (
    clip_output,
    resolve_exec_cwd,
    run_workspace_command,
)


class WorkspaceExecPureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.personal = Path(self.tmp.name)
        self.root = self.personal / "workspaces" / "demo"
        self.root.mkdir(parents=True)
        (self.root / "sub").mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_resolve_empty_cwd_is_workspace_root(self) -> None:
        self.assertEqual(resolve_exec_cwd(self.root, "", self.personal), self.root.resolve())
        self.assertEqual(resolve_exec_cwd(self.root, ".", self.personal), self.root.resolve())

    def test_resolve_relative_subdir(self) -> None:
        self.assertEqual(
            resolve_exec_cwd(self.root, "sub", self.personal),
            (self.root / "sub").resolve(),
        )

    def test_reject_escape_and_state(self) -> None:
        with self.assertRaises(fsmod.FsError):
            resolve_exec_cwd(self.root, "../secret", self.personal)
        state = self.personal / "state"
        state.mkdir()
        with self.assertRaises(fsmod.FsError):
            resolve_exec_cwd(self.root, str(state), self.personal)

    def test_clip_output_truncates(self) -> None:
        text, truncated = clip_output(b"x" * (64 * 1024 + 10))
        self.assertTrue(truncated)
        self.assertIn("truncated", text)

    def test_empty_command_usage(self) -> None:
        op = type(
            "Op",
            (),
            {
                "isolation_mode": "os_user_sandbox",
                "personal_root": str(self.personal),
                "home_dir": str(self.personal / "home"),
                "unix_user": "awb_test",
                "unix_uid": 30001,
                "unix_gid": 30001,
            },
        )()
        result = run_workspace_command(Settings(), op, self.root, "  ")
        self.assertEqual(result["exitCode"], -1)
        self.assertEqual(result["spawnError"], "empty command")

    def test_run_workspace_command_disables_new_session(self) -> None:
        op = type(
            "Op",
            (),
            {
                "isolation_mode": "os_user_sandbox",
                "personal_root": str(self.personal),
                "home_dir": str(self.personal / "home"),
                "unix_user": "awb_test",
                "unix_uid": 30001,
                "unix_gid": 30001,
            },
        )()
        seen: dict[str, object] = {}

        class _Proc:
            returncode = 0

            def communicate(self, timeout=None):
                return b"ok\n", b""

        from unittest import mock

        def _fake_spawn(*_a, **kwargs):
            seen.update(kwargs)
            return _Proc()

        with (
            mock.patch(
                "awb_node.workspace.workspace_exec.operator_identity",
                return_value=type(
                    "Identity",
                    (),
                    {
                        "unix_user": "awb_test",
                        "unix_uid": 30001,
                        "unix_gid": 30001,
                        "home_dir": self.personal / "home",
                    },
                )(),
            ),
            mock.patch(
                "awb_node.workspace.workspace_exec.resolve_operator_path",
                return_value="/operator/bin:/usr/bin:/bin",
            ),
            mock.patch("awb_node.workspace.workspace_exec.spawn_as_operator", side_effect=_fake_spawn),
        ):
            result = run_workspace_command(Settings(), op, self.root, "echo ok")
        self.assertEqual(result["exitCode"], 0)
        self.assertIs(seen.get("new_session"), False)
        self.assertEqual(seen["env"]["PATH"], "/operator/bin:/usr/bin:/bin")


class WorkspaceExecRpcTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.store = store_for_test(base / "operators")
        self.operator = self.store.create_operator("alice")
        self.workspace = self.store.create_workspace(self.operator, "project")
        self.ctx = AuthContext(kind="operator", operator=self.operator)
        self.router = RpcRouter(self.store)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_rpc_requires_operator(self) -> None:
        with self.assertRaises(HTTPException) as raised:
            self.router.dispatch(AuthContext(kind="admin"), "workspace_exec", {"workspace": "project"})
        self.assertEqual(raised.exception.status_code, 403)

    def test_rpc_empty_command(self) -> None:
        result = self.router.dispatch(
            self.ctx,
            "workspace_exec",
            {"workspace": "project", "cmd": ""},
        )
        self.assertEqual(result["exitCode"], -1)
        self.assertEqual(result["spawnError"], "empty command")

    def test_rpc_echo(self) -> None:
        class _Proc:
            returncode = 0

            def communicate(self, timeout=None):
                return b"hello-awb\n", b""

        from unittest import mock

        with (
            mock.patch(
                "awb_node.workspace.workspace_exec.operator_identity",
                return_value=type(
                    "Identity",
                    (),
                    {
                        "unix_user": "awb_alice",
                        "unix_uid": 30001,
                        "unix_gid": 30001,
                        "home_dir": Path(self.operator.personal_root) / "home",
                    },
                )(),
            ),
            mock.patch("awb_node.workspace.workspace_exec.spawn_as_operator", return_value=_Proc()),
        ):
            result = self.router.dispatch(
                self.ctx,
                "workspace_exec",
                {"workspace": "project", "cmd": "echo hello-awb"},
            )
        self.assertEqual(result["exitCode"], 0)
        self.assertFalse(result["timedOut"])
        self.assertIn("hello-awb", result["stdout"])
