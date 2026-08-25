"""Operator-identity git execution for the desktop review panel.

The desktop review panel (右侧栏「审查」) runs a fixed set of git commands on the
session workdir. Local / SSH sessions run them on the controller side; AWB
sessions live on the Server, so the desktop sends the argv here instead.

Two hard rules:

- **Always as the operator.** ``git_status`` / ``review_evidence`` are read-only
  and run in-process, but this module also writes (``add`` / ``commit`` /
  ``push``). A root-written ``.git/index`` or ``ORIG_HEAD`` would break every
  later git call from cc-mgr and /term, so every command goes through
  ``spawn_as_operator`` with the same isolation as /term, except
  ``new_session=False`` so short-lived git does not become a session-leader
  zombie under a Python PID 1.
- **Fixed command allowlist.** argv is a positional array (never a shell line);
  the subcommand must be on the read or write allowlist and side-effect options
  (``--upload-pack``, ``--exec``, ``--output``, external diff/textconv) are
  rejected.

stdout is returned base64 so binary blobs (``cat-file``, image diffs) survive
JSON. It is intentionally **not** secret-filtered: it carries the operator's own
diff/patch bytes and the desktop feeds them straight back into ``git apply``.
"""

from __future__ import annotations

import base64
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from . import fs as fsmod
from .config import Settings
from .isolation import IsolationError, operator_identity, spawn_as_operator
from .store import Operator
from .term import build_term_env, discover_term_hide_paths

#: Read-only subcommands used by the review panel's readers.
READ_COMMANDS = frozenset(
    {
        "cat-file",
        "check-attr",
        "check-ref-format",
        "config",
        "diff",
        "diff-tree",
        "for-each-ref",
        "log",
        "ls-files",
        "merge-base",
        "remote",
        "rev-list",
        "rev-parse",
        "status",
        "symbolic-ref",
    }
)

#: Write subcommands used by stage / discard / commit / push.
WRITE_COMMANDS = frozenset(
    {
        "add",
        "apply",
        "clean",
        "commit",
        "push",
        "reset",
        "restore",
        "rm",
    }
)

ALLOWED_COMMANDS = READ_COMMANDS | WRITE_COMMANDS

#: Options that would run an external program or write outside the repo.
_FORBIDDEN_EXACT = frozenset(
    {
        "--ext-diff",
        "--textconv",
        "--filters",
        "--output",
        "--config-env",
        "--exec",
        "--upload-pack",
        "--receive-pack",
    }
)
_FORBIDDEN_PREFIXES = (
    "--output=",
    "--config-env=",
    "--exec=",
    "--upload-pack=",
    "--receive-pack=",
    "--extcmd=",
)

MAX_ARGS = 256
MAX_ARG_CHARS = 8192
MAX_ARGV_CHARS = 128 * 1024
MAX_STDIN_BYTES = 8 * 1024 * 1024
MAX_STDOUT_BYTES_HARD = 64 * 1024 * 1024
DEFAULT_STDOUT_BYTES = 32 * 1024 * 1024
MAX_STDERR_BYTES = 64 * 1024
DEFAULT_TIMEOUT_SEC = 30.0
MAX_TIMEOUT_SEC = 180.0
KILL_GRACE_SEC = 5.0


class GitExecError(Exception):
    def __init__(self, message: str, code: str = "git_exec_invalid") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


# One writer at a time per repo path: two desktop panes (or two devices) racing
# `git add` on the same workspace would otherwise collide on `.git/index.lock`.
_write_locks: dict[str, threading.Lock] = {}
_write_locks_guard = threading.Lock()


def _write_lock(key: str) -> threading.Lock:
    with _write_locks_guard:
        lock = _write_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _write_locks[key] = lock
        return lock


def validate_argv(argv: Any) -> list[str]:
    """Allowlist check on the positional git argv. Raises GitExecError."""
    if not isinstance(argv, list) or not argv:
        raise GitExecError("argv must be a non-empty array", "git_exec_bad_argv")
    if len(argv) > MAX_ARGS:
        raise GitExecError(f"argv exceeds {MAX_ARGS} entries", "git_exec_bad_argv")
    out: list[str] = []
    total = 0
    for item in argv:
        if not isinstance(item, str):
            raise GitExecError("argv entries must be strings", "git_exec_bad_argv")
        if "\x00" in item:
            raise GitExecError("argv entries must not contain NUL", "git_exec_bad_argv")
        if len(item) > MAX_ARG_CHARS:
            raise GitExecError("argv entry too long", "git_exec_bad_argv")
        total += len(item)
        if total > MAX_ARGV_CHARS:
            raise GitExecError("argv too long", "git_exec_bad_argv")
        out.append(item)

    command = out[0]
    if command not in ALLOWED_COMMANDS:
        raise GitExecError(
            f"git subcommand not allowed for review: {command}",
            "git_exec_command_denied",
        )
    if command == "config" and (len(out) < 2 or out[1] not in ("--get", "--get-all")):
        raise GitExecError(
            "only `git config --get/--get-all` is allowed",
            "git_exec_command_denied",
        )
    if command == "symbolic-ref" and any(a in ("-d", "--delete") for a in out[1:]):
        raise GitExecError("git symbolic-ref --delete is not allowed", "git_exec_command_denied")
    for arg in out[1:]:
        if arg in _FORBIDDEN_EXACT or arg.startswith(_FORBIDDEN_PREFIXES):
            raise GitExecError(
                f"git option with external side effects is not allowed: {arg}",
                "git_exec_option_denied",
            )
    return out


