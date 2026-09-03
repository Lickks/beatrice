"""Unit tests for the per-operator SSH helper client (sshhelper.py)."""

from __future__ import annotations

import json
import os
import socket
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

pytestmark = pytest.mark.skipif(os.name == "nt", reason="SSH helper daemon uses AF_UNIX")

from awb_server.core.config import Settings
from awb_server.tools.sshhelper import SshHelperError, SshHelperHost


def _operator(tmp_path: Path) -> SimpleNamespace:
    root = tmp_path / "operators" / "brady"
    (root / "home").mkdir(parents=True)
    return SimpleNamespace(
        id="brady",
        name="brady",
        personal_root=str(root),
        home_dir=str(root / "home"),
        unix_user="awb_brady",
        unix_uid=30003,
        unix_gid=30003,
    )


class _FakeDaemon:
    """Accepts one NDJSON request per connection and replies with `reply`."""

    def __init__(self, sock_path: Path, reply: dict) -> None:
        self.requests: list[dict] = []
        self._reply = reply
        self._server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._server.bind(str(sock_path))
        self._server.listen(4)
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while True:
            try:
                conn, _ = self._server.accept()
            except OSError:
                return
            with conn:
                buf = b""
                while b"\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    buf += chunk
                if not buf:
                    continue
                req = json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
                self.requests.append(req)
                reply = {"id": req.get("id"), **self._reply}
                conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))

    def close(self) -> None:
        self._server.close()


def _helper_against(tmp_path: Path, reply: dict, monkeypatch):
    op = _operator(tmp_path)
    sock_path = tmp_path / "helper.sock"
    daemon = _FakeDaemon(sock_path, reply)
    helper = SshHelperHost(Settings())
    monkeypatch.setattr(helper, "ensure", lambda _op: sock_path)
    return helper, op, daemon


def test_env_never_carries_model_credentials(tmp_path: Path, monkeypatch) -> None:
    """The helper talks to customer machines; it must hold no model creds."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-should-not-propagate")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "http://gateway")
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-should-not-propagate")
    monkeypatch.setenv("AWB_ADMIN_TOKEN", "admin-should-not-propagate")
    monkeypatch.setenv("AWB_OAUTH_REFRESH_SECRET", "refresh-should-not-propagate")
    monkeypatch.setenv("PATH", "/usr/bin:/bin")

    op = _operator(tmp_path)
    env = SshHelperHost(Settings())._build_env(op)

    assert not [k for k in env if k.startswith("ANTHROPIC_")]
    assert not [k for k in env if k.startswith("CLAUDE_")]
    assert not [k for k in env if k.startswith("AWB_")]
    assert env["HOME"] == op.home_dir
    assert env["USER"] == "awb_brady"
    assert env["TMPDIR"] == str(Path(op.home_dir) / "tmp")
    assert env["PATH"] == "/usr/bin:/bin"


def test_socket_lives_under_the_operator_state_tree(tmp_path: Path) -> None:
    """Root-owned shared dirs would break the non-root daemon's bind."""
    op = _operator(tmp_path)
    sock = SshHelperHost(Settings()).socket_path(op)
    assert sock == Path(op.home_dir).parent / "state" / "ssh" / "helper.sock"


