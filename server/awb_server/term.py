"""Interactive PTY shell for AWB operators (WS /term).

Mirrors the isolation contract used by cc-mgr / Claude turns:

  - Bearer operator token (same as /cc-mgr)
  - cwd must resolve to a workspace under personal_root
  - child spawned via spawn_as_operator + build_child_env
  - awb_* stays nologin; we only spawn an allowlisted shell binary

Protocol (minimal):
  - Client → Server: raw stdin bytes/text, or JSON ``{"type":"resize","cols":N,"rows":M}``
  - Server → Client: raw PTY output bytes, then optional JSON
    ``{"type":"ready","pid":…}`` / ``{"type":"exit","code":…,"signal":…}``
"""

from __future__ import annotations

import asyncio
import errno
import json
import logging
import os
import signal
import struct
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

# fcntl / termios / select are POSIX-only. Import lazily inside PTY paths so
# Windows unit tests can still import helper functions (control JSON, workspace
# resolve). Production AWB Server runs on Linux/Docker.


from .config import Settings
from .isolation import (
    IsolationError,
    build_child_env,
    ensure_os_tree,
    operator_identity,
    spawn_as_operator,
)
from .store import Operator, Store

if TYPE_CHECKING:
    from starlette.websockets import WebSocket

log = logging.getLogger("awb.term")

# Only these shells may be started interactively.
_SHELL_ALLOWLIST = (
    "/bin/bash",
    "/bin/sh",
    "/usr/bin/bash",
    "/usr/bin/sh",
)
_DEFAULT_SHELL = "/bin/bash"
_MAX_SESSIONS_PER_OPERATOR = 1
_READ_CHUNK = 64 * 1024


class TermError(RuntimeError):
    def __init__(self, message: str, code: str = "term_error") -> None:
        super().__init__(message)
        self.code = code


def _pty_available() -> bool:
    try:
        import pty  # noqa: F401
    except ImportError:
        return False
    return hasattr(os, "uname") or os.name == "posix"


def _set_winsize(fd: int, rows: int, cols: int) -> None:
    import fcntl
    import termios

    # struct winsize: row, col, xpixel, ypixel
    packed = struct.pack("HHHH", max(1, rows), max(1, cols), 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, packed)


def _is_control_json(text: str) -> dict[str, Any] | None:
    s = text.strip()
    if not s.startswith("{"):
        return None
    try:
        obj = json.loads(s)
    except json.JSONDecodeError:
        return None
    if isinstance(obj, dict) and isinstance(obj.get("type"), str):
        return obj
    return None


def resolve_workspace_root(store: Store, operator: Operator, workspace_key: str) -> Path:
    key = (workspace_key or "").strip()
    if not key:
        raise TermError("workspace required", "bad_params")
    w = store.get_workspace(operator, key)
    if not w:
        raise TermError("workspace not found", "not_found")
    root = Path(w.path).resolve()
    personal = Path(operator.personal_root).resolve()
    try:
        root.relative_to(personal)
    except ValueError as e:
        raise TermError("workspace outside personal root", "fs_path_escape") from e
    if not root.is_dir():
        raise TermError(f"workspace path missing: {root}", "workspace_missing")
    return root


def pick_shell() -> str:
    for candidate in _SHELL_ALLOWLIST:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return _DEFAULT_SHELL