def is_write_command(argv: list[str]) -> bool:
    return argv[0] in WRITE_COMMANDS


def _hardened(argv: list[str]) -> list[str]:
    """Force external diff / textconv off even when the caller forgot."""
    if argv[0] in ("diff", "diff-tree", "log"):
        return [argv[0], "--no-ext-diff", "--no-textconv", *argv[1:]]
    return list(argv)


def build_git_env(settings: Settings, operator: Operator) -> dict[str, str]:
    ident = operator_identity(operator, settings)
    env = build_term_env(settings, unix_user=ident.unix_user, home_dir=ident.home_dir)
    env.update(
        {
            # Never block on a credential / passphrase prompt — the desktop has
            # no place to type one, so a prompt would just hang the request.
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_ASKPASS": "",
            "SSH_ASKPASS": "",
            "GIT_PAGER": "cat",
            "GIT_EXTERNAL_DIFF": "",
            "GIT_OPTIONAL_LOCKS": "0",
            "LC_ALL": "C",
            # Workspaces are operator-owned but git's ownership check still
            # trips on bind-mounted trees; the sandbox already confines us.
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "safe.directory",
            "GIT_CONFIG_VALUE_0": "*",
            # Push uses the operator's own ~/.ssh (远程控制页写入的那份).
            "GIT_SSH_COMMAND": "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new",
        }
    )
    return env


def resolve_exec_cwd(workspace_root: Path, rel: str, personal_root: Path) -> Path:
    """Resolve a workspace-relative cwd. Empty / '.' = workspace root."""
    raw = (rel or "").replace("\\", "/").strip()
    if raw in ("", "."):
        target = workspace_root.resolve()
        fsmod.assert_not_operator_state(target, personal_root)
        if not target.is_dir():
            raise GitExecError("workspace path missing", "workspace_missing")
        return target
    target = fsmod.resolve_under(workspace_root, raw, personal_root=personal_root)
    if not target.is_dir():
        raise GitExecError(f"cwd is not a directory: {raw}", "fs_path_invalid")
    return target


def _clamp_int(value: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def _clamp_float(value: Any, default: float, lo: float, hi: float) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def run_git_exec(
    settings: Settings,
    operator: Operator,
    workspace_root: Path,
    *,
    argv: Any,
    rel_cwd: str = "",
    stdin: str | None = None,
    timeout_sec: Any = None,
    max_stdout_bytes: Any = None,
) -> dict[str, Any]:
    """Run one allowlisted git command as the operator. Raises GitExecError."""
    safe_argv = validate_argv(argv)
    personal = Path(operator.personal_root).resolve()
    cwd = resolve_exec_cwd(workspace_root, rel_cwd, personal)

    stdin_bytes = b""
    if stdin is not None:
        if not isinstance(stdin, str):
            raise GitExecError("stdin must be a string", "git_exec_bad_stdin")
        stdin_bytes = stdin.encode("utf-8")
        if len(stdin_bytes) > MAX_STDIN_BYTES:
            raise GitExecError("stdin exceeds the review limit", "git_exec_bad_stdin")

    timeout = _clamp_float(timeout_sec, DEFAULT_TIMEOUT_SEC, 1.0, MAX_TIMEOUT_SEC)
    stdout_cap = _clamp_int(
        max_stdout_bytes, DEFAULT_STDOUT_BYTES, 64 * 1024, MAX_STDOUT_BYTES_HARD
    )

    env = build_git_env(settings, operator)
    cmd = ["git", *_hardened(safe_argv)]
    started = time.monotonic()

    def _spawn_and_wait() -> dict[str, Any]:
        try:
            proc = spawn_as_operator(
                settings,
                operator,
                cmd,
                cwd=cwd,
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                include_agent_tools=False,
                hide_paths=discover_term_hide_paths(operator),
                new_session=False,
            )
        except IsolationError as e:
            raise GitExecError(e.message, e.code) from e
        except OSError as e:
            raise GitExecError(str(e), "git_exec_spawn_failed") from e

        timed_out = False
        try:
            out_b, err_b = proc.communicate(input=stdin_bytes, timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                proc.terminate()
            except OSError:
                pass
            try:
                out_b, err_b = proc.communicate(timeout=KILL_GRACE_SEC)
            except Exception:  # noqa: BLE001 —— 已超时，尽力回收
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    out_b, err_b = proc.communicate(timeout=2)
                except Exception:  # noqa: BLE001
                    out_b, err_b = b"", b""

        out_b = out_b or b""
        err_b = err_b or b""
        truncated = len(out_b) > stdout_cap
        if truncated:
            out_b = out_b[:stdout_cap]
        code = proc.returncode
        return {
            "exitCode": int(code) if code is not None else -1,
            "stdoutBase64": base64.b64encode(out_b).decode("ascii"),
            "stderr": err_b[:MAX_STDERR_BYTES].decode("utf-8", errors="replace"),
            "truncated": truncated,
            "timedOut": timed_out,
            "elapsedMs": int((time.monotonic() - started) * 1000),
            "workspaceRoot": str(workspace_root.resolve()),
            "cwd": str(cwd),
        }

    if is_write_command(safe_argv):
        with _write_lock(str(workspace_root.resolve())):
            return _spawn_and_wait()
    return _spawn_and_wait()
