"""cc-mgr (Node Claude SDK) hosting for AWB Server.

The original Cindy remote-Claude path is `maker-core.remoteCcQueryFactory`
→ a `cc-mgr` daemon (Node SDK, `canUseTool` reverse-RPC). AWB bypassed it with
`claude -p`; this module brings the original daemon back into the AWB stack:

    Desktop (RpcClient over WebSocket)
      → AWB Server `/cc-mgr` WebSocket bridge
      → cc-mgr daemon unix socket (one daemon per operator)
      → @anthropic-ai/claude-agent-sdk query(canUseTool)

Each operator gets its own daemon + socket so sessions / approvals stay
operator-isolated (the cc-mgr SessionRegistry routes by sessionId, and AWB is
multi-tenant).
"""

from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .config import Settings

if TYPE_CHECKING:
    from starlette.websockets import WebSocket

log = logging.getLogger("awb.ccmgr")

_DAEMON_READY_TIMEOUT_SEC = 15.0
_DAEMON_READY_POLL_SEC = 0.1
_STOP_GRACE_SEC = 5.0


class CcMgrError(RuntimeError):
    def __init__(self, message: str, code: str = "ccmgr_error") -> None:
        super().__init__(message)
        self.code = code


def _is_unix_socket_available() -> bool:
    # Unix sockets are required for the cc-mgr daemon bridge. Windows dev
    # (AWB_ENGINE=demo/claude process mode) doesn't need it; Docker does.
    return hasattr(os, "uname") or os.name == "posix"