@dataclass
class TermSession:
    operator_id: str
    workspace: str
    master_fd: int
    pid: int
    proc: Any
    cols: int
    rows: int
    closed: bool = False
    lock: threading.Lock = field(default_factory=threading.Lock)

    def resize(self, cols: int, rows: int) -> None:
        cols = max(1, min(int(cols), 500))
        rows = max(1, min(int(rows), 500))
        with self.lock:
            if self.closed:
                return
            try:
                _set_winsize(self.master_fd, rows, cols)
            except OSError as e:
                log.debug("term resize ioctl failed: %s", e)
            self.cols = cols
            self.rows = rows

    def write(self, data: bytes) -> None:
        with self.lock:
            if self.closed:
                return
            view = memoryview(data)
            while view:
                try:
                    n = os.write(self.master_fd, view)
                except OSError as e:
                    if e.errno in (errno.EAGAIN, errno.EINTR):
                        continue
                    raise
                view = view[n:]

    def close(self) -> None:
        with self.lock:
            if self.closed:
                return
            self.closed = True
            fd = self.master_fd
            pid = self.pid
            proc = self.proc
        try:
            os.close(fd)
        except OSError:
            pass
        if pid > 0:
            try:
                os.killpg(pid, signal.SIGHUP)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    os.kill(pid, signal.SIGTERM)
                except (ProcessLookupError, PermissionError, OSError):
                    pass
        if proc is not None:
            try:
                if proc.poll() is None:
                    proc.kill()
            except Exception:
                pass


