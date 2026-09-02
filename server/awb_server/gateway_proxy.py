"""Local Anthropic-compatible gateway proxy for OS isolation.

Purpose: keep the real shared gateway API key out of operator processes
(cc-mgr / Claude). Product path is **gateway mode only**.

Children see:
  ANTHROPIC_BASE_URL=http://127.0.0.1:<proxy_port>
  ANTHROPIC_API_KEY=<dummy opaque token>

The proxy (running in the supervisor process) rewrites outbound requests to
the real lab gateway and injects the real key. Reading /proc/<pid>/environ or
printenv inside the operator sandbox therefore cannot export the real key.

Claude subscription mode does **not** use this proxy: children receive
CLAUDE_CODE_OAUTH_TOKEN and talk to api.anthropic.com directly.
``start_subscription_proxy`` remains as unused lab leftover and is not
started by create_app / Admin mode switch.
"""

from __future__ import annotations

import http.client
import json
import logging
import os
import secrets
import socket
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

log = logging.getLogger("awb.gateway_proxy")

# Opaque token operators see; never the real key/access. Only the proxy accepts it.
# 每个 operator 一个：代理靠它认人，才能按模型分组判这次请求放不放。
OPERATOR_TOKEN_PREFIX = "awb-proxy-"

# Official Anthropic API (subscription / Claude Code default when not using a lab gateway).
DEFAULT_ANTHROPIC_API = "https://api.anthropic.com"

KeyProvider = Callable[[], str | None]

_ANTHROPIC_MESSAGES_PATHS = {"/v1/messages", "/v1/messages/count_tokens"}

# 已签发的 operator token → operator id。进程内有效：代理重启会换端口，
# 旧 token 连同旧 daemon 一起作废。
_OPERATOR_TOKENS: dict[str, str] = {}
_OPERATOR_TOKENS_LOCK = threading.Lock()


def operator_proxy_token(operator_id: str) -> str:
    """给这个 operator 签一个（进程内稳定的）代理 token。"""
    with _OPERATOR_TOKENS_LOCK:
        for token, owner in _OPERATOR_TOKENS.items():
            if owner == operator_id:
                return token
        token = OPERATOR_TOKEN_PREFIX + secrets.token_urlsafe(24)
        _OPERATOR_TOKENS[token] = operator_id
        return token


def _requested_model(method: str, path: str, content_type: str, body: bytes) -> str | None:
    """这次请求打的是哪个模型；不是带 model 的 messages 请求就返回 None。

    ``[1m]`` 后缀在这里剥掉：那是 Claude Code 的上下文提示，不是模型 id 的一部分，
    模型分组比对的必须是目录里那个 id。
    """
    if (
        method != "POST"
        or path.split("?", 1)[0] not in _ANTHROPIC_MESSAGES_PATHS
        or content_type.split(";", 1)[0].strip().lower() != "application/json"
        or not body
    ):
        return None
    try:
        payload = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    model = payload.get("model")
    if not isinstance(model, str) or not model.strip():
        return None
    model = model.strip()
    return model[:-4] if model.endswith("[1m]") else model


def _upstream_request_body(method: str, path: str, content_type: str, body: bytes) -> bytes:
    """Remove Claude Code's context hint at the Anthropic gateway boundary."""
    if (
        method != "POST"
        or path.split("?", 1)[0] not in _ANTHROPIC_MESSAGES_PATHS
        or content_type.split(";", 1)[0].strip().lower() != "application/json"
        or not body
    ):
        return body
    try:
        payload = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return body
    if not isinstance(payload, dict):
        return body
    model = payload.get("model")
    if not isinstance(model, str) or not model.endswith("[1m]"):
        return body
    payload["model"] = model[:-4]
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


