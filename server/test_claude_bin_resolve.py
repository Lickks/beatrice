#!/usr/bin/env python3
"""Unit tests for Windows-safe Claude CLI resolution (no server boot)."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest import mock

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.events import EventBus  # noqa: E402
from awb_server.runtime_claude import TurnRuntime  # noqa: E402
from awb_server.test_mysql_util import store_for_test  # noqa: E402


def _runtime() -> TurnRuntime:
    tmp = Path(tempfile.mkdtemp(prefix="awb-bin-"))
    store = store_for_test(tmp / "ops")
    return TurnRuntime(store, EventBus(), engine_mode="claude")


def test_resolve_prefers_which_absolute() -> None:
    rt = _runtime()
    fake = r"C:\Tools\claude.CMD" if os.name == "nt" else "/usr/local/bin/claude"
    with mock.patch.dict(os.environ, {"AWB_CLAUDE_BIN": "claude"}, clear=False):
        with mock.patch("awb_server.runtime_claude.shutil.which", return_value=fake):
            assert rt._resolve_claude_bin() == fake
            cmd = rt._build_claude_cmd(
                {"resume_id": None},
                {"input_text": "hi", "model": "", "permission_mode": ""},
            )
            assert cmd[0] == fake


def test_resolve_uses_explicit_path_when_file_exists() -> None:
    rt = _runtime()
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / ("claude.cmd" if os.name == "nt" else "claude")
        path.write_text("@echo off\n" if os.name == "nt" else "#!/bin/sh\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"AWB_CLAUDE_BIN": str(path)}, clear=False):
            assert rt._resolve_claude_bin() == str(path)


def test_build_cmd_falls_back_to_configured_name() -> None:
    rt = _runtime()
    with mock.patch.dict(os.environ, {"AWB_CLAUDE_BIN": "my-claude"}, clear=False):
        with mock.patch("awb_server.runtime_claude.shutil.which", return_value=None):
            cmd = rt._build_claude_cmd(
                {"resume_id": None},
                {"input_text": "hi", "model": "", "permission_mode": ""},
            )
            assert cmd[0] == "my-claude"


def test_live_which_popens_on_this_host() -> None:
    """Regression: bare 'claude' may FileNotFound on Windows; absolute which must work."""
    found = shutil.which("claude")
    if not found:
        print("SKIP live which (claude not on PATH)")
        return
    rt = _runtime()
    with mock.patch.dict(os.environ, {"AWB_CLAUDE_BIN": "claude"}, clear=False):
        resolved = rt._resolve_claude_bin()
    assert resolved, "expected resolve when which finds claude"
    # Absolute path must be spawnable without shell=True
    proc = subprocess.Popen(
        [resolved, "--version"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    out, err = proc.communicate(timeout=30)
    assert proc.returncode == 0, f"rc={proc.returncode} out={out!r} err={err!r}"
    assert out.strip() or err.strip()


def main() -> int:
    test_resolve_prefers_which_absolute()
    test_resolve_uses_explicit_path_when_file_exists()
    test_build_cmd_falls_back_to_configured_name()
    test_live_which_popens_on_this_host()
    print("CLAUDE_BIN_RESOLVE_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