def test_spawn_binds_bundle_and_socket_dir(tmp_path: Path, monkeypatch) -> None:
    """Helper sandbox must see beatrice-ssh.cjs and state/ssh, not the agent tree."""
    from awb_server.tools import sshhelper as sshhelper_mod

    op = _operator(tmp_path)
    bundle = tmp_path / "beatrice-ssh.cjs"
    bundle.write_text("// bundle", encoding="utf-8")
    helper = SshHelperHost(Settings(), bundle=bundle)
    captured: dict = {}

    class _Alive:
        def poll(self):
            return None

    def _fake_spawn(_settings, _op, cmd, **kwargs):
        captured["cmd"] = cmd
        captured["kwargs"] = kwargs
        return _Alive()

    monkeypatch.setattr(sshhelper_mod, "spawn_as_operator", _fake_spawn)
    monkeypatch.setattr(sshhelper_mod, "ensure_os_tree", lambda *_a, **_k: None)
    monkeypatch.setattr(helper, "_socket_alive", lambda _sock: True)

    sock = helper._spawn(op, helper.socket_path(op))
    assert sock == helper.socket_path(op)
    assert captured["kwargs"]["include_agent_tools"] is False
    assert captured["kwargs"]["extra_ro_binds"] == [str(bundle.parent), str(bundle)]
    assert captured["kwargs"]["extra_binds"] == [str(helper.socket_path(op).parent)]
    assert captured["cmd"][1] == str(bundle)
    assert helper.log_path(op).is_file()


def test_spawn_chowns_helper_log_to_operator(tmp_path: Path, monkeypatch) -> None:
    """A root-owned helper.log would fail the B7 permission check."""
    from awb_server.tools import sshhelper as sshhelper_mod

    op = _operator(tmp_path)
    bundle = tmp_path / "beatrice-ssh.cjs"
    bundle.write_text("// bundle", encoding="utf-8")
    helper = SshHelperHost(Settings(), bundle=bundle)
    chowned: list[tuple] = []

    class _Alive:
        def poll(self):
            return None

    monkeypatch.setattr(sshhelper_mod, "spawn_as_operator", lambda *_a, **_k: _Alive())
    monkeypatch.setattr(sshhelper_mod, "ensure_os_tree", lambda *_a, **_k: None)
    monkeypatch.setattr(helper, "_socket_alive", lambda _sock: True)

    def _chown(path, *, uid, gid, mode=None):
        chowned.append((Path(path), uid, gid, mode))

    monkeypatch.setattr("awb_server.workspace.fs.chown_path_to_operator", _chown)

    helper._spawn(op, helper.socket_path(op))
    log_file = helper.log_path(op)
    assert any(path == log_file and uid == op.unix_uid and gid == op.unix_gid for path, uid, gid, _mode in chowned)


def test_call_round_trips_ndjson(tmp_path: Path, monkeypatch) -> None:
    helper, op, daemon = _helper_against(
        tmp_path, {"ok": True, "data": {"version": "0.0.1", "connections": 2}}, monkeypatch
    )
    try:
        data = helper.call(op, "ping", {})
        assert data == {"version": "0.0.1", "connections": 2}
        assert daemon.requests[0]["op"] == "ping"
    finally:
        daemon.close()


def test_call_forwards_args(tmp_path: Path, monkeypatch) -> None:
    helper, op, daemon = _helper_against(tmp_path, {"ok": True, "data": {}}, monkeypatch)
    try:
        helper.call(op, "release", {"host": "web-1"})
        assert daemon.requests[0]["args"] == {"host": "web-1"}
    finally:
        daemon.close()


def test_call_maps_daemon_error_codes(tmp_path: Path, monkeypatch) -> None:
    """Daemon codes are SCREAMING_CASE; RPC callers expect lower_snake."""
    helper, op, daemon = _helper_against(
        tmp_path,
        {"ok": False, "code": "SSH_AUTH_FAILED", "message": "bad key"},
        monkeypatch,
    )
    try:
        with pytest.raises(SshHelperError) as excinfo:
            helper.call(op, "probe", {})
        assert excinfo.value.code == "ssh_auth_failed"
        assert excinfo.value.message == "bad key"
    finally:
        daemon.close()


def test_call_surfaces_unreachable_helper(tmp_path: Path, monkeypatch) -> None:
    op = _operator(tmp_path)
    helper = SshHelperHost(Settings())
    monkeypatch.setattr(helper, "ensure", lambda _op: tmp_path / "missing.sock")

    with pytest.raises(SshHelperError) as excinfo:
        helper.call(op, "ping", {})
    assert excinfo.value.code == "ssh_helper_unreachable"