@dataclass
class GatewayProxyConfig:
    upstream_base: str  # e.g. http://10.0.9.221:3000 or https://api.anthropic.com
    # Static key (gateway mode). Ignored when key_provider is set and returns a value.
    upstream_key: str = ""
    # Dynamic credential (subscription mode): returns live OAuth access token.
    key_provider: KeyProvider | None = None
    # How to inject the credential toward upstream.
    # "api_key"  → x-api-key + Authorization: Bearer <key>  (lab gateways)
    # "bearer"   → Authorization: Bearer <access> only       (Anthropic OAuth)
    auth_style: str = "api_key"
    bind_host: str = "127.0.0.1"
    bind_port: int = 0  # 0 = ephemeral
    # Label for logs: "gateway" | "subscription"
    purpose: str = "gateway"
    # 模型分组闸门：给 (operator_id, model_id) 判这次请求放不放。operator_id 为
    # None 表示代理认不出发请求的人。策略全在回调里，代理本身不做判断。
    model_guard: Callable[[str | None, str], bool] | None = None


class _ProxyHandler(BaseHTTPRequestHandler):
    # Set by GatewayProxy before serve_forever.
    proxy_cfg: GatewayProxyConfig | None = None

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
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

    def _resolve_key(self, cfg: GatewayProxyConfig, *, force_refresh: bool = False) -> str | None:
        if cfg.key_provider is not None:
            try:
                # Subscription provider may accept force_refresh via closure; call plain.
                key = cfg.key_provider()
            except TypeError:
                key = cfg.key_provider()  # type: ignore[misc]
            except Exception as e:  # noqa: BLE001
                log.warning("proxy key_provider failed: %s", e)
                return None
            if isinstance(key, str) and key.strip():
                return key.strip()
            return None
        k = (cfg.upstream_key or "").strip()
        return k or None

    def _apply_auth(self, headers: dict[str, str], cfg: GatewayProxyConfig, key: str) -> None:
        style = (cfg.auth_style or "api_key").strip().lower()
        if style == "bearer":
            headers["Authorization"] = f"Bearer {key}"
            # Do not set x-api-key for OAuth access — Anthropic expects Bearer.
        else:
            headers["x-api-key"] = key
            headers["Authorization"] = f"Bearer {key}"

    def _operator_token(self) -> str:
        """operator 子进程发来的不透明 token（代理自己签发的那个）。"""
        raw = (self.headers.get("x-api-key") or "").strip()
        if raw:
            return raw
        auth = (self.headers.get("Authorization") or "").strip()
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        return ""

    def _model_gate(self, cfg: GatewayProxyConfig, body: bytes) -> bool:
        """按模型分组判这次请求。放行返回 True，已经回过 403 的返回 False。

        这里是唯一看得到模型 id 的服务端位置：桌面到 cc-mgr 的 WebSocket 是纯字节
        管道，模型跟着 NDJSON 走，Python 侧不解析。目录过滤只挡住选择器，挡不住
        会话表里存着的老模型 id 和自制客户端 —— 真正的门在这。
        """
        if cfg.model_guard is None:
            return True
        model = _requested_model(
            self.command, self.path or "/", self.headers.get("Content-Type") or "", body
        )
        if model is None:
            return True
        operator_id = _OPERATOR_TOKENS.get(self._operator_token())
        if cfg.model_guard(operator_id, model):
            return True
        if operator_id is None:
            # token 是代理按 operator 签发的，认不出说明这个请求不是我们起的子进程
            # 发的，或者有人换了 env 想绕过分组。
            self._deny(403, "awb_operator_unknown", "请求身份无法识别，已拒绝")
        else:
            self._deny(403, "awb_model_not_allowed", f"当前账号的模型分组不包含 {model}")
        return False

    def _deny(self, status: int, code: str, message: str) -> None:
        payload = json.dumps(
            {"type": "error", "error": {"type": code, "message": message}},
            ensure_ascii=False,
        ).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _forward(self) -> None:
        cfg = self._cfg()
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length > 0 else b""
        if not self._model_gate(cfg, body):
            return
        body = _upstream_request_body(
            self.command,
            self.path or "/",
            self.headers.get("Content-Type") or "",
            body,
        )

        upstream = urlparse(cfg.upstream_base)
        if upstream.scheme not in ("http", "https") or not upstream.hostname:
            self.send_error(502, "bad upstream")
            return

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

        key = self._resolve_key(cfg)
        if not key:
            self.send_error(503, "upstream credential unavailable")
            return
        self._apply_auth(headers, cfg, key)
        headers["Host"] = upstream.netloc
        if body:
            headers["Content-Length"] = str(len(body))

        path = self.path or "/"
        status, reason, resp_headers, stream = self._upstream_exchange(
            upstream, path, body, headers
        )
        if stream is None:
            return

        # One retry on 401 when using dynamic OAuth (token may have just expired).
        if status == 401 and cfg.key_provider is not None:
            try:
                stream.close()
            except Exception:  # noqa: BLE001
                pass
            # Force platform refresh by calling load_oauth(refresh_if_needed=True)
            # again after a short nudge — provider already refreshes on skew.
            key2 = self._resolve_key(cfg, force_refresh=True)
            if key2 and key2 != key:
                headers2 = {k: v for k, v in headers.items() if k.lower() not in auth_drop}
                # re-copy non-auth from original request headers
                headers2 = {}
                for k, v in self.headers.items():
                    lk = k.lower()
                    if lk in hop or lk in auth_drop:
                        continue
                    headers2[k] = v
                self._apply_auth(headers2, cfg, key2)
                headers2["Host"] = upstream.netloc
                status, reason, resp_headers, stream = self._upstream_exchange(
                    upstream, path, body, headers2
                )
                if stream is None:
                    return

        try:
            self.send_response(status, reason)
            for k, v in resp_headers:
                lk = k.lower()
                if lk in hop:
                    continue
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                while True:
                    # read1: return whatever the upstream already delivered.
                    # HTTPResponse.read(n) waits until n bytes or EOF, so a
                    # 64KiB read held SSE token deltas until the buffer filled.
                    chunk = stream.read1(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    try:
                        self.wfile.flush()
                    except Exception:  # noqa: BLE001
                        break
        finally:
            try:
                stream.close()
            except Exception:  # noqa: BLE001
                pass

    def _upstream_exchange(
        self,
        upstream: Any,
        path: str,
        body: bytes,
        headers: dict[str, str],
    ) -> tuple[int, str, list[tuple[str, str]], Any | None]:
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
            # Attach conn to response so caller can close via resp.close() pattern.
            resp._awb_conn = conn  # type: ignore[attr-defined]
            orig_close = resp.close

            def _close() -> None:
                try:
                    orig_close()
                except Exception:  # noqa: BLE001
                    pass
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass

            resp.close = _close  # type: ignore[method-assign]
            return resp.status, resp.reason, list(resp.getheaders()), resp
        except Exception as e:  # noqa: BLE001
            log.warning("proxy upstream error: %s", e)
            self.send_error(502, f"upstream error: {e}")
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
            return 502, "Bad Gateway", [], None


class GatewayProxy:
    """Threading HTTP proxy that injects real credentials on the way out."""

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

    @property
    def purpose(self) -> str:
        return self.cfg.purpose

    def reconfigure(self, **kwargs: Any) -> None:
        """Hot-swap upstream/key_provider without rebinding the listen port."""
        for k, v in kwargs.items():
            if hasattr(self.cfg, k):
                setattr(self.cfg, k, v)

    def start(self) -> str:
        """Bind and start the proxy thread. Returns the listen URL."""
        if self._server is not None:
            return self.listen_url

        handler = type(
            "BoundProxyHandler",
            (_ProxyHandler,),
            {"proxy_cfg": self.cfg},
        )
        ThreadingHTTPServer.allow_reuse_address = True
        server = ThreadingHTTPServer((self.cfg.bind_host, self.cfg.bind_port), handler)
        self._server = server
        self._listen_port = int(server.server_address[1])

        t = threading.Thread(
            target=server.serve_forever,
            name=f"awb-auth-proxy-{self.cfg.purpose}",
            daemon=True,
        )
        t.start()
        self._thread = t
        deadline = time.time() + 2.0
        while time.time() < deadline:
            try:
                with socket.create_connection((self.cfg.bind_host, self._listen_port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        msg = (
            f"auth proxy ({self.cfg.purpose}) listening on {self.listen_url} "
            f"→ {self.cfg.upstream_base} (real credential not exposed to operators)"
        )
        log.info(msg)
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

    def child_env_overrides(self, operator_id: str) -> dict[str, str]:
        """Env the operator child should see instead of real credentials.

        Uses API-key shaped env (BASE_URL + opaque token) so Claude Code takes the
        gateway/API path against the local proxy — not the in-process OAuth path
        that would require CLAUDE_CODE_OAUTH_TOKEN in the child environ.

        token 按 operator 签发：代理靠它认人，才能按模型分组判请求。子进程里只有
        本人的那一个，不涉及别人的凭证（隔离不变量 11）。
        """
        token = operator_proxy_token(operator_id)
        return {
            "ANTHROPIC_BASE_URL": self.listen_url,
            "ANTHROPIC_API_KEY": token,
            "ANTHROPIC_AUTH_TOKEN": token,
        }


def start_from_env(
    *,
    bind_host: str = "127.0.0.1",
    bind_port: int = 0,
) -> GatewayProxy | None:
    """Start a gateway-mode proxy from platform settings / supervisor env."""
    try:
        from . import platform_settings as ps

        base = ps.gateway_base()
        key = ps.gateway_api_key()
    except Exception:
        base = (os.environ.get("ANTHROPIC_BASE_URL") or "").strip().rstrip("/")
        key = (
            os.environ.get("ANTHROPIC_API_KEY")
            or os.environ.get("ANTHROPIC_AUTH_TOKEN")
            or ""
        ).strip()
    if not base or not key:
        log.warning("gateway proxy skipped: ANTHROPIC_BASE_URL/API_KEY missing")
        return None
    def _guard(operator_id: str | None, model_id: str) -> bool:
        from . import models as modelsmod

        return modelsmod.operator_may_use_model(operator_id, model_id)

    proxy = GatewayProxy(
        GatewayProxyConfig(
            upstream_base=base,
            upstream_key=key,
            auth_style="api_key",
            bind_host=bind_host,
            bind_port=bind_port,
            purpose="gateway",
            model_guard=_guard,
        )
    )
    proxy.start()
    return proxy


def start_subscription_proxy(
    *,
    bind_host: str = "127.0.0.1",
    bind_port: int = 0,
    upstream_base: str | None = None,
    key_provider: KeyProvider | None = None,
) -> GatewayProxy | None:
    """Start a subscription-mode proxy: OAuth access injected only on the way out."""
    base = (upstream_base or os.environ.get("AWB_CLAUDE_API_BASE") or DEFAULT_ANTHROPIC_API).strip().rstrip("/")
    if key_provider is None:
        # Lazy import to avoid circular imports at module load.
        from . import engine_auth

        def _provider() -> str | None:
            oauth = engine_auth.load_oauth(refresh_if_needed=True)
            if not oauth:
                return None
            at = oauth.get("accessToken")
            return str(at).strip() if isinstance(at, str) else None

        key_provider = _provider

    # Probe once so we fail early if no credentials.
    probe = key_provider()
    if not probe:
        log.warning("subscription proxy skipped: no OAuth access token available")
        return None

    proxy = GatewayProxy(
        GatewayProxyConfig(
            upstream_base=base,
            upstream_key="",
            key_provider=key_provider,
            auth_style="bearer",
            bind_host=bind_host,
            bind_port=bind_port,
            purpose="subscription",
        )
    )
    proxy.start()
    return proxy
