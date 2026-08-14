"""Local Anthropic-compatible gateway proxy for OS isolation.

Purpose: keep the real shared gateway API key out of operator processes
(cc-mgr / Claude). Children only see:

  ANTHROPIC_BASE_URL=http://127.0.0.1:<proxy_port>
  ANTHROPIC_API_KEY=<dummy opaque token>

The proxy (running in the supervisor process) rewrites outbound requests to
the real gateway and injects the real key. Reading /proc/<pid>/environ or
printenv inside the operator sandbox therefore cannot export the real key.

This is the fix for the prompt-proxy / environ exfiltration surface documented
in docs/claude-isolation.md §6.4 (shared auth must not be exportable).
"""

from __future__ import annotations

import http.client
import logging
import os
import socket
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

log = logging.getLogger("awb.gateway_proxy")

# Opaque token operators see; never the real key. Only the proxy accepts it.
OPERATOR_DUMMY_TOKEN = "awb-proxy-token"


@dataclass
class GatewayProxyConfig:
    upstream_base: str  # e.g. http://10.0.9.221:3000
    upstream_key: str
    bind_host: str = "127.0.0.1"
    bind_port: int = 0  # 0 = ephemeral


class _ProxyHandler(BaseHTTPRequestHandler):
    # Set by GatewayProxy before serve_forever.
    proxy_cfg: GatewayProxyConfig | None = None

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        # Quiet by default; upgrade to debug if needed.
        log.debug("proxy: " + fmt, *args)

    def _cfg(self) -> GatewayProxyConfig:
        cfg = self.proxy_cfg
        if cfg is None:
            raise RuntimeError("proxy not configured")
        return cfg

    def do_GET(self) -> None:  # noqa: N802
        self._forward()

    def do_POST(self) -> None:  # noqa: N802
        self._forward()

    def do_PUT(self) -> None:  # noqa: N802
        self._forward()

    def do_PATCH(self) -> None:  # noqa: N802
        self._forward()

    def do_DELETE(self) -> None:  # noqa: N802
        self._forward()

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._forward()

    def do_HEAD(self) -> None:  # noqa: N802
        self._forward()

    def _forward(self) -> None:
        cfg = self._cfg()
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length > 0 else b""

        upstream = urlparse(cfg.upstream_base)
        if upstream.scheme not in ("http", "https") or not upstream.hostname:
            self.send_error(502, "bad upstream")
            return

        # Build hop headers: drop hop-by-hop + any client auth (operator dummy
        # token must never reach the real gateway).
        hop = {
            "connection",
            "keep-alive",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailers",
            "transfer-encoding",
            "upgrade",
            "host",
            "content-length",
        }
        auth_drop = {
            "authorization",
            "x-api-key",
            "x-auth-token",
            "anthropic-api-key",
        }
        headers: dict[str, str] = {}
        for k, v in self.headers.items():
            lk = k.lower()
            if lk in hop or lk in auth_drop:
                continue
            headers[k] = v
        # Inject the real key for the upstream gateway.
        headers["x-api-key"] = cfg.upstream_key
        headers["Authorization"] = f"Bearer {cfg.upstream_key}"
        headers["Host"] = upstream.netloc

        path = self.path or "/"
        conn: http.client.HTTPConnection | None = None
        try:
            if upstream.scheme == "https":
                conn = http.client.HTTPSConnection(
                    upstream.hostname, upstream.port or 443, timeout=300
                )
            else:
                conn = http.client.HTTPConnection(
                    upstream.hostname, upstream.port or 80, timeout=300
                )
            conn.request(self.command, path, body=body or None, headers=headers)
            resp = conn.getresponse()
        except Exception as e:  # noqa: BLE001
            log.warning("proxy upstream error: %s", e)
            self.send_error(502, f"upstream error: {e}")
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
            return

        try:
            self.send_response(resp.status, resp.reason)
            # Stream responses (SSE / chunked chat). Do not buffer the full body —
            # Claude streaming would hang until the whole turn finished.
            has_length = False
            for k, v in resp.getheaders():
                lk = k.lower()
                if lk in hop:
                    continue
                if lk == "content-length":
                    has_length = True
                self.send_header(k, v)
            # Prefer chunked / identity passthrough; avoid rewriting length on streams.
            if not has_length and "transfer-encoding" not in {
                h[0].lower() for h in resp.getheaders()
            }:
                # Upstream closed without length; we'll stream until EOF.
                pass
            self.end_headers()
            if self.command != "HEAD":
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    try:
                        self.wfile.flush()
                    except Exception:  # noqa: BLE001
                        break
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass


class GatewayProxy:
    """Threading HTTP proxy that injects the real gateway key on the way out."""

    def __init__(self, cfg: GatewayProxyConfig) -> None:
        self.cfg = cfg
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._listen_port: int = 0

    @property
    def listen_url(self) -> str:
        return f"http://{self.cfg.bind_host}:{self._listen_port}"

    @property
    def listen_port(self) -> int:
        return self._listen_port

    def start(self) -> str:
        """Bind and start the proxy thread. Returns the listen URL."""
        if self._server is not None:
            return self.listen_url

        handler = type(
            "BoundProxyHandler",
            (_ProxyHandler,),
            {"proxy_cfg": self.cfg},
        )
        # Allow address reuse so rapid restarts in lab don't fail.
        ThreadingHTTPServer.allow_reuse_address = True
        server = ThreadingHTTPServer((self.cfg.bind_host, self.cfg.bind_port), handler)
        self._server = server
        self._listen_port = int(server.server_address[1])

        t = threading.Thread(target=server.serve_forever, name="awb-gateway-proxy", daemon=True)
        t.start()
        self._thread = t
        # Brief readiness wait (local bind is near-instant).
        deadline = time.time() + 2.0
        while time.time() < deadline:
            try:
                with socket.create_connection((self.cfg.bind_host, self._listen_port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        msg = (
            f"gateway proxy listening on {self.listen_url} → {self.cfg.upstream_base} "
            f"(real key not exposed to operators)"
        )
        log.info(msg)
        # Also print so container logs always show it (uvicorn may not wire our logger).
        print(f"[awb] {msg}", flush=True)
        return self.listen_url

    def stop(self) -> None:
        if self._server is not None:
            try:
                self._server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                self._server.server_close()
            except Exception:  # noqa: BLE001
                pass
            self._server = None
            self._thread = None

    def child_env_overrides(self) -> dict[str, str]:
        """Env the operator child should see instead of the real key/base URL."""
        return {
            "ANTHROPIC_BASE_URL": self.listen_url,
            "ANTHROPIC_API_KEY": OPERATOR_DUMMY_TOKEN,
            "ANTHROPIC_AUTH_TOKEN": OPERATOR_DUMMY_TOKEN,
        }


def start_from_env(
    *,
    bind_host: str = "127.0.0.1",
    bind_port: int = 0,
) -> GatewayProxy | None:
    """Start a proxy from the supervisor's ANTHROPIC_* env. None if not configured."""
    base = (os.environ.get("ANTHROPIC_BASE_URL") or "").strip().rstrip("/")
    key = (
        os.environ.get("ANTHROPIC_API_KEY")
        or os.environ.get("ANTHROPIC_AUTH_TOKEN")
        or ""
    ).strip()
    if not base or not key:
        log.warning("gateway proxy skipped: ANTHROPIC_BASE_URL/API_KEY missing")
        return None
    proxy = GatewayProxy(
        GatewayProxyConfig(
            upstream_base=base,
            upstream_key=key,
            bind_host=bind_host,
            bind_port=bind_port,
        )
    )
    proxy.start()
    return proxy
