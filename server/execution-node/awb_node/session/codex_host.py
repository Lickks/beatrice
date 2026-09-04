"""Codex app-server hosting for AWB Server.

Parallel to ``session/ccmgr.py``'s ``CcMgrHost`` but for the OpenAI Codex CLI's
app-server daemon instead of the cc-mgr/Claude Agent SDK daemon:

    Desktop (RpcClient over WebSocket)
      → AWB Server `/codex-app-server` WebSocket bridge
      → codex app-server control socket (one daemon per operator)
      → codex CLI app-server protocol (JSON-RPC; approvals/tools/events are
        all inside the protocol, no canUseTool reverse-RPC like cc-mgr)

This is a *parallel* implementation, not a subclass or shared base with
``CcMgrHost`` — the two engines only share the redaction toolkit
(``awb_node/secret_filter.py``). Do not add engine branches to either host.

Real-lab facts this module is built on (superseding the original plan doc's
guesses — see the handoff report for the full trail):

* ``codex app-server --listen <URL>`` is a native, documented flag supporting
  ``unix://PATH`` (confirmed via ``codex app-server --help`` run against a
  real 0.145.0 binary). So — unlike an earlier draft of this module assumed —
  codex *does* accept a caller-chosen control socket path, exactly like our
  own cc-mgr bundle's ``--socket <path>``. ``socket_path()`` can therefore
  honor the cross-group contract's literal
  ``<personal_root>/state/codex/<operator_id>.sock`` convention directly; no
  deviation needed there.
* ``codex app-server daemon {bootstrap,start,restart,stop,...}`` is a
  *separate* subsystem with local-singleton semantics (one daemon per
  machine, auto-discovered via a fixed path under ``$CODEX_HOME``) — wrong
  fit for a per-operator multi-tenant daemon. This module does not use it;
  it manages the ``--listen unix://PATH`` process directly and keeps a
  foreground ``Popen`` handle, exactly like ``CcMgrHost``.
* The socket this flag binds is a real WebSocket server (HTTP Upgrade +
  RFC 6455 frames), not raw NDJSON-over-bytes — the same flag also accepts
  ``ws://IP:PORT``, so both bindings clearly share one WS server
  implementation inside codex; a bare NDJSON line written straight to the
  unix socket gets no reply (confirmed by direct probe). ``bridge_websocket``
  therefore performs a real inner WS client handshake (via the ``websockets``
  package — already a transitive dependency of ``uvicorn[standard]`` in
  ``server/requirements.txt``, not a new one) instead of forwarding raw
  bytes the way the cc-mgr bridge does.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import signal
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from awb_common.config import Settings
from awb_common.engine import codex_auth
from awb_common.engine.gateway_proxy import ensure_codex_proxy_for_operator
from awb_common.isolation import (
    build_child_env,
    ensure_os_tree,
    operator_identity,
    spawn_as_operator,
)
from awb_common.store import Operator

if TYPE_CHECKING:
    from starlette.websockets import WebSocket

log = logging.getLogger("awb.codex")

_DAEMON_READY_TIMEOUT_SEC = 15.0
_DAEMON_READY_POLL_SEC = 0.1
_STOP_GRACE_SEC = 5.0

# codex-rs 的 managed_install 硬约束的 standalone 安装路径(契约 §1)。可用
# AWB_CODEX_BIN 覆盖——传绝对路径按文件存在性判断,传裸命令名走 PATH 查找,
# 方便本机开发场景在没有走 managed install 布局时借 PATH 上的 codex 顶一下。
_DEFAULT_CODEX_BIN = "/opt/awb/codex/packages/standalone/current/codex"
# 沙箱里要 ro-bind 的整棵安装树(不止二进制本身)。P1 实测结论
# (docs/guides/Codex接入-P1实测结论.md,2026-09-04)已确认 G2:linux-x64 产物
# 是静态链接 musl,不需要额外挂动态库,单条 ro-bind 到这里就够,不加会
# FileNotFoundError。
_CODEX_INSTALL_ROOT = "/opt/awb/codex"

# $CODEX_HOME 相对 personal_root 的落点,沿用 Claude 侧 claude_home_dir()
# 同一种相对路径写法(isolation.py:1201)。这里只负责拼路径字符串,不做
# chown / 建目录 / 定权限——那是另一部分(CODEX_HOME 供给 + auth.json 投递)
# 的职责,不在本模块范围内。
#
# 属主/权限模型不要参照跨组契约 §1 的原始设计:P1 实测(同上文档)已经推翻
# 了"$CODEX_HOME 顶层 root:root 0755"的方案——codex 一轮就在顶层写 13 项
# (sqlite / sessions / skills / tmp 等),顶层不可写会导致 codex 直接起不来。
# 真正验证过、能生效的锁法是"目录整体归 operator(0700)+ 单独对 auth.json
# 做 bwrap ro-bind 覆盖"(覆写 EROFS、删除 EBUSY),不是目录级只读。
_CODEX_HOME_REL = ("home", ".xdt-server", "v1", "codex-home")

# 网关模式哨兵 key 的环境变量名 + 值(契约 §2)。值恒为纯哨兵串,不复用任何
# 内部凭证;真 key 由 Server 出口 proxy(codex 用途实例)换,不进子进程 env。
XDT_CODEX_API_KEY_ENV = "XDT_CODEX_API_KEY"
XDT_CODEX_API_KEY_SENTINEL = "OPERATOR_DUMMY_TOKEN"


def resolve_codex_bin() -> str:
    """Resolve the codex standalone binary path (env override, else managed-install default)."""
    return os.environ.get("AWB_CODEX_BIN") or _DEFAULT_CODEX_BIN


def codex_binary_present(bin_path: str | None = None) -> bool:
    """True when the codex binary is reachable (absolute path or PATH lookup)."""
    path = bin_path or resolve_codex_bin()
    return Path(path).is_file() or shutil.which(path) is not None


def codex_home_dir(personal_root: Path | str) -> Path:
    """$CODEX_HOME for an operator personal root."""
    root = Path(personal_root)
    for part in _CODEX_HOME_REL:
        root = root / part
    return root


def _codex_enabled_override() -> bool:
    raw = os.environ.get("AWB_CODEX_ENABLED")
    if raw is None:
        return True
    return raw.strip().lower() not in ("0", "false", "no", "off")


class CodexError(RuntimeError):
    def __init__(self, message: str, code: str = "codex_error") -> None:
        super().__init__(message)
        self.code = code


#: params 里承载工作目录的字段。**按字段验，不按方法白名单验**——thread/start、
#: thread/resume、thread/fork、turn/start、skills/list 都带其中一部分，按方法列会漏
#: （客户端侧就踩过：只翻了 thread/start，turn/start 照样报同一条天书错误）。协议
#: 以后加方法也不用回来改这里。
#:
#: codex 只认绝对路径（虚拟路径会让它回
#: ``-32600 AbsolutePathBuf deserialized without a base path``），真实路径由桌面侧的
#: ``resolveAwbWorkspacePath`` 解出来——那边知道 ``awb://`` / ``ssh://`` 各自对应哪个
#: 工作区，也负责给 ``ssh://`` 项目建 scratch 工作区。桥这边只管一件事：**确认它没
#: 越出这个 operator 的工作区根**。桥是 operator 送进来的东西，不验等于让改过的
#: 客户端自己点名 cwd。
_WORKDIR_STRING_FIELDS = ("cwd",)
_WORKDIR_ARRAY_FIELDS = ("runtimeWorkspaceRoots", "cwds")


def assert_workdir_within_operator(personal_root: Path | str, workdir: str) -> None:
    """确认 ``workdir`` 落在 ``<personal_root>/workspaces/`` 里，否则抛 CodexError。"""
    raw = (workdir or "").strip()
    workspaces_root = (Path(personal_root) / "workspaces").resolve()
    if not raw.startswith("/"):
        raise CodexError(
            f"codex workdir must be an absolute path under the operator workspace root, "
            f"got: {raw[:120]!r}",
            "codex_workdir_unsupported",
        )
    try:
        Path(raw).resolve().relative_to(workspaces_root)
    except ValueError as error:
        raise CodexError(
            f"codex workdir escapes the operator workspace root: {raw[:120]!r}",
            "codex_workdir_escape",
        ) from error


def check_workdir_frame(frame: dict[str, Any], personal_root: Path | str) -> bool:
    """校验一帧 JSON-RPC 的 params 里所有工作目录字段。

    返回是否验过（即这帧是否带工作目录）。不带路径的帧返回 False——桥对它们
    仍是纯中继。
    """
    # 只验**入站请求**（带 method）。回给 codex 的 response 不带路径。
    if not isinstance(frame.get("method"), str):
        return False
    params = frame.get("params")
    if not isinstance(params, dict):
        return False
    checked = False
    for key in _WORKDIR_STRING_FIELDS:
        if isinstance(params.get(key), str):
            assert_workdir_within_operator(personal_root, params[key])
            checked = True
    for key in _WORKDIR_ARRAY_FIELDS:
        for root in params.get(key) or []:
            if isinstance(root, str):
                assert_workdir_within_operator(personal_root, root)
                checked = True
    # skills/list 的 perCwdExtraUserRoots 是 {cwd, extraUserRoots} 数组，cwd 在里层。
    for entry in params.get("perCwdExtraUserRoots") or []:
        if isinstance(entry, dict) and isinstance(entry.get("cwd"), str):
            assert_workdir_within_operator(personal_root, entry["cwd"])
            checked = True
    return checked


def _is_unix_socket_available() -> bool:
    return hasattr(os, "uname") or os.name == "posix"


class CodexHost:
    """Manage per-operator codex app-server daemon processes + WebSocket bridges."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._procs: dict[str, subprocess.Popen] = {}
        self._op_refs: dict[str, Operator] = {}
        self._lock = threading.Lock()
        # 同 ccmgr:串行化整个 ensure_daemon 查活+起的流程,避免两条并发 WS
        # 都判定"未运行"而各自 spawn 一个,第二个 unlink() 偷走第一个绑定的
        # socket 路径。
        self._spawn_lock = threading.Lock()

    # ------------------------------------------------------------------ #
    # Config / capability
    # ------------------------------------------------------------------ #

    @property
    def enabled(self) -> bool:
        if not _codex_enabled_override():
            return False
        if not _is_unix_socket_available():
            return False
        return codex_binary_present(self._bin_path)

    @property
    def _bin_path(self) -> str:
        return resolve_codex_bin()

    def socket_path(self, operator_id: str, op: Operator | None = None) -> Path:
        """Per-operator control socket, under the operator's own state tree.

        codex 的 ``app-server --listen unix://PATH`` 接受调用方指定路径(实测
        ``--help`` 确认,见模块 docstring),所以这里直接按跨组契约 §1 的字面
        约定实现,不需要像 cc-mgr 之外的某些方案草稿那样退而求其次。
        """
        if op is not None and op.home_dir:
            return Path(op.home_dir).parent / "state" / "codex" / f"{operator_id}.sock"
        return self._settings.data_dir / "codex" / f"{operator_id}.sock"

    def log_path(self, operator_id: str, op: Operator | None = None) -> Path:
        if op is not None and op.home_dir:
            return Path(op.home_dir).parent / "state" / "codex" / f"{operator_id}.log"
        return self._settings.data_dir / "codex-logs" / f"{operator_id}.log"

    # ------------------------------------------------------------------ #
    # Daemon lifecycle
    # ------------------------------------------------------------------ #

    def _daemon_socket_alive(self, sock: Path) -> bool:
        """True when something is still listening on this operator's codex control socket.

        必须用 socket connect 判活,不能查进程表:Server 重启后 ``_procs`` 是空的,
        用进程表判活会把活着的 daemon 误判成"未运行"进而 SIGTERM 掉——
        ccmgr.py:276-298 的教训原样适用。
        """
        if not sock.exists():
            return False
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(0.4)
                conn.connect(str(sock))
            return True
        except OSError:
            return False

    def _daemon_running(self, operator_id: str, op: Operator | None = None) -> bool:
        return self._daemon_socket_alive(self.socket_path(operator_id, op))

    def _build_daemon_env(self, op: Operator | None, op_id: str) -> dict[str, str]:
        """Allowlisted env for a codex daemon (never the full server env).

        CODEX_HOME / XDT_CODEX_API_KEY 走 ``build_child_env`` 的 ``extra``
        参数直接注入,不依赖 ``settings.isolation_env_allowlist``——那份允许
        列表和 ``isolation_env_anthropic_prefix`` 分支是另一部分收口的地方
        (契约 §2:"不要塞进 isolation_env_anthropic_prefix 那条分支"),这里
        用 ``extra`` 绕开对它的依赖,是 ccmgr.py 给 ``AWB_OAUTH_REFRESH_URL``
        用的同一手法,不是新发明。
        """
        home = Path(op.home_dir) if (op and op.home_dir) else self._settings.data_dir / "codex" / "home-fallback"
        personal_root = Path(op.personal_root) if (op and op.personal_root) else home.parent

        extra: dict[str, str] = {"CODEX_HOME": str(codex_home_dir(personal_root))}

        from awb_common.engine import engine_auth

        if engine_auth.get_mode() != engine_auth.MODE_SUBSCRIPTION:
            # 网关模式:哨兵 key,真 key 由 Server 出口 proxy(codex 用途实例)
            # 换,不进子进程 env。订阅模式直连 $CODEX_HOME/auth.json,不需要它。
            extra[XDT_CODEX_API_KEY_ENV] = XDT_CODEX_API_KEY_SENTINEL

        child_env = build_child_env(
            self._settings,
            unix_user=(op.unix_user if op else self._settings.isolation_user_prefix + "op"),
            home_dir=home,
            extra=extra,
        )
        # build_child_env 内部的 gateway/subscription overlay 只认 ANTHROPIC_*
        # 前缀,不会碰这两个 key,但以防万一(未来那段逻辑改了忘记排除),
        # overlay 之后再确认一次没被挤掉——保险丝而非常规路径。
        child_env.setdefault("CODEX_HOME", extra["CODEX_HOME"])
        if XDT_CODEX_API_KEY_ENV in extra:
            child_env.setdefault(XDT_CODEX_API_KEY_ENV, extra[XDT_CODEX_API_KEY_ENV])
        return child_env

    def ensure_daemon(self, operator: Operator | str) -> Path:
        """Idempotently start the operator's codex daemon; return socket path.

        Accepts either an ``Operator`` (product path) or a bare operator id
        string (status/legacy path) — same contract as
        ``CcMgrHost.ensure_daemon``.
        """
        if isinstance(operator, str):
            op_id = operator
            op: Operator | None = None
        else:
            op_id = operator.id
            op = operator
        if not self.enabled:
            raise CodexError(
                "codex hosting disabled (binary missing or unix sockets unavailable)",
                "codex_disabled",
            )
        sock = self.socket_path(op_id, op)
        # 串行化查活+起,避免两条并发 WS 都判定"未运行"而各自 spawn 一个。
        with self._spawn_lock:
            if self._daemon_running(op_id, op):
                return sock
            self.stop_daemon(op_id)
            self._kill_stale_daemons(op_id, sock)
            return self._spawn_daemon(op_id, op, sock)

    def _spawn_daemon(self, operator_id: str, op: Operator | None, sock: Path) -> Path:
        """Spawn ``codex app-server --listen unix://<sock>`` and wait for the
        socket to accept connections.

        Called with ``self._spawn_lock`` held (from ``ensure_daemon``) so two
        concurrent WS bridges can never spawn two daemons on the same path.

        Unlike an earlier draft of this module, this is a normal foreground
        process — codex's own ``daemon bootstrap/start`` subcommands are a
        separate, machine-singleton subsystem we deliberately don't use (see
        module docstring), so there's no self-daemonizing/double-fork step
        and no risk from bwrap's ``--unshare-pid`` tearing down a detached
        grandchild. The lifecycle here mirrors ``CcMgrHost._spawn_daemon``
        almost exactly.
        """
        if op is None:
            raise CodexError("operator is required for sandboxed codex daemon", "codex_operator_required")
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
        # Stale socket from a previous daemon crash.
        try:
            if sock.exists():
                sock.unlink()
        except OSError:
            pass

        # --ws-auth/--ws-token-file 不加:codex --help 把它们标为"非 loopback
        # listener 用"(给 ws://IP:PORT 这种网络暴露的绑定用的);unix socket
        # 本身就是文件系统权限门(0600、属主=起进程的 operator),等效 loopback。
        cmd = [self._bin_path, "app-server", "--listen", f"unix://{sock}"]
        log_file = self.log_path(operator_id, op)
        log_file.parent.mkdir(parents=True, exist_ok=True)
        log_handle = log_file.open("a", encoding="utf-8")
        log.info("spawning codex daemon", {"operator": operator_id, "socket": str(sock)})

        ensure_os_tree(op, self._settings)
        child_env = self._build_daemon_env(op, operator_id)

        # 凭证与 provider 锁：每次 spawn 前把该 operator 的 auth.json / config.toml
        # 按当前 engine_auth 模式写到平台侧（operator 树之外），再用 ro-bind 覆盖进
        # $CODEX_HOME。
        #
        # 这两步缺一不可，而且**不能靠文件权限代替**：$CODEX_HOME 必须归 operator
        # （codex 每轮要在顶层写十几项，只读会让它自己起不来），而 unlink 只看目录
        # 写权限——放在里面的文件不管什么 mode，operator 都能删掉重写。实测过：
        # 不挂 ro-bind 时 operator 能直接改 config.toml 换 provider、能写自己的
        # auth.json，平台计量就绕过去了。
        ident = operator_identity(op, self._settings)
        gateway_url = None
        proxy = ensure_codex_proxy_for_operator(operator_id)
        if proxy is not None:
            gateway_url = proxy.listen_url
        codex_auth.sync_credentials_for_operator(
            operator_id, gid=ident.unix_gid, gateway_base_url=gateway_url
        )
        ro_bind_pairs = codex_auth.extra_ro_bind_pairs_for_operator(
            Path(op.personal_root), operator_id
        )
        if not ro_bind_pairs:
            # 走到这里说明 sync 没落下任何可挂的文件——继续 spawn 等于让 codex
            # 跑在一份 operator 自己可改的 config 上，计量闸形同虚设。宁可起不来。
            raise CodexError(
                "codex 凭证锁未就绪：没有可 ro-bind 的 config.toml / auth.json，拒绝 spawn",
                "codex_credential_lock_missing",
            )

        try:
            proc = spawn_as_operator(
                self._settings,
                op,
                cmd,
                cwd=Path(op.personal_root),
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=log_handle,
                stderr=subprocess.STDOUT,
                extra_ro_binds=[_CODEX_INSTALL_ROOT],
                extra_ro_bind_pairs=ro_bind_pairs,
            )
        except Exception as e:
            log_handle.close()
            if isinstance(e, CodexError):
                raise
            raise CodexError(f"failed to spawn codex daemon: {e}", "codex_spawn_failed") from e

        with self._lock:
            self._procs[operator_id] = proc
            self._op_refs[operator_id] = op

        deadline = time.time() + _DAEMON_READY_TIMEOUT_SEC
        while time.time() < deadline:
            if proc.poll() is not None:
                tail = self._tail_log(operator_id, op, 20)
                with self._lock:
                    self._procs.pop(operator_id, None)
                raise CodexError(
                    f"codex daemon exited early (exit={proc.returncode}); log tail:\n{tail}",
                    "codex_exited",
                )
            if sock.exists():
                log.info("codex daemon ready", {"operator": operator_id})
                return sock
            time.sleep(_DAEMON_READY_POLL_SEC)

        tail = self._tail_log(operator_id, op, 20)
        self.stop_daemon(operator_id)
        raise CodexError(
            f"codex daemon did not become ready in {_DAEMON_READY_TIMEOUT_SEC}s; log tail:\n{tail}",
            "codex_timeout",
        )

    def _tail_log(self, operator_id: str, op: Operator | None, lines: int = 20) -> str:
        p = self.log_path(operator_id, op)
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
            op = self._op_refs.pop(operator_id, None)
        if proc is None:
            return False
        log.info("stopping codex daemon", {"operator": operator_id})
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
            self.socket_path(operator_id, op).unlink()
        except OSError:
            pass
        return True

    def _kill_stale_daemons(self, operator_id: str, sock: Path) -> None:
        """Kill codex daemons still listening on this operator's socket path.

        Daemons that survive a Server restart (``_procs`` is empty then) can
        keep their unlinked socket inode bound. Match by the exact command
        line (the socket path is a literal ``--listen unix://PATH`` argument,
        unlike an earlier draft where it lived only in an env var and
        couldn't be matched this way) and signal them; the Server runs as
        root so it can signal processes inside any operator's bwrap tree.
        """
        try:
            out = subprocess.run(
                ["pgrep", "-f", f"app-server --listen unix://{sock}"],
                capture_output=True,
                text=True,
                timeout=5,
            )
        except (OSError, subprocess.SubprocessError):
            return
        if out.returncode != 0 or not out.stdout.strip():
            return
        for pid_str in out.stdout.split():
            try:
                pid = int(pid_str)
            except ValueError:
                continue
            if pid == os.getpid():
                continue
            try:
                os.kill(pid, signal.SIGTERM)
                log.info("killed stale codex daemon", {"operator": operator_id, "pid": pid})
            except (OSError, ProcessLookupError):
                pass

    def stop_all(self) -> int:
        stopped = 0
        for operator_id in list(self._procs.keys()):
            if self.stop_daemon(operator_id):
                stopped += 1
        return stopped

    def status(self, only_operator_id: str | None = None) -> dict[str, Any]:
        """Shape matches ``CcMgrHost.status()`` so resources.py can treat both hosts alike."""
        if not self.enabled:
            return {"enabled": False, "reason": "disabled-or-missing-binary", "daemons": []}
        daemons = []
        with self._lock:
            for operator_id, proc in sorted(self._procs.items()):
                if only_operator_id is not None and operator_id != only_operator_id:
                    continue
                daemons.append(
                    {
                        "operator": operator_id,
                        "pid": proc.pid,
                        "alive": proc.poll() is None,
                        "socket": str(self.socket_path(operator_id, self._op_refs.get(operator_id))),
                    }
                )
        return {"enabled": True, "daemons": daemons}

    # ------------------------------------------------------------------ #
    # WebSocket bridge
    # ------------------------------------------------------------------ #

    async def bridge_websocket(self, websocket: WebSocket, operator: Operator) -> None:
        """Relay JSON-RPC messages between a client WebSocket and the
        operator's codex app-server control socket.

        Codex's control socket is itself a WebSocket server (HTTP Upgrade +
        RFC 6455 frames — confirmed by direct probe, see module docstring),
        not a raw NDJSON byte stream like cc-mgr's. So this bridge terminates
        *two* independent WebSocket connections and relays message payloads
        between them, rather than forwarding raw bytes: it is a WS *client*
        towards codex (via ``websockets.asyncio.client.unix_connect``, a
        pre-existing transitive dependency of ``uvicorn[standard]`` — not a
        new pip dependency) and a WS *server* towards the desktop (handled by
        Starlette already).

        Not needed here (unlike cc-mgr): a ``canUseTool`` reverse-RPC channel
        (codex's approvals live inside its own JSON-RPC), and a token-quota
        send-gate (codex's billing model isn't decided yet — see the
        handoff report; the method names to gate on aren't known, so this
        does not guess at them).
        """
        from websockets.asyncio.client import unix_connect
        from websockets.exceptions import ConnectionClosed

        from awb_node.secret_filter import collect_secret_values, redact_json_line

        await websocket.accept()
        sock = self.ensure_daemon(operator)

        try:
            # compression=None 是必须的，不是调优。websockets 客户端默认在握手里
            # 提议 permessage-deflate 扩展，而 codex 的 WS server 不接受这个扩展 ——
            # 它既不回 101 也不回错误，直接把连接关掉，客户端只看到
            # "did not receive a valid HTTP response"。实测：同一个 socket 手写
            # 不带扩展的 Upgrade 报文会正常回 101 Switching Protocols。
            inner = await unix_connect(str(sock), uri="ws://localhost/", compression=None)
        except Exception as e:  # noqa: BLE001 — surfaced as CodexError; caller (app.py) closes the WS
            raise CodexError(f"failed to connect to codex control socket: {e}", "codex_socket_unavailable") from e

        async def send_text_upstream(text: str) -> None:
            """把一行入站文本转给 codex，thread/start|resume 先校验工作目录。

            越界就回一条 JSON-RPC error 给桌面并**不**转发。直接断连的话桌面
            只看到 socket 掉线，排查时看不出是路径的问题。
            """
            try:
                frame = json.loads(text)
            except (ValueError, TypeError):
                await inner.send(text)
                return
            if not isinstance(frame, dict):
                await inner.send(text)
                return
            try:
                check_workdir_frame(frame, operator.personal_root)
            except CodexError as error:
                request_id = frame.get("id")
                if request_id is None:
                    raise
                await websocket.send_text(
                    json.dumps(
                        {
                            "id": request_id,
                            "error": {"code": -32602, "message": str(error), "data": {"code": error.code}},
                        },
                        ensure_ascii=False,
                    )
                )
                return
            await inner.send(text)

        async def ws_to_socket() -> None:
            try:
                while True:
                    message = await websocket.receive()
                    kind = message.get("type")
                    if kind == "websocket.disconnect":
                        break
                    if kind == "websocket.receive" and message.get("text") is not None:
                        await send_text_upstream(message["text"])
                    elif message.get("bytes") is not None:
                        await inner.send(message["bytes"])
            except (asyncio.CancelledError, ConnectionError, OSError, ConnectionClosed):
                pass
            finally:
                try:
                    await inner.close()
                except Exception:
                    pass

        async def socket_to_ws() -> None:
            secrets = collect_secret_values()
            try:
                async for raw in inner:
                    if isinstance(raw, (bytes, bytearray)):
                        # 二进制帧原样转发——redact_json_line 只认文本 JSON,
                        # 结构化脱敏用不上;codex 协议目前也不预期走二进制帧。
                        await websocket.send_bytes(bytes(raw))
                    else:
                        await websocket.send_text(redact_json_line(raw, secrets))
            except (asyncio.CancelledError, ConnectionError, OSError, ConnectionClosed):
                pass
            finally:
                try:
                    await websocket.close()
                except Exception:
                    pass

        try:
            await asyncio.gather(ws_to_socket(), socket_to_ws())
        except asyncio.CancelledError:
            pass
        finally:
            try:
                await inner.close()
            except Exception:
                pass
