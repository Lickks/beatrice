"""Unit tests for AWB interactive term (no live PTY required for most cases)."""

from __future__ import annotations

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock

from awb_server.store import Operator, Workspace
from awb_server.term import (
    TermError,
    _is_control_json,
    pick_shell,
    resolve_workspace_root,
)


def _op(root: Path) -> Operator:
    return Operator(
        id="op_test",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        isolation_mode="off",
    )


class TermHelpersTest(unittest.TestCase):
    def test_control_json_resize(self) -> None:
        obj = _is_control_json('{"type":"resize","cols":120,"rows":40}')
        assert obj is not None
        self.assertEqual(obj["type"], "resize")
        self.assertEqual(obj["cols"], 120)

    def test_control_json_rejects_raw_prompt(self) -> None:
        self.assertIsNone(_is_control_json("echo hello"))
        self.assertIsNone(_is_control_json("{not json"))
        self.assertIsNone(_is_control_json('{"cols":1}'))  # no type

    def test_pick_shell_allowlisted(self) -> None:
        shell = pick_shell()
        self.assertTrue(shell.endswith("bash") or shell.endswith("sh"))

    def test_resolve_workspace_ok(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td)
            ws_path = root / "workspaces" / "default"
            ws_path.mkdir(parents=True)
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="default",
                path=str(ws_path),
                created_at="t",
            )
            resolved = resolve_workspace_root(store, op, "default")
            self.assertEqual(resolved, ws_path.resolve())

    def test_resolve_workspace_escape(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td) / "op"
            root.mkdir()
            outside = Path(td) / "outside"
            outside.mkdir()
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="evil",
                path=str(outside),
                created_at="t",
            )
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "evil")
            self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_resolve_workspace_missing_key(self) -> None:
        with TemporaryDirectory() as td:
            op = _op(Path(td))
            store = MagicMock()
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "")
            self.assertEqual(ctx.exception.code, "bad_params")

    def test_resolve_workspace_not_found(self) -> None:
        with TemporaryDirectory() as td:
            op = _op(Path(td))
            store = MagicMock()
            store.get_workspace.return_value = None
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "nope")
            self.assertEqual(ctx.exception.code, "not_found")


if __name__ == "__main__":
    unittest.main()
