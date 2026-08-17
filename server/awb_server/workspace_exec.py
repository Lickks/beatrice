"""One-shot workspace shell for desktop /cmd (not the interactive /term PTY).

Reuses /term isolation: same operator spawn, workspace cwd, no Claude/gateway
credentials. Returns a desktop CmdExecutionResult-shaped dict.
"""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from . import fs as fsmod
from .config import Settings
from .isolation import IsolationError, operator_identity, spawn_as_operator
from .store import Operator
from .term import (
    build_term_env,
    discover_term_hide_paths,
    pick_shell,
)

CMD_TIMEOUT_SEC = 30.0
CMD_KILL_GRACE_SEC = 5.0
MAX_OUTPUT_BYTES = 64 * 1024
MAX_CMD_CHARS = 8 * 1024


def decode_output_buffer(buf: bytes) -> str:
    if sys.platform != "win32":
        return buf.decode("utf-8", errors="replace")
    try:
        return buf.decode("utf-8")
    except UnicodeDecodeError:
        return buf.decode("gb18030", errors="replace")


def clip_output(buf: bytes) -> tuple[str, bool]:
    truncated = len(buf) > MAX_OUTPUT_BYTES
    text = decode_output_buffer(buf[:MAX_OUTPUT_BYTES] if truncated else buf)
    if truncated:
        text = f"{text}\n... (truncated, {MAX_OUTPUT_BYTES}B cap)"
    return text, truncated


def resolve_exec_cwd(workspace_root: Path, rel: str, personal_root: Path) -> Path:
    """Resolve an optional workspace-relative cwd. Empty / '.' = workspace root."""
    raw = (rel or "").replace("\\", "/").strip()
    if raw in ("", "."):
        target = workspace_root.resolve()
        fsmod.assert_not_operator_state(target, personal_root)
        if not target.is_dir():
            raise fsmod.FsError("workspace path missing", "workspace_missing")
        return target
    target = fsmod.resolve_under(workspace_root, raw, personal_root=personal_root)
    if not target.is_dir():
        raise fsmod.FsError(f"cwd is not a directory: {raw}", "fs_path_invalid")
    return target


def _shell_argv(cmd_line: str) -> list[str]:
    if sys.platform == "win32":
        return ["cmd.exe", "/d", "/s", "/c", f"chcp 65001 >nul && {cmd_line}"]
    return [pick_shell(), "-c", cmd_line]


def _result(
    *,
    cmd_line: str,
    cwd: str,
    exit_code: int,
    stdout: str = "",
    stderr: str = "",
    elapsed_ms: int = 0,
    timed_out: bool = False,
    spawn_error: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "cmdLine": cmd_line,
        "cwd": cwd,
        "exitCode": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "elapsedMs": elapsed_ms,
        "timedOut": timed_out,
    }
    if spawn_error:
        out["spawnError"] = spawn_error
    return out


def run_workspace_command(
    settings: Settings,
    operator: Operator,
    workspace_root: Path,
    cmd_line: str,
    *,
    rel_cwd: str = "",
) -> dict[str, Any]:
    """Run one shell command in the operator workspace. Never raises for spawn/timeout."""
    started = time.monotonic()
    line = (cmd_line or "").strip()
    if not line:
        return _result(
            cmd_line="",
            cwd=str(workspace_root),
            exit_code=-1,
            stderr="usage: /cmd <shell command>",
            spawn_error="empty command",
        )
    if len(line) > MAX_CMD_CHARS:
        return _result(
            cmd_line=line[:MAX_CMD_CHARS],
            cwd=str(workspace_root),
            exit_code=-1,
            spawn_error=f"command exceeds {MAX_CMD_CHARS} characters",
        )

    personal = Path(operator.personal_root).resolve()
    try:
        cwd = resolve_exec_cwd(workspace_root, rel_cwd, personal)
    except fsmod.FsError as e:
        return _result(
            cmd_line=line,
            cwd=str(workspace_root),
            exit_code=-1,
            spawn_error=e.message,
        )

    ident = operator_identity(operator, settings)
    home = (
        ident.home_dir
        if ident is not None
        else (
            Path(operator.home_dir)
            if operator.home_dir
            else Path(operator.personal_root) / "home"
        )
    )
    unix_user = ident.unix_user if ident is not None else (operator.unix_user or "awb")
    env = build_term_env(settings, unix_user=unix_user, home_dir=home)
    argv = _shell_argv(line)
    cwd_s = str(cwd)

    try:
        proc = spawn_as_operator(
            settings,
            operator,
            argv,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            include_agent_tools=False,
            hide_paths=discover_term_hide_paths(operator),
        )
    except IsolationError as e:
        return _result(
            cmd_line=line,
            cwd=cwd_s,
            exit_code=-1,
            elapsed_ms=int((time.monotonic() - started) * 1000),
            spawn_error=e.message,
        )
    except OSError as e:
        return _result(
            cmd_line=line,
            cwd=cwd_s,
            exit_code=-1,
            elapsed_ms=int((time.monotonic() - started) * 1000),
            spawn_error=str(e),
        )

    timed_out = False
    try:
        out_b, err_b = proc.communicate(timeout=CMD_TIMEOUT_SEC)
    except Exception:
        timed_out = True
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            out_b, err_b = proc.communicate(timeout=CMD_KILL_GRACE_SEC)
        except Exception:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                out_b, err_b = proc.communicate(timeout=2)
            except Exception:
                out_b, err_b = b"", b""

    stdout, _ = clip_output(out_b or b"")
    stderr, _ = clip_output(err_b or b"")
    code = proc.returncode
    if code is None:
        code = -1
    return _result(
        cmd_line=line,
        cwd=cwd_s,
        exit_code=int(code),
        stdout=stdout,
        stderr=stderr,
        elapsed_ms=int((time.monotonic() - started) * 1000),
        timed_out=timed_out,
    )
