"""tmux session launcher for AWB Server (Linux / Docker).

Aligns with agentim host shape:
  tmux new-session -d -s <name> -c <cwd> -- <cmd...>
  turn: capture-pane / send-keys / pipe-pane log
  teardown: kill-session

Windows host: not supported (use AWB_ENGINE=demo or claude process mode).
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence


class TmuxError(RuntimeError):
    def __init__(self, message: str, code: str = "tmux_error") -> None:
        super().__init__(message)
        self.code = code


_SAFE_NAME = re.compile(r"^awb-[A-Za-z0-9_-]{1,48}$")


def tmux_available() -> bool:
    return shutil.which("tmux") is not None


def session_name_for(awb_session_id: str) -> str:
    """Map AWB session id → tmux session name (sanitized, stable)."""
    raw = awb_session_id.strip()
    body = re.sub(r"[^A-Za-z0-9_-]+", "-", raw)[:40].strip("-")
    name = f"awb-{body or 'session'}"
    if not _SAFE_NAME.match(name):
        name = f"awb-{abs(hash(raw)) % (10**10)}"
    return name


def _run(args: Sequence[str], *, check: bool = True, timeout: float = 30.0) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            list(args),
            check=check,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except FileNotFoundError as e:
        raise TmuxError("tmux not found on PATH", "tmux_missing") from e
    except subprocess.TimeoutExpired as e:
        raise TmuxError(f"tmux timeout: {' '.join(args)}", "tmux_timeout") from e


@dataclass
class TmuxSessionInfo:
    name: str
    cwd: str
    exists: bool
    log_path: str | None = None


class TmuxLauncher:
    """Manage per-AWB-session tmux sessions that host Claude (or a fake agent)."""

    def __init__(self, *, log_dir: Path | None = None) -> None:
        self.log_dir = Path(log_dir or os.environ.get("AWB_TMUX_LOG_DIR") or "/tmp/awb-tmux-logs")
        self.log_dir.mkdir(parents=True, exist_ok=True)

    def has_session(self, name: str) -> bool:
        r = _run(["tmux", "has-session", "-t", f"={name}"], check=False)
        if r.returncode == 0:
            return True
        r2 = _run(["tmux", "has-session", "-t", name], check=False)
        return r2.returncode == 0

    def list_awb_sessions(self) -> list[str]:
        r = _run(["tmux", "list-sessions", "-F", "#{session_name}"], check=False)
        if r.returncode != 0:
            return []
        return [ln.strip() for ln in r.stdout.splitlines() if ln.strip().startswith("awb-")]

    def ensure_session(
        self,
        *,
        awb_session_id: str,
        cwd: Path,
        command: Sequence[str] | None = None,
    ) -> TmuxSessionInfo:
        """Create detached tmux session if missing. Default cmd = long-lived shell."""
        if not tmux_available():
            raise TmuxError("tmux not found on PATH", "tmux_missing")
        name = session_name_for(awb_session_id)
        cwd = Path(cwd).resolve()
        cwd.mkdir(parents=True, exist_ok=True)
        log_path = self.log_dir / f"{name}.log"

        if self.has_session(name):
            return TmuxSessionInfo(name=name, cwd=str(cwd), exists=True, log_path=str(log_path))

        if command:
            cmd = list(command)
        else:
            cmd = [os.environ.get("SHELL", "/bin/bash"), "-l"]

        args = [
            "tmux",
            "new-session",
            "-d",
            "-s",
            name,
            "-c",
            str(cwd),
            "--",
            *cmd,
        ]
        r = _run(args, check=False)
        if r.returncode != 0:
            raise TmuxError(
                f"tmux new-session failed: {r.stderr.strip() or r.stdout.strip()}",
                "tmux_new_failed",
            )

        _run(
            ["tmux", "pipe-pane", "-t", f"={name}", "-o", f"cat >> {log_path}"],
            check=False,
        )
        _run(["tmux", "set-option", "-t", f"={name}", "history-limit", "50000"], check=False)
        return TmuxSessionInfo(name=name, cwd=str(cwd), exists=True, log_path=str(log_path))

    def kill_session(self, awb_session_id: str) -> bool:
        name = session_name_for(awb_session_id)
        if not self.has_session(name):
            return False
        _run(["tmux", "kill-session", "-t", f"={name}"], check=False)
        return not self.has_session(name)

    def _target(self, name: str) -> str:
        if self.has_session(name):
            return f"{name}:0.0"
        raise TmuxError(f"tmux session not found: {name}", "tmux_not_found")

    def send_keys(self, awb_session_id: str, text: str, *, enter: bool = True) -> None:
        name = session_name_for(awb_session_id)
        target = self._target(name)
        args = ["tmux", "send-keys", "-t", target, "-l", text]
        r = _run(args, check=False)
        if r.returncode != 0:
            raise TmuxError(f"send-keys failed: {r.stderr.strip()}", "tmux_send_failed")
        if enter:
            _run(["tmux", "send-keys", "-t", target, "Enter"], check=False)

    def capture_pane(self, awb_session_id: str, *, lines: int = 200) -> str:
        name = session_name_for(awb_session_id)
        target = self._target(name)
        start = f"-{max(1, lines)}"
        r = _run(
            ["tmux", "capture-pane", "-t", target, "-p", "-J", "-S", start],
            check=False,
        )
        if r.returncode != 0:
            r = _run(
                ["tmux", "capture-pane", "-t", name, "-p", "-J", "-S", start],
                check=False,
            )
        if r.returncode != 0:
            raise TmuxError(f"capture-pane failed: {r.stderr.strip()}", "tmux_capture_failed")
        return r.stdout

    def run_turn_command(
        self,
        *,
        awb_session_id: str,
        cwd: Path,
        command: Sequence[str],
        stop_flag: Callable[[], bool] | None = None,
        timeout_sec: float = 120.0,
        settle_sec: float = 0.15,
        on_line: Callable[[str], None] | None = None,
        line_buffered: bool = True,
    ) -> str:
        """
        Run one-shot command inside the long-lived tmux session.

        Streams stdout by tailing a per-turn output file while waiting for an
        exit-code marker. `on_line` receives complete lines (no trailing \\n)
        as soon as they appear — used for stream-json token fan-out.
        """
        self.ensure_session(awb_session_id=awb_session_id, cwd=cwd)
        stamp = int(time.time() * 1000)
        marker = Path(cwd) / f".awb-turn-done-{stamp}"
        out_file = Path(cwd) / f".awb-turn-out-{stamp}.txt"
        for p in (marker, out_file):
            if p.exists():
                try:
                    p.unlink()
                except OSError:
                    pass

        def q(a: str) -> str:
            return "'" + a.replace("'", "'\"'\"'") + "'"

        cmd_line = " ".join(q(str(a)) for a in command)
        if line_buffered and shutil.which("stdbuf"):
            runner = f"stdbuf -oL -eL {cmd_line}"
        else:
            runner = cmd_line
        shell_line = f"( {runner} ) > {q(str(out_file))} 2>&1; echo $? > {q(str(marker))}"
        self.send_keys(awb_session_id, shell_line, enter=True)

        deadline = time.time() + timeout_sec
        pos = 0
        partial = ""
        collected: list[str] = []

        def emit_line(line: str) -> None:
            # Preserve exact line text for return value; callback gets stripped nl.
            collected.append(line if line.endswith("\n") else line + "\n")
            if on_line is not None:
                on_line(line.rstrip("\r\n"))

        def drain(*, final: bool = False) -> None:
            nonlocal pos, partial
            if not out_file.is_file():
                return
            try:
                with out_file.open("r", encoding="utf-8", errors="replace") as f:
                    f.seek(pos)
                    chunk = f.read()
                    pos = f.tell()
            except OSError:
                return
            if not chunk and not final:
                return
            data = partial + chunk
            if not data:
                return
            if "\n" in data:
                parts = data.split("\n")
                partial = parts[-1]
                for body in parts[:-1]:
                    emit_line(body)
            else:
                partial = data
            if final and partial:
                emit_line(partial)
                partial = ""

        while time.time() < deadline:
            if stop_flag and stop_flag():
                raise TmuxError("turn interrupted", "tmux_interrupted")
            drain(final=False)
            if marker.exists():
                time.sleep(settle_sec)
                break
            time.sleep(0.05)
        else:
            drain(final=True)
            raise TmuxError("turn command timeout inside tmux", "tmux_turn_timeout")

        drain(final=True)

        try:
            code = int(marker.read_text(encoding="utf-8").strip() or "0")
        except ValueError:
            code = 0
        try:
            marker.unlink()
        except OSError:
            pass

        text = "".join(collected)
        if not text and out_file.is_file():
            try:
                text = out_file.read_text(encoding="utf-8", errors="replace")
            except OSError:
                text = ""

        if os.environ.get("AWB_TMUX_KEEP_OUT") != "1":
            try:
                out_file.unlink()
            except OSError:
                pass

        if code != 0 and not text.strip():
            raise TmuxError(f"tmux turn command exit {code}", "tmux_turn_failed")
        return text

    def info(self, awb_session_id: str) -> TmuxSessionInfo:
        name = session_name_for(awb_session_id)
        log_path = self.log_dir / f"{name}.log"
        return TmuxSessionInfo(
            name=name,
            cwd="",
            exists=self.has_session(name),
            log_path=str(log_path) if log_path.exists() else None,
        )