class CcMgrHost:
    """Manage per-operator cc-mgr daemon processes + WebSocket bridges."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._procs: dict[str, subprocess.Popen] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ #
    # Config / capability
    # ------------------------------------------------------------------ #

    @property
    def enabled(self) -> bool:
        if not self._settings.cc_mgr_enabled:
            return False
        if not _is_unix_socket_available():
            return False
        bundle = self._settings.cc_mgr_bundle
        return bundle is not None and bundle.is_file()

    @property
    def node_bin(self) -> str:
        return self._settings.cc_mgr_node

    @property
    def bundle(self) -> Path:
        bundle = self._settings.cc_mgr_bundle
        if bundle is None or not bundle.is_file():
            raise CcMgrError(
                f"cc-mgr bundle not found: {bundle or '(unset AWB_CC_MGR_BUNDLE)'}",
                "ccmgr_bundle_missing",
            )
        return bundle

    def socket_path(self, operator_id: str) -> Path:
        return self._settings.cc_mgr_dir / f"{operator_id}.sock"

    def log_path(self, operator_id: str) -> Path:
        return self._settings.cc_mgr_log_dir / f"{operator_id}.log"

    # ------------------------------------------------------------------ #
    # Daemon lifecycle
    # ------------------------------------------------------------------ #

    def _daemon_running(self, operator_id: str) -> bool:
        with self._lock:
            proc = self._procs.get(operator_id)
        if proc is None or proc.poll() is not None:
            return False
        return self.socket_path(operator_id).exists()

    def ensure_daemon(self, operator_id: str) -> Path:
        """Idempotently start the operator's cc-mgr daemon; return socket path."""
        if not self.enabled:
            raise CcMgrError("cc-mgr hosting disabled", "ccmgr_disabled")
        sock = self.socket_path(operator_id)
        if self._daemon_running(operator_id):
            return sock

        self._settings.cc_mgr_dir.mkdir(parents=True, exist_ok=True)
        self._settings.cc_mgr_log_dir.mkdir(parents=True, exist_ok=True)
        # Stale socket from a previous daemon crash — cc-mgr removes it on clean
        # start, but a hard-killed daemon leaves the file behind.
        try:
            if sock.exists():
                sock.unlink()
        except OSError:
            pass

        cmd = [
            self.node_bin,
            str(self.bundle),
            "daemon",
            "--socket",
            str(sock),
            "--log-file",
            str(self.log_path(operator_id)),
            # AWB-hosted mode: the daemon inherits ANTHROPIC_* from the Server
            # container env (authoritative gateway config). The desktop never
            # holds the gateway key, so cc-mgr must NOT strip inherited env
            # (SSH path keeps the default strip behavior).
            "--no-strip-env",
        ]
        log_file = self.log_path(operator_id)
        log_handle = log_file.open("a", encoding="utf-8")
        log.info("spawning cc-mgr daemon", {"operator": operator_id, "socket": str(sock)})
        # Session idle / cap policy (read by cc-mgr SessionRegistry). Defaults
        # match the daemon's own defaults when unset: 30min idle, max 8 live.
        child_env = os.environ.copy()
        if "CC_MGR_SESSION_IDLE_MS" not in child_env:
            child_env["CC_MGR_SESSION_IDLE_MS"] = os.environ.get(
                "AWB_CC_MGR_SESSION_IDLE_MS", str(30 * 60 * 1000)
            )
        if "CC_MGR_MAX_LIVE_SESSIONS" not in child_env:
            child_env["CC_MGR_MAX_LIVE_SESSIONS"] = os.environ.get(
                "AWB_CC_MGR_MAX_LIVE_SESSIONS", "8"
            )
        if "CC_MGR_IDLE_REAP_INTERVAL_MS" not in child_env:
            child_env["CC_MGR_IDLE_REAP_INTERVAL_MS"] = os.environ.get(
                "AWB_CC_MGR_IDLE_REAP_INTERVAL_MS", str(60 * 1000)
            )
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_handle,
                stderr=subprocess.STDOUT,
                env=child_env,
            )
        except Exception as e:
            log_handle.close()
            raise CcMgrError(f"failed to spawn cc-mgr daemon: {e}", "ccmgr_spawn_failed") from e

        with self._lock:
            self._procs[operator_id] = proc

        deadline = time.time() + _DAEMON_READY_TIMEOUT_SEC
        while time.time() < deadline:
            if proc.poll() is not None:
                tail = self._tail_log(operator_id, 20)
                with self._lock:
                    self._procs.pop(operator_id, None)
                raise CcMgrError(
                    f"cc-mgr daemon exited early (exit={proc.returncode}); log tail:\n{tail}",
                    "ccmgr_exited",
                )
            if sock.exists():
                log.info("cc-mgr daemon ready", {"operator": operator_id})
                return sock
            time.sleep(_DAEMON_READY_POLL_SEC)

        tail = self._tail_log(operator_id, 20)
        self.stop_daemon(operator_id)
        raise CcMgrError(
            f"cc-mgr daemon did not become ready in {_DAEMON_READY_TIMEOUT_SEC}s; log tail:\n{tail}",
            "ccmgr_timeout",
        )

    def _tail_log(self, operator_id: str, lines: int = 20) -> str:
        p = self.log_path(operator_id)
        try:
            if not p.is_file():
                return "(no log)"
            with p.open("r", encoding="utf-8", errors="replace") as f:
                return "".join(f.readlines()[-lines:]).strip()[:2000]
        except OSError:
            return "(log unreadable)"

    def stop_daemon(self, operator_id: str) -> bool:
        with self._lock:
            proc = self._procs.pop(operator_id, None)
        if proc is None:
            return False
        log.info("stopping cc-mgr daemon", {"operator": operator_id})
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=_STOP_GRACE_SEC)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=3)
                except Exception:
                    pass
        try:
            self.socket_path(operator_id).unlink()
        except OSError:
            pass
        return True

    def stop_all(self) -> int:
        stopped = 0
        for operator_id in list(self._procs.keys()):
            if self.stop_daemon(operator_id):
                stopped += 1
        return stopped

    def status(self) -> dict[str, Any]:
        if not self.enabled:
            return {"enabled": False, "reason": "disabled-or-no-bundle", "daemons": []}
        daemons = []
        with self._lock:
            for operator_id, proc in sorted(self._procs.items()):
                daemons.append(
                    {
                        "operator": operator_id,
                        "pid": proc.pid,
                        "alive": proc.poll() is None,
                        "socket": str(self.socket_path(operator_id)),
                    }
                )
        return {"enabled": True, "daemons": daemons}

    # ------------------------------------------------------------------ #
    # WebSocket bridge
    # ------------------------------------------------------------------ #

    async def bridge_websocket(self, websocket: WebSocket, operator_id: str) -> None:
        """Pipe bytes between a client WebSocket and the operator's cc-mgr socket.

        The daemon speaks NDJSON RPC; this bridge is transport-only (no framing
        knowledge), so `RpcClient` on the desktop talks to the daemon exactly as
        it does over the SSH `nc -U` bridge.
        """
        sock = self.ensure_daemon(operator_id)
        await websocket.accept()

        # asyncio unix-socket reader/writer.
        reader, writer = await asyncio.open_unix_connection(str(sock))

        async def ws_to_socket() -> None:
            try:
                while True:
                    message = await websocket.receive()
                    kind = message.get("type")
                    if kind == "websocket.disconnect":
                        break
                    if kind == "websocket.receive" and message.get("text") is not None:
                        writer.write(message["text"].encode("utf-8"))
                        await writer.drain()
                    elif message.get("bytes") is not None:
                        writer.write(message["bytes"])
                        await writer.drain()
            except (asyncio.CancelledError, ConnectionError, OSError):
                pass
            finally:
                try:
                    writer.close()
                    await writer.wait_closed()
                except (asyncio.CancelledError, ConnectionError, OSError):
                    pass

        async def socket_to_ws() -> None:
            try:
                while True:
                    chunk = await reader.read(64 * 1024)
                    if not chunk:
                        break
                    await websocket.send_bytes(chunk)
            except (asyncio.CancelledError, ConnectionError, OSError):
                pass
            finally:
                try:
                    await websocket.close()
                except (asyncio.CancelledError, Exception):
                    pass

        try:
            await asyncio.gather(ws_to_socket(), socket_to_ws())
        except asyncio.CancelledError:
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass
