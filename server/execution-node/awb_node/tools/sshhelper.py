"""Per-operator SSH helper daemon: lifecycle + RPC.

The helper is the beatrice_ssh bundle run with ``--serve``. One runs per
operator, as that operator, and owns the SSH connection pool. Everything that
touches a remote host goes through it, so a file tree that opens ten
directories pays one SSH handshake instead of ten, and ``known_hosts.json``
has exactly one writer.

Lifecycle mirrors :mod:`awb_node.session.ccmgr`: the socket lives under the
operator's own ``state/`` tree (so the non-root daemon can create it), liveness
is decided by connecting to the socket rather than by a process table that a
Server restart would empty, and spawn is serialized so concurrent callers can
never start two daemons on one path.

Env is deliberately *narrower* than a cc-mgr daemon's: the helper talks to
customer machines over SSH and has no business holding model credentials, so
no ``ANTHROPIC_*`` / OAuth material is passed through.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from awb_common.config import Settings
from awb_common.isolation import Operator, ensure_os_tree, spawn_as_operator

log = logging.getLogger("awb.sshhelper")

#: Bundle shipped next to cc-mgr on the execution node.
DEFAULT_BUNDLE = Path("/opt/awb/cc-mgr/beatrice-ssh.cjs")
#: How long to wait for a freshly spawned daemon to bind its socket.
READY_TIMEOUT_SEC = 10.0
#: Per-call ceiling; SSH connect + command must finish inside this.
CALL_TIMEOUT_SEC = 60.0
#: Daemon exits after this long with no requests, so idle operators cost nothing.
IDLE_EXIT_MS = 30 * 60_000

#: Env keys the helper may inherit. Everything else — DB, admin token, model
#: credentials — is dropped.
_ENV_ALLOWLIST = (
    "PATH",
    "LANG",
    "LC_ALL",
    "TZ",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
)


class SshHelperError(Exception):
    def __init__(self, message: str, code: str = "ssh_helper_failed") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class SshHelperHost:
    """Owns the per-operator helper daemons for this Server process."""

    def __init__(self, settings: Settings, bundle: Path | None = None) -> None:
        self._settings = settings
        self._bundle = Path(bundle) if bundle is not None else DEFAULT_BUNDLE
        self._spawn_lock = threading.Lock()
        self._procs: dict[str, subprocess.Popen] = {}
        self._next_id = 0
        self._id_lock = threading.Lock()

    # ---------------------------------------------------------------- paths

    @property
    def bundle(self) -> Path:
        if not self._bundle.is_file():
            raise SshHelperError(
                f"beatrice-ssh bundle not found: {self._bundle}", "ssh_bundle_missing"
            )
        return self._bundle

    @property
    def node_bin(self) -> str:
        return self._settings.cc_mgr_node

    def socket_path(self, op: Operator) -> Path:
        """Socket under the operator's own state tree (daemon runs as them)."""
        return Path(op.home_dir).parent / "state" / "ssh" / "helper.sock"

    def log_path(self, op: Operator) -> Path:
        return Path(op.home_dir).parent / "state" / "ssh" / "helper.log"

    # ------------------------------------------------------------ lifecycle

    def _socket_alive(self, sock: Path) -> bool:
        if not sock.exists():
            return False
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(0.4)
                conn.connect(str(sock))
            return True
        except OSError:
            return False

    def _build_env(self, op: Operator) -> dict[str, str]:
        home = Path(op.home_dir)
        env = {key: os.environ[key] for key in _ENV_ALLOWLIST if os.environ.get(key)}
        env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin")
        env["HOME"] = str(home)
        env["USER"] = op.unix_user or ""
        env["LOGNAME"] = op.unix_user or ""
        env["TMPDIR"] = str(home / "tmp")
        return env

    def _prepare_state_dir(self, op: Operator, sock: Path) -> None:
        """Create the socket dir owned by the operator, and clear a stale socket."""
        sock_dir = sock.parent
        sock_dir.mkdir(parents=True, exist_ok=True)
        if op.unix_user:
            import pwd  # noqa: PLC0415

            try:
                entry = pwd.getpwnam(op.unix_user)
                os.chown(sock_dir, entry.pw_uid, entry.pw_gid)
                sock_dir.chmod(0o700)
            except (KeyError, PermissionError, OSError):
                pass
        # A hard-killed daemon leaves the socket file behind; a clean exit
        # removes it. Only unlink once we know nothing is listening.
        try:
            if sock.exists() and not self._socket_alive(sock):
                sock.unlink()
        except OSError:
            pass

    def ensure(self, op: Operator) -> Path:
        """Idempotently start this operator's helper; return the socket path."""
        sock = self.socket_path(op)
        # Serialize check+spawn: two concurrent RPCs must not both decide the
        # daemon is missing and race to bind the same path.
        with self._spawn_lock:
            if self._socket_alive(sock):
                return sock
            return self._spawn(op, sock)

    def _spawn(self, op: Operator, sock: Path) -> Path:
        bundle = self.bundle
        ensure_os_tree(op, self._settings)
        self._prepare_state_dir(op, sock)

        cmd = [
            self.node_bin,
            str(bundle),
            "--serve",
            "--socket",
            str(sock),
            "--home",
            str(op.home_dir),
            "--idle-exit-ms",
            str(IDLE_EXIT_MS),
        ]
        log_file = self.log_path(op)
        log_handle = log_file.open("a", encoding="utf-8")
        if op.unix_user:
            try:
                from awb_common.ownership import chown_path_to_operator

                chown_path_to_operator(
                    log_file, uid=op.unix_uid, gid=op.unix_gid, mode=0o600
                )
            except Exception:  # noqa: BLE001
                pass
        log.info("spawning ssh helper", extra={"operator": op.id, "socket": str(sock)})

        try:
            proc = spawn_as_operator(
                self._settings,
                op,
                cmd,
                cwd=Path(op.personal_root),
                env=self._build_env(op),
                stdin=subprocess.DEVNULL,
                stdout=log_handle,
                stderr=subprocess.STDOUT,
                # Not the agent: keep Claude CLI / cc-mgr daemon off PATH, but
                # the helper still needs its own bundle and a writable socket.
                include_agent_tools=False,
                extra_ro_binds=[
                    str(bundle.parent if bundle.name == "beatrice-ssh.cjs" else bundle),
                    str(bundle),
                    *([str(bundle.with_name("file-service.mjs"))] if bundle.with_name("file-service.mjs").is_file() else []),
                ],
                extra_binds=[str(sock.parent)],
            )
        except Exception as e:  # noqa: BLE001
            log_handle.close()
            raise SshHelperError(f"failed to spawn ssh helper: {e}", "ssh_helper_spawn_failed") from e

        self._procs[op.id] = proc
        deadline = time.time() + READY_TIMEOUT_SEC
        while time.time() < deadline:
            if proc.poll() is not None:
                tail = self._tail_log(op, 20)
                self._procs.pop(op.id, None)
                raise SshHelperError(
                    f"ssh helper exited early (exit={proc.returncode}); log tail:\n{tail}",
                    "ssh_helper_exited",
                )
            if self._socket_alive(sock):
                return sock
            time.sleep(0.05)
        raise SshHelperError("ssh helper did not become ready in time", "ssh_helper_timeout")

    def _tail_log(self, op: Operator, lines: int) -> str:
        try:
            content = self.log_path(op).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return "(no log)"
        return "\n".join(content.splitlines()[-lines:])

    def stop(self, op: Operator) -> None:
        proc = self._procs.pop(op.id, None)
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass

    # ------------------------------------------------------------------ RPC

    def _alloc_id(self) -> int:
        with self._id_lock:
            self._next_id += 1
            return self._next_id

    def call(
        self,
        op: Operator,
        method: str,
        args: dict[str, Any] | None = None,
        *,
        timeout: float = CALL_TIMEOUT_SEC,
    ) -> Any:
        """Send one NDJSON request to the operator's helper and return its data.

        A fresh unix-socket connection per call is intentional: it keeps the
        client trivially thread-safe, and the cost that actually matters (the
        SSH handshake) is pooled inside the daemon, not here.
        """
        sock_path = self.ensure(op)
        req = {"id": self._alloc_id(), "op": method, "args": args or {}}
        payload = (json.dumps(req, ensure_ascii=False) + "\n").encode("utf-8")

        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(timeout)
                conn.connect(str(sock_path))
                conn.sendall(payload)
                buf = b""
                while b"\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        raise SshHelperError(
                            "ssh helper closed the connection", "ssh_helper_closed"
                        )
                    buf += chunk
        except socket.timeout as e:
            raise SshHelperError("ssh helper call timed out", "ssh_helper_timeout") from e
        except OSError as e:
            raise SshHelperError(f"ssh helper unreachable: {e}", "ssh_helper_unreachable") from e

        line = buf.split(b"\n", 1)[0]
        try:
            res = json.loads(line.decode("utf-8"))
        except ValueError as e:
            raise SshHelperError("ssh helper returned malformed output", "ssh_helper_failed") from e

        if res.get("ok") is True:
            return res.get("data")
        code = str(res.get("code") or "ssh_helper_failed")
        message = str(res.get("message") or "ssh helper call failed")
        # Daemon codes are SCREAMING_CASE (SSH_AUTH_FAILED); RPC codes are
        # lower_snake. Normalize so callers see one convention.
        raise SshHelperError(message, code.lower() if code.isupper() else code)