class TermHost:
    """Per-operator interactive PTY sessions bridged over WebSocket."""

    def __init__(self, settings: Settings, store: Store) -> None:
        self._settings = settings
        self._store = store
        self._sessions: dict[str, TermSession] = {}
        self._lock = threading.Lock()

    def stop_all(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for s in sessions:
            s.close()

    def _register(self, session: TermSession) -> None:
        with self._lock:
            existing = [
                s
                for s in self._sessions.values()
                if s.operator_id == session.operator_id and not s.closed
            ]
            if len(existing) >= _MAX_SESSIONS_PER_OPERATOR:
                raise TermError(
                    "operator already has an active terminal session",
                    "term_busy",
                )
            self._sessions[str(session.master_fd)] = session

    def _unregister(self, session: TermSession) -> None:
        with self._lock:
            self._sessions.pop(str(session.master_fd), None)

    def open_session(
        self,
        operator: Operator,
        *,
        workspace: str,
        cols: int = 80,
        rows: int = 24,
    ) -> TermSession:
        if not _pty_available():
            raise TermError(
                "interactive PTY requires a POSIX server (Linux/Docker)",
                "term_unsupported_platform",
            )
        import pty

        root = resolve_workspace_root(self._store, operator, workspace)
        cols = max(1, min(int(cols or 80), 500))
        rows = max(1, min(int(rows or 24), 500))

        if operator.isolation_mode != "off":
            ensure_os_tree(operator, self._settings)

        shell = pick_shell()

        ident = operator_identity(operator, self._settings)
        home = (
            ident.home_dir
            if ident is not None
            else (
                Path(operator.home_dir)
                if operator.home_dir
                else Path(operator.personal_root) / "home"
            )
        )
        unix_user = (
            ident.unix_user
            if ident is not None
            else (os.environ.get("USER") or "awb")
        )
        env = build_child_env(
            self._settings,
            unix_user=unix_user,
            home_dir=home,
            extra={
                "TERM": "xterm-256color",
                "COLORTERM": "truecolor",
            },
        )

        master_fd, slave_fd = pty.openpty()
        proc = None
        try:
            _set_winsize(master_fd, rows, cols)
            try:
                _set_winsize(slave_fd, rows, cols)
            except OSError:
                pass

            cmd = [shell, "-i"]
            if operator.isolation_mode != "off":
                proc = spawn_as_operator(
                    self._settings,
                    operator,
                    cmd,
                    cwd=root,
                    env=env,
                    stdin=slave_fd,
                    stdout=slave_fd,
                    stderr=slave_fd,
                )
            else:
                import subprocess

                proc = subprocess.Popen(
                    cmd,
                    cwd=str(root),
                    env=env,
                    stdin=slave_fd,
                    stdout=slave_fd,
                    stderr=slave_fd,
                    start_new_session=True,
                )
            # Parent keeps master only; child holds the slave.
            try:
                os.close(slave_fd)
            except OSError:
                pass
            slave_fd = -1
        except IsolationError as e:
            try:
                os.close(master_fd)
            except OSError:
                pass
            if slave_fd >= 0:
                try:
                    os.close(slave_fd)
                except OSError:
                    pass
            raise TermError(str(e), getattr(e, "code", "isolation_error")) from e
        except Exception as e:
            try:
                os.close(master_fd)
            except OSError:
                pass
            if slave_fd >= 0:
                try:
                    os.close(slave_fd)
                except OSError:
                    pass
            raise TermError(f"failed to spawn shell: {e}", "term_spawn_failed") from e

        import fcntl

        flags = fcntl.fcntl(master_fd, fcntl.F_GETFL)
        fcntl.fcntl(master_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

        session = TermSession(
            operator_id=operator.id,
            workspace=workspace,
            master_fd=master_fd,
            pid=int(getattr(proc, "pid", 0) or 0),
            proc=proc,
            cols=cols,
            rows=rows,
        )
        try:
            self._register(session)
        except TermError:
            session.close()
            raise

        log.info(
            "term session opened op=%s workspace=%s pid=%s",
            operator.id,
            workspace,
            session.pid,
        )
        return session

    async def bridge_websocket(
        self,
        websocket: WebSocket,
        operator: Operator,
        *,
        workspace: str,
        cols: int = 80,
        rows: int = 24,
    ) -> None:
        session = self.open_session(
            operator, workspace=workspace, cols=cols, rows=rows
        )
        await websocket.accept()
        try:
            await websocket.send_json({"type": "ready", "pid": session.pid})
        except Exception:
            session.close()
            self._unregister(session)
            raise

        loop = asyncio.get_running_loop()
        stop = asyncio.Event()

        async def ws_to_pty() -> None:
            try:
                while not stop.is_set():
                    message = await websocket.receive()
                    kind = message.get("type")
                    if kind == "websocket.disconnect":
                        break
                    if kind != "websocket.receive":
                        continue
                    if message.get("text") is not None:
                        text = message["text"]
                        ctrl = _is_control_json(text)
                        if ctrl is not None:
                            if ctrl.get("type") == "resize":
                                try:
                                    session.resize(
                                        int(ctrl.get("cols") or session.cols),
                                        int(ctrl.get("rows") or session.rows),
                                    )
                                except (TypeError, ValueError):
                                    pass
                            continue
                        data = text.encode("utf-8", errors="replace")
                    elif message.get("bytes") is not None:
                        data = message["bytes"]
                    else:
                        continue
                    try:
                        await loop.run_in_executor(None, session.write, data)
                    except OSError:
                        break
            except Exception:
                pass
            finally:
                stop.set()

        async def pty_to_ws() -> None:
            try:
                while not stop.is_set():
                    try:
                        chunk = await loop.run_in_executor(
                            None, self._read_master, session.master_fd
                        )
                    except OSError:
                        break
                    if chunk is None:
                        break
                    if chunk == b"":
                        await asyncio.sleep(0.02)
                        continue
                    try:
                        await websocket.send_bytes(chunk)
                    except Exception:
                        break
            finally:
                stop.set()

        try:
            await asyncio.gather(ws_to_pty(), pty_to_ws())
        finally:
            exit_code: int | None = None
            if session.proc is not None:
                try:
                    exit_code = session.proc.poll()
                except Exception:
                    exit_code = None
            session.close()
            self._unregister(session)
            try:
                await websocket.send_json(
                    {"type": "exit", "code": exit_code, "signal": None}
                )
            except Exception:
                pass
            try:
                await websocket.close()
            except Exception:
                pass
            log.info(
                "term session closed op=%s workspace=%s pid=%s code=%s",
                operator.id,
                workspace,
                session.pid,
                exit_code,
            )

    @staticmethod
    def _read_master(fd: int) -> bytes | None:
        """Read available PTY data.

        Returns:
          bytes: data
          b'': would-block / empty
          None: EOF
        """
        import select

        try:
            r, _, _ = select.select([fd], [], [], 0.2)
        except (ValueError, OSError):
            return None
        if not r:
            return b""
        try:
            data = os.read(fd, _READ_CHUNK)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                return b""
            return None
        if not data:
            return None
        return data
