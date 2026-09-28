#!/usr/bin/env python3
"""``unix_socket_alive`` 的重试语义:daemon 事件循环偶尔忙一下不该被判成
「没在跑」——那会让 ``ensure_daemon`` SIGTERM 掉整个 operator 共享的 daemon,
牵连杀掉所有其它活着的会话(会话数到上限时新建会话反而把别的会话/自己
断开的根因之一,见 ccmgr.py / codex_host.py 的 ``_daemon_socket_alive``)。
"""

from __future__ import annotations

import socket as socket_mod
import sys
import tempfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
_SHARED = str(_SERVER / "shared")
if _SHARED not in sys.path:
    sys.path.insert(0, _SHARED)

from awb_common import daemon_probe  # noqa: E402
from awb_common.daemon_probe import unix_socket_alive  # noqa: E402


def test_missing_socket_file_is_not_alive_and_does_not_retry(monkeypatch) -> None:
    """socket 文件都不存在时直接判死,不浪费重试预算(真死的判定不能被拖慢)。"""
    sleeps: list[float] = []
    monkeypatch.setattr(daemon_probe.time, "sleep", lambda s: sleeps.append(s))
    with tempfile.TemporaryDirectory() as td:
        missing = Path(td) / "nope.sock"
        assert unix_socket_alive(missing) is False
    assert sleeps == []


def test_real_listening_socket_is_alive_on_first_try() -> None:
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        server = socket_mod.socket(socket_mod.AF_UNIX, socket_mod.SOCK_STREAM)
        server.bind(str(sock_path))
        server.listen(1)
        try:
            assert unix_socket_alive(sock_path) is True
        finally:
            server.close()


def test_dead_socket_file_with_nothing_listening_is_not_alive() -> None:
    """文件残留但没有监听者(daemon 真的死了):重试几次后仍判死,不误报活。"""
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        sock_path.write_text("", encoding="utf-8")  # 残留文件,没人监听
        assert unix_socket_alive(sock_path, attempts=2, backoff=0.01) is False


def test_transient_connect_failure_is_retried_instead_of_declared_dead(monkeypatch) -> None:
    """探活第一次没接上、第二次接上了——daemon 只是暂时忙,不是真的死了。

    这正是「新建会话时腾位/回收另一条会话」期间 daemon 事件循环偶尔慢一拍的
    模型:旧实现只探一次,这一次超时就直接判死,进而 SIGTERM 掉共享 daemon,
    连累杀掉所有其它活着的会话。
    """
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        server = socket_mod.socket(socket_mod.AF_UNIX, socket_mod.SOCK_STREAM)
        server.bind(str(sock_path))
        server.listen(1)
        try:
            real_socket_cls = daemon_probe.socket.socket
            calls: list[int] = []

            class FlakyFirstAttempt:
                """第一次 connect 之外的调用全部原样转发给真实 socket。"""

                def __init__(self, *args, **kwargs):
                    self._real = real_socket_cls(*args, **kwargs)

                def settimeout(self, *a, **k):
                    return self._real.settimeout(*a, **k)

                def connect(self, address):
                    calls.append(1)
                    if len(calls) == 1:
                        raise OSError("simulated transient timeout")
                    return self._real.connect(address)

                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    self._real.close()
                    return False

            monkeypatch.setattr(daemon_probe.socket, "socket", FlakyFirstAttempt)
            monkeypatch.setattr(daemon_probe.time, "sleep", lambda _s: None)

            assert unix_socket_alive(sock_path, attempts=3, backoff=0.01) is True
            assert len(calls) == 2, "应该在第二次重试时探活成功,不是第一次就判死"
        finally:
            server.close()


def main() -> int:
    test_missing_socket_file_is_not_alive_and_does_not_retry(_NullMonkeypatch())
    test_real_listening_socket_is_alive_on_first_try()
    test_dead_socket_file_with_nothing_listening_is_not_alive()
    print("DAEMON_PROBE_OK")
    return 0


class _NullMonkeypatch:
    def setattr(self, *_a, **_k):
        pass


if __name__ == "__main__":
    raise SystemExit(main())
