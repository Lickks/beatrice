#!/usr/bin/env python3
"""Unit tests for codex app-server hosting (no daemon spawn when unavailable)."""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path
from typing import Any

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.session import codex_host  # noqa: E402
from awb_node.session.codex_host import CodexError, CodexHost  # noqa: E402
from awb_common.config import Settings  # noqa: E402
from awb_common.store import Operator  # noqa: E402


def make_host(data_dir: Path) -> CodexHost:
    return CodexHost(Settings(data_dir=data_dir))


def make_operator(**kwargs) -> Operator:
    defaults = dict(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root="/data/operators/alice",
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        unix_user="awb_alice",
        unix_uid=30001,
        unix_gid=30001,
        home_dir="/data/operators/alice/home",
        credential_mode="inherit",
        lifecycle="active",
        created_unix=True,
    )
    defaults.update(kwargs)
    return Operator(**defaults)


def test_disabled_when_binary_missing(monkeypatch) -> None:
    monkeypatch.setenv("AWB_CODEX_BIN", "/no/such/codex-binary-anywhere")
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        assert host.enabled is False
        assert host.status()["enabled"] is False


def test_enabled_when_binary_present_and_unix_sockets(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        binary = Path(td) / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        binary.chmod(0o755)
        monkeypatch.setenv("AWB_CODEX_BIN", str(binary))
        host = make_host(Path(td))
        if os.name == "posix":
            assert host.enabled is True
        else:
            assert host.enabled is False


def test_disabled_via_explicit_override(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        binary = Path(td) / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        binary.chmod(0o755)
        monkeypatch.setenv("AWB_CODEX_BIN", str(binary))
        monkeypatch.setenv("AWB_CODEX_ENABLED", "0")
        host = make_host(Path(td))
        assert host.enabled is False


# ---------------------------------------------------------------------------
# 验收硬指标 #1:socket 路径按 operator 隔离,且都在各自 personal_root 下。
# ---------------------------------------------------------------------------


def test_socket_path_isolated_per_operator_under_personal_root() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        alice = make_operator(
            id="op_alice",
            name="alice",
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        bob = make_operator(
            id="op_bob",
            name="bob",
            personal_root=str(root / "operators" / "bob"),
            home_dir=str(root / "operators" / "bob" / "home"),
        )

        alice_sock = host.socket_path(alice.id, alice)
        bob_sock = host.socket_path(bob.id, bob)

        assert alice_sock != bob_sock
        assert str(alice_sock).startswith(str(Path(alice.personal_root)) + os.sep)
        assert str(bob_sock).startswith(str(Path(bob.personal_root)) + os.sep)
        # 两个 operator 各自的路径互不包含对方的 personal_root。
        assert str(bob.personal_root) not in str(alice_sock)
        assert str(alice.personal_root) not in str(bob_sock)


def test_socket_path_legacy_lookup_without_operator_still_differs_by_id() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        assert host.socket_path("alice") != host.socket_path("bob")


# ---------------------------------------------------------------------------
# 验收硬指标 #2:判活用 socket connect,不查进程表。
# ---------------------------------------------------------------------------


def test_daemon_running_uses_live_socket_not_proc_table() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        sock = host.socket_path(op.id, op)
        sock.parent.mkdir(parents=True)
        sock.write_text("", encoding="utf-8")  # 占位文件,不是真 socket

        # 关键:_procs / _op_refs(本进程内的"进程表")对这个 operator 完全没有
        # 记录 —— 模拟 Server 刚重启、内存态是空的场景。
        assert host._procs == {}
        assert host._op_refs == {}

        host._daemon_socket_alive = lambda path: path == sock  # type: ignore[method-assign]
        assert host._daemon_running(op.id, op) is True
        # 判活过程没有往进程表里写任何东西,证明判断没有依赖它。
        assert host._procs == {}


def test_ensure_daemon_reuses_live_socket_without_respawn() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        binary = root / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        os.environ["AWB_CODEX_BIN"] = str(binary)
        try:
            host = make_host(root)
            op = make_operator(
                personal_root=str(root / "operators" / "alice"),
                home_dir=str(root / "operators" / "alice" / "home"),
            )
            sock = host.socket_path(op.id, op)
            calls: list[str] = []
            host._daemon_socket_alive = lambda path: path == sock  # type: ignore[method-assign]
            host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
            host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
                f"kill:{operator_id}"
            )
            host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or path  # type: ignore[method-assign]

            assert host.ensure_daemon(op) == sock
            assert calls == []
        finally:
            os.environ.pop("AWB_CODEX_BIN", None)


def test_ensure_daemon_kills_stale_when_socket_dead() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        binary = root / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        os.environ["AWB_CODEX_BIN"] = str(binary)
        try:
            host = make_host(root)
            op = make_operator(
                personal_root=str(root / "operators" / "alice"),
                home_dir=str(root / "operators" / "alice" / "home"),
            )
            sock = host.socket_path(op.id, op)
            calls: list[str] = []
            host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
            host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
            host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
                f"kill:{operator_id}"
            )
            host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or path  # type: ignore[method-assign]

            assert host.ensure_daemon(op) == sock
            assert calls == [f"stop:{op.id}", f"kill:{op.id}", "spawn"]
        finally:
            os.environ.pop("AWB_CODEX_BIN", None)


def test_ensure_daemon_raises_when_disabled(monkeypatch) -> None:
    monkeypatch.setenv("AWB_CODEX_BIN", "/no/such/codex-binary-anywhere")
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        try:
            host.ensure_daemon("alice")
        except CodexError as e:
            assert e.code == "codex_disabled"
        else:
            raise AssertionError("expected codex_disabled")


# ---------------------------------------------------------------------------
# 验收硬指标 #3:codex 凭证「配了但没传进去」的静默失败会被测出来。
#
# CODEX_HOME / XDT_CODEX_API_KEY 都不在 Settings().isolation_env_allowlist 里
# (契约 §2:不许塞进 isolation_env_anthropic_prefix 那条分支,也不新增
# OPENAI_* 前缀放行)。这两个 key 完全靠 build_child_env 的 extra= 参数直接
# 注入穿透允许列表——如果未来有人图省事把注入方式改成"指望允许列表兜底"
# (比如手滑只 os.environ[...] = ... 而没走 extra=),这条断言会因为 key
# 从结果里消失而变红。
# ---------------------------------------------------------------------------


def test_daemon_env_uses_per_operator_codex_home_not_ambient_server_env(monkeypatch) -> None:
    """CODEX_HOME / XDT_CODEX_API_KEY 现在也在 Settings().isolation_env_allowlist
    里(config.py 已按契约 §2 加过),但那只会原样放行"跟 Server 进程自己同名
    的环境变量值"——不处理的话,每个 operator 的子进程会全部拿到 Server 进程
    自己的(或者根本没设 / 设错的)那一份 CODEX_HOME,而不是各自 personal_root
    下的正确路径。真正保证"这个值必须是这个 operator 自己的"的是
    build_child_env 的 extra= 参数(在允许列表拷贝之后执行,一定覆盖)。

    这条断言故意在宿主环境里塞一个明显错误的值,证明最终吐出来的不是那个
    错的、而是这个 operator 自己算出来的那份——如果未来有人图省事把注入方式
    改成"指望允许列表兜底"而删掉 extra=,这里就会读到错误的宿主值,断言变红。
    """
    monkeypatch.setenv("CODEX_HOME", "/not-the-right-codex-home")
    monkeypatch.setenv("XDT_CODEX_API_KEY", "not-the-sentinel-value")
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )

        env = host._build_daemon_env(op, op.id)

        assert env["CODEX_HOME"] == str(codex_host.codex_home_dir(op.personal_root))
        assert env["CODEX_HOME"] != "/not-the-right-codex-home"
        assert env["XDT_CODEX_API_KEY"] == codex_host.XDT_CODEX_API_KEY_SENTINEL
        assert env["XDT_CODEX_API_KEY"] != "not-the-sentinel-value"
        # 身份戳同 ccmgr 一样必须打上,不能沿用 supervisor 的 HOME/USER。
        assert env["USER"] == "awb_alice"


def test_daemon_env_omits_gateway_sentinel_in_subscription_mode(monkeypatch) -> None:
    from awb_common.engine import engine_auth

    monkeypatch.setattr(engine_auth, "get_mode", lambda: engine_auth.MODE_SUBSCRIPTION)
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        env = host._build_daemon_env(op, op.id)
        assert "XDT_CODEX_API_KEY" not in env
        assert env["CODEX_HOME"] == str(codex_host.codex_home_dir(op.personal_root))


def test_daemon_env_requires_operator_identity() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        env = host._build_daemon_env(None, "alice")
        assert env["USER"].startswith("awb_")


def test_codex_home_dir_layout() -> None:
    root = Path("/data/operators/alice")
    expected = root / "home" / ".xdt-server" / "v1" / "codex-home"
    assert codex_host.codex_home_dir(root) == expected


def test_websocket_bridge_relays_and_redacts_over_real_unix_websocket() -> None:
    """End-to-end over a real ``websockets`` unix-socket server: proves the
    inner WS *client* handshake (the corrected design — codex's control
    socket speaks RFC 6455, not raw NDJSON, see codex_host.py docstring)
    actually works, not just that some mock was called correctly."""
    import asyncio

    import awb_node.secret_filter as secret_filter_mod
    from websockets.asyncio.server import unix_serve

    # collect_secret_values() 只认真实凭证来源(SECRET_ENV_KEYS / engine_auth
    # 的 oauth token),测试用的假 secret 字符串不会被它自然发现——直接换成
    # 一个返回这个假 secret 的假实现,只测"发现了 secret 之后是不是真的整行
    # 结构化脱敏了",不测发现机制本身(那是 secret_filter.py 自己的测试范围)。
    secret = "codex-secret-token-value-123"
    original_collect = secret_filter_mod.collect_secret_values
    secret_filter_mod.collect_secret_values = lambda *a, **k: (secret,)  # type: ignore[assignment]

    received_by_daemon: list[str] = []

    async def daemon_handler(conn) -> None:
        async for message in conn:
            received_by_daemon.append(message)
            await conn.send('{"id":1,"result":{"token":"%s"}}' % secret)

    class _OuterWebSocket:
        """``receive()`` hangs after the one message — a real desktop client
        stays connected waiting for more frames, it doesn't hang up right
        after sending. The test tears the bridge down itself (task.cancel())
        once it has observed the reply, instead of racing a synthetic
        disconnect against the daemon's in-flight response.
        """

        def __init__(self) -> None:
            self.messages = [{"type": "websocket.receive", "text": '{"id":1,"method":"initialize"}'}]
            self.sent: list[str] = []

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            if self.messages:
                return self.messages.pop(0)
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

        async def send_text(self, data: str) -> None:
            self.sent.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000) -> None:
            return None

    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]

                ws = _OuterWebSocket()
                task = asyncio.create_task(host.bridge_websocket(ws, make_operator()))
                try:
                    for _ in range(100):
                        if ws.sent:
                            break
                        await asyncio.sleep(0.05)
                finally:
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass

                assert received_by_daemon == ['{"id":1,"method":"initialize"}']
                assert len(ws.sent) == 1
                assert secret not in ws.sent[0]
                assert "[redacted]" in ws.sent[0]

    try:
        asyncio.run(scenario())
    finally:
        secret_filter_mod.collect_secret_values = original_collect


def test_websocket_bridge_raises_codex_error_when_socket_missing() -> None:
    import asyncio

    class _OuterWebSocket:
        async def accept(self) -> None:
            return None

        async def close(self, code: int = 1000) -> None:
            return None

    async def scenario() -> None:
        host = CodexHost.__new__(CodexHost)
        host.ensure_daemon = lambda operator: Path("/no/such/codex-control.sock")  # type: ignore[method-assign]
        try:
            await host.bridge_websocket(_OuterWebSocket(), make_operator())
        except CodexError as e:
            assert e.code == "codex_socket_unavailable"
        else:
            raise AssertionError("expected CodexError")

    asyncio.run(scenario())


def main() -> int:
    test_disabled_when_binary_missing(_FakeMonkeypatch())
    test_socket_path_isolated_per_operator_under_personal_root()
    test_socket_path_legacy_lookup_without_operator_still_differs_by_id()
    test_daemon_running_uses_live_socket_not_proc_table()
    test_ensure_daemon_reuses_live_socket_without_respawn()
    test_ensure_daemon_kills_stale_when_socket_dead()
    test_daemon_env_uses_per_operator_codex_home_not_ambient_server_env(_FakeMonkeypatch())
    test_daemon_env_requires_operator_identity()
    test_codex_home_dir_layout()
    test_websocket_bridge_relays_and_redacts_over_real_unix_websocket()
    test_websocket_bridge_raises_codex_error_when_socket_missing()
    print("CODEX_HOST_OK")
    return 0


class _FakeMonkeypatch:
    """Minimal monkeypatch stand-in so ``main()`` can run outside pytest."""

    def setenv(self, key: str, value: str) -> None:
        os.environ[key] = value


if __name__ == "__main__":
    raise SystemExit(main())


def test_inner_ws_client_disables_permessage_deflate() -> None:
    """内层 WS 客户端必须显式 compression=None。

    这条是实测踩出来的：websockets 客户端默认在握手里提议 permessage-deflate，
    而 codex 的 WS server 不接受这个扩展——它既不回 101 也不回错误码，直接把
    连接关掉，客户端只看到 "did not receive a valid HTTP response"。表现是桥
    接受了外层连接后一声不响地断开，节点日志里只有一行 "connection open"。

    上面那条 unix_serve 端到端用例抓不到它：两端都是 websockets 库，deflate
    自己跟自己协商得通。所以这里直接断言参数本身。
    """
    import inspect

    from awb_node.session import codex_host as mod

    src = inspect.getsource(mod.CodexHost.bridge_websocket)
    assert "unix_connect(" in src
    assert "compression=None" in src, (
        "内层 unix_connect 必须传 compression=None，否则 codex 会拒握手"
    )


# ── 工作目录门禁（cwd 必须落在本 operator 的工作区根里）──────────────────────
#
# codex 只认绝对路径，虚拟路径会让它回
# `-32600 AbsolutePathBuf deserialized without a base path`（实测：桌面
# LAZY_CREATE_FAILED / thread/start failed，一条消息都发不出去）。真实路径由桌面侧
# resolveAwbWorkspacePath 解出——那边知道 awb:// / ssh:// 各自对应哪个工作区。桥这边
# 只管确认它没越界：不验等于让改过的客户端自己点名 cwd。


def test_workdir_accepts_path_inside_operator_workspaces() -> None:
    codex_host.assert_workdir_within_operator(
        "/data/operators/x", "/data/operators/x/workspaces/default"
    )
    codex_host.assert_workdir_within_operator(
        "/data/operators/x", "/data/operators/x/workspaces/proj/.cindy-worktrees/w1"
    )


def test_workdir_rejects_virtual_and_relative() -> None:
    """awb:// / ssh:// 这类虚拟路径必须在桥这里就被挡下,而不是漏到 codex 那边报天书。"""
    for bad in ("awb://default", "ssh://host/dir", "default", ""):
        try:
            codex_host.assert_workdir_within_operator("/data/operators/x", bad)
        except CodexError as e:
            assert e.code == "codex_workdir_unsupported", bad
        else:  # pragma: no cover
            raise AssertionError(f"应当拒绝: {bad!r}")


def test_workdir_rejects_escape() -> None:
    for bad in (
        "/etc",
        "/data/operators/other/workspaces/default",
        "/data/operators/x/home/.xdt-server",
        "/data/operators/x/workspaces/../home",
    ):
        try:
            codex_host.assert_workdir_within_operator("/data/operators/x", bad)
        except CodexError as e:
            assert e.code == "codex_workdir_escape", bad
        else:  # pragma: no cover
            raise AssertionError(f"应当拒绝越界: {bad!r}")


def test_check_frame_covers_cwd_and_workspace_roots() -> None:
    # 按字段验、不按方法白名单验:turn/start 也带 cwd + runtimeWorkspaceRoots,
    # thread/fork 也带。实测踩过「只覆盖 thread/start,turn/start 照样炸」。
    for method in ("thread/start", "thread/resume", "thread/fork", "turn/start"):
        ok: dict[str, Any] = {
            "id": 2,
            "method": method,
            "params": {
                "cwd": "/data/operators/x/workspaces/default",
                "runtimeWorkspaceRoots": ["/data/operators/x/workspaces/default"],
            },
        }
        assert codex_host.check_workdir_frame(ok, "/data/operators/x") is True

        # runtimeWorkspaceRoots 也要验 —— 只验 cwd 会留一条把别处目录挂进沙箱的口子
        bad: dict[str, Any] = {
            "id": 2,
            "method": method,
            "params": {
                "cwd": "/data/operators/x/workspaces/default",
                "runtimeWorkspaceRoots": ["/etc"],
            },
        }
        try:
            codex_host.check_workdir_frame(bad, "/data/operators/x")
        except CodexError as e:
            assert e.code == "codex_workdir_escape"
        else:  # pragma: no cover
            raise AssertionError("runtimeWorkspaceRoots 越界应当被拒")


def test_check_frame_leaves_pathless_frames_alone() -> None:
    """不带路径字段的帧仍是纯中继(不因为方法名而误判)。"""
    frame: dict[str, Any] = {"id": 3, "method": "turn/start", "params": {"threadId": "t"}}
    assert codex_host.check_workdir_frame(frame, "/data/operators/x") is False
    # 回给 codex 的 response 不带 method,也不该被当成请求验
    resp: dict[str, Any] = {"id": 4, "result": {"decision": "accept"}}
    assert codex_host.check_workdir_frame(resp, "/data/operators/x") is False


def test_check_frame_covers_skills_list_nested_cwd() -> None:
    """skills/list 的 cwds 与 perCwdExtraUserRoots[].cwd 也要验。"""
    frame: dict[str, Any] = {
        "id": 5,
        "method": "skills/list",
        "params": {
            "cwds": ["/data/operators/x/workspaces/a"],
            "perCwdExtraUserRoots": [{"cwd": "/etc", "extraUserRoots": []}],
        },
    }
    try:
        codex_host.check_workdir_frame(frame, "/data/operators/x")
    except CodexError as e:
        assert e.code == "codex_workdir_escape"
    else:  # pragma: no cover
        raise AssertionError("perCwdExtraUserRoots 里的越界 cwd 应当被拒")


def test_bridge_answers_bad_workdir_with_rpc_error_not_disconnect() -> None:
    """越界要回 JSON-RPC error，不能闷掉连接。

    直接断连的话桌面只看到 socket 掉线，日志里看不出是路径的问题——这正是
    这次排查花掉最多时间的那种失败形态。
    """
    import inspect

    src = inspect.getsource(CodexHost.bridge_websocket)
    assert "check_workdir_frame" in src, "桥必须接上工作目录门禁"
    assert "-32602" in src, "越界要回 JSON-RPC error 给桌面"