async def bridge_terminal_websocket(
    helper: SshHelperHost,
    websocket: Any,
    op: Operator,
    *,
    host: str,
    cwd: str = "",
    cols: int = 80,
    rows: int = 24,
) -> None:
    """Pump one browser terminal against a remote pty on the helper.

    One helper socket per terminal, deliberately: the daemon ties a shell's
    life to the socket that opened it, so when the tab closes and this socket
    drops, the remote pty dies instead of lingering on the customer's machine.
    """
    import asyncio
    import base64

    sock_path = helper.ensure(op)
    reader, writer = await asyncio.open_unix_connection(str(sock_path))

    def send(payload: dict[str, Any]) -> None:
        writer.write((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))

    await websocket.accept()
    send({"id": 1, "op": "shell_open", "args": {"host": host, "cwd": cwd, "cols": cols, "rows": rows}})
    term_id: str | None = None

    async def helper_to_ws() -> None:
        nonlocal term_id
        while True:
            line = await reader.readline()
            if not line:
                return
            try:
                msg = json.loads(line.decode("utf-8"))
            except ValueError:
                continue
            if msg.get("push") == "shell_data":
                await websocket.send_bytes(base64.b64decode(msg.get("dataB64") or ""))
            elif msg.get("push") == "shell_exit":
                await websocket.send_json({"type": "exit", "code": msg.get("code")})
                return
            elif msg.get("ok") is True and isinstance(msg.get("data"), dict):
                term_id = str(msg["data"].get("term_id") or "") or term_id
                # Same shape as /term so the desktop reuses one bridge.
                await websocket.send_json({"type": "ready", "pid": 0})
            elif msg.get("ok") is False:
                await websocket.send_json(
                    {"error": msg.get("message") or "ssh terminal failed", "code": msg.get("code")}
                )
                return

    async def ws_to_helper() -> None:
        next_id = 2
        while True:
            message = await websocket.receive()
            kind = message.get("type")
            if kind == "websocket.disconnect":
                return
            if kind != "websocket.receive":
                continue
            if not term_id:
                continue
            if (text := message.get("text")) is not None:
                # Control frames (resize) are JSON; anything else is keystrokes.
                try:
                    ctrl = json.loads(text)
                except ValueError:
                    ctrl = None
                if isinstance(ctrl, dict) and ctrl.get("type") == "resize":
                    send({
                        "id": next_id,
                        "op": "shell_resize",
                        "args": {
                            "term_id": term_id,
                            "cols": int(ctrl.get("cols") or 80),
                            "rows": int(ctrl.get("rows") or 24),
                        },
                    })
                    next_id += 1
                    continue
                data = text.encode("utf-8")
            else:
                data = message.get("bytes") or b""
            send({
                "id": next_id,
                "op": "shell_data",
                "args": {"term_id": term_id, "data_b64": base64.b64encode(data).decode("ascii")},
            })
            next_id += 1

    try:
        done, pending = await asyncio.wait(
            [asyncio.create_task(helper_to_ws()), asyncio.create_task(ws_to_helper())],
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
    finally:
        # Ask the daemon to tear the pty down, then drop this socket so
        # its `close` handler also runs. writer.close() without
        # wait_closed() left the unix connection half-open and a remote
        # `sleep` kept running on the customer's machine.
        if term_id:
            try:
                send({"id": 0, "op": "shell_close", "args": {"term_id": term_id}})
                await writer.drain()
            except Exception:  # noqa: BLE001
                pass
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass


async def bridge_ssh_fs_websocket(
    helper: SshHelperHost,
    websocket: Any,
    op: Operator,
) -> None:
    """Pump one browser file-tree connection against the operator's helper.

    The desktop sends JSON control frames over the WebSocket
    (``watch_open`` / ``watch_close`` / ``search_start`` / ``search_cancel``)
    and the helper streams back ``fs_event`` pushes (``fileTree`` / ``search``).
    One helper socket per WebSocket, so the daemon ties every watch it armed to
    this socket: closing the file browser tears the remote watchers and rg
    children down instead of leaving them on the customer's machine.
    """
    import asyncio

    sock_path = helper.ensure(op)
    reader, writer = await asyncio.open_unix_connection(str(sock_path))

    def send(payload: dict[str, Any]) -> None:
        writer.write((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))

    await websocket.accept()

    async def helper_to_ws() -> None:
        while True:
            line = await reader.readline()
            if not line:
                return
            try:
                msg = json.loads(line.decode("utf-8"))
            except ValueError:
                continue
            if msg.get("push") == "fs_event":
                await websocket.send_json(
                    {
                        "type": "event",
                        "host": msg.get("host"),
                        "event": msg.get("event"),
                        "data": msg.get("data"),
                    }
                )
                continue
            if msg.get("ok") is True:
                # The only reply the desktop awaits is fs_search_start's; it
                # carries the searchId that subsequent `search` events are
                # tagged with, so forward it as an explicit ack.
                data = msg.get("data")
                search_id = data.get("searchId") if isinstance(data, dict) else None
                if isinstance(search_id, str) and search_id:
                    await websocket.send_json({"type": "search_ack", "searchId": search_id})
                continue
            if msg.get("ok") is False:
                await websocket.send_json(
                    {"type": "error", "code": msg.get("code"), "error": msg.get("message")}
                )

    async def ws_to_helper() -> None:
        next_id = 1
        while True:
            message = await websocket.receive()
            kind = message.get("type")
            if kind == "websocket.disconnect":
                return
            if kind != "websocket.receive":
                continue
            text = message.get("text")
            if text is None:
                continue
            try:
                ctrl = json.loads(text)
            except ValueError:
                continue
            if not isinstance(ctrl, dict):
                continue
            frame = str(ctrl.get("type") or "")
            host = str(ctrl.get("host") or "")
            if frame == "watch_open":
                send(
                    {
                        "id": next_id,
                        "op": "fs_watch_start",
                        "args": {
                            "host": host,
                            "path": ctrl.get("path"),
                            "hide_meta_files": ctrl.get("hideMetaFiles"),
                        },
                    }
                )
            elif frame == "watch_close":
                send(
                    {
                        "id": next_id,
                        "op": "fs_watch_stop",
                        "args": {"host": host, "path": ctrl.get("path")},
                    }
                )
            elif frame == "search_start":
                send(
                    {
                        "id": next_id,
                        "op": "fs_search_start",
                        "args": {
                            "host": host,
                            "path": ctrl.get("path"),
                            "query": ctrl.get("query"),
                            "case_sensitive": ctrl.get("caseSensitive"),
                            "max_matches": ctrl.get("maxMatches"),
                        },
                    }
                )
            elif frame == "search_cancel":
                send(
                    {
                        "id": next_id,
                        "op": "fs_search_cancel",
                        "args": {"host": host, "search_id": ctrl.get("searchId")},
                    }
                )
            elif frame == "ping":
                send({"id": next_id, "op": "ping", "args": {}})
            else:
                continue
            next_id += 1

    try:
        done, pending = await asyncio.wait(
            [asyncio.create_task(helper_to_ws()), asyncio.create_task(ws_to_helper())],
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
    finally:
        # Drop the socket so the daemon's `close` handler runs and stops every
        # watch / rg child this connection armed.
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass
