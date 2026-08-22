"""Unit tests for the beatrice_ssh per-operator host inventory (fs layer)."""

from __future__ import annotations

from pathlib import Path

import pytest

import awb_server.fs as fsmod
from awb_server.fs import (
    FsError,
    _ssh_secret_path,
    add_ssh_host,
    get_ssh_host_secret,
    list_ssh_hosts,
    probe_ssh_host,
    remove_ssh_host,
    update_ssh_host,
)


def _ssh_dir(tmp_path: Path) -> Path:
    d = tmp_path / "home" / ".ssh"
    d.mkdir(parents=True)
    return d


def test_writes_set_operator_ownership_at_creation(tmp_path: Path, monkeypatch) -> None:
    d = _ssh_dir(tmp_path)
    touched: list[tuple[Path, int | None, int | None, int | None]] = []

    def capture(path: Path, *, uid: int | None, gid: int | None, mode: int | None = None) -> None:
        touched.append((Path(path), uid, gid, mode))

    monkeypatch.setattr(fsmod, "chown_path_to_operator", capture)
    add_ssh_host(
        d,
        id="web-1",
        host="10.0.0.1",
        port=22,
        user="deploy",
        auth="key",
        secret="KEY",
        uid=30003,
        gid=30003,
    )

    assert (_ssh_secret_path(d, "web-1"), 30003, 30003, 0o600) in touched
    assert (d / "hosts.json", 30003, 30003, 0o600) in touched
    assert (d / "keys", 30003, 30003, 0o700) in touched


def test_read_paths_do_not_modify_ownership(tmp_path: Path, monkeypatch) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="key", secret="KEY")

    def fail(*_args, **_kwargs) -> None:
        raise AssertionError("read path must not chown")

    monkeypatch.setattr(fsmod, "chown_path_to_operator", fail)
    assert list_ssh_hosts(d)[0]["id"] == "web-1"
    assert get_ssh_host_secret(d, id="web-1")["secret"] == "KEY"


def test_list_empty_when_no_inventory(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    assert list_ssh_hosts(d) == []


def test_add_key_list_update_remove(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="web-1", host="10.0.0.1", port=22,
        user="deploy", auth="key", secret="KEYDATA",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["id"] == "web-1"
    assert hosts[0]["host"] == "10.0.0.1"
    assert hosts[0]["auth"] == "key"
    # key material must never be exposed via list
    assert "KEYDATA" not in str(hosts)
    assert _ssh_secret_path(d, "web-1").read_text(encoding="utf-8") == "KEYDATA"

    update_ssh_host(
        d, id="web-1", host="10.0.0.9", port=2222,
        user="root", auth="key", secret="",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["host"] == "10.0.0.9"
    assert hosts[0]["port"] == 2222

    remove_ssh_host(d, id="web-1")
    assert list_ssh_hosts(d) == []
    assert not _ssh_secret_path(d, "web-1").exists()


def test_get_ssh_host_secret_returns_plaintext(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="web-1", host="h", port=22, user="u", auth="password", secret="P@ss")
    detail = get_ssh_host_secret(d, id="web-1")
    assert detail["secret"] == "P@ss"
    assert detail["auth"] == "password"
    assert "P@ss" not in str(list_ssh_hosts(d))


def test_add_password_stores_secret_not_in_list(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="db", host="10.0.0.5", port=22,
        user="ops", auth="password", secret="P@ssw0rd",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["auth"] == "password"
    assert "P@ssw0rd" not in str(hosts)
    assert _ssh_secret_path(d, "db").read_text(encoding="utf-8") == "P@ssw0rd"


def test_update_can_rename_alias(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="旧名", host="h", port=22, user="u", auth="key", secret="KEY")
    update_ssh_host(d, id="旧名", host="h", port=22, user="u", auth="key", secret="", new_id="新名")
    hosts = list_ssh_hosts(d)
    assert hosts[0]["id"] == "新名"
    assert _ssh_secret_path(d, "新名").read_text(encoding="utf-8") == "KEY"
    assert not _ssh_secret_path(d, "旧名").exists()


def test_update_can_switch_auth_and_secret(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="a", host="h", port=22, user="u", auth="key", secret="KEY",
    )
    # switch to password (with new secret)
    update_ssh_host(d, id="a", host="h", port=22, user="u", auth="password", secret="PW")
    assert _ssh_secret_path(d, "a").read_text(encoding="utf-8") == "PW"
    hosts = list_ssh_hosts(d)
    assert hosts[0]["auth"] == "password"
    assert "PW" not in str(hosts)


def test_duplicate_and_missing(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        update_ssh_host(d, id="nope", host="h", port=22, user="u", auth="key", secret="")
    with pytest.raises(FsError):
        remove_ssh_host(d, id="nope")


def test_chinese_alias_is_allowed(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(d, id="业务机", host="10.0.0.1", port=22, user="deploy", auth="key", secret="KEY")
    hosts = list_ssh_hosts(d)
    assert hosts[0]["id"] == "业务机"
    secret_files = list((d / "keys").iterdir())
    assert len(secret_files) == 1
    assert secret_files[0].name.startswith("id-")
    assert secret_files[0].read_text(encoding="utf-8") == "KEY"


def test_validation(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    with pytest.raises(FsError):
        add_ssh_host(d, id="bad id!", host="h", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="", port=22, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=22, user="u", auth="key", secret="")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=70000, user="u", auth="key", secret="k")
    with pytest.raises(FsError):
        add_ssh_host(d, id="a", host="h", port=22, user="u", auth="password", secret="")


def test_probe_requires_secret(tmp_path: Path) -> None:
    with pytest.raises(FsError):
        probe_ssh_host(host="10.0.0.1", port=22, user="deploy", auth="key", secret="")


def _run_probe_capturing(tmp_path: Path, monkeypatch, **extra) -> dict:
    """Run probe_ssh_host with the node bundle stubbed; return subprocess kwargs."""
    bundle = tmp_path / "beatrice-ssh.cjs"
    bundle.write_text("// stub", encoding="utf-8")
    monkeypatch.setattr(fsmod, "SSH_PROBE_BUNDLE", bundle)
    captured: dict = {}

    class _Proc:
        stdout = '{"ok": true}'
        stderr = ""

    def fake_run(_argv, **kwargs):
        captured.update(kwargs)
        return _Proc()

    monkeypatch.setattr(fsmod.subprocess, "run", fake_run)
    probe_ssh_host(
        host="10.0.0.1",
        port=22,
        user="deploy",
        auth="key",
        secret="KEY",
        home=tmp_path / "home",
        **extra,
    )
    return captured


def test_probe_runs_as_operator(tmp_path: Path, monkeypatch) -> None:
    """The TOFU known_hosts.json the probe writes must belong to the operator."""
    captured = _run_probe_capturing(tmp_path, monkeypatch, uid=30003, gid=30003)
    preexec = captured.get("preexec_fn")
    assert preexec is not None

    calls: list[tuple[str, int]] = []
    monkeypatch.setattr(fsmod.os, "setgid", lambda g: calls.append(("setgid", g)))
    monkeypatch.setattr(fsmod.os, "setgroups", lambda gs: calls.append(("setgroups", gs[0])))
    monkeypatch.setattr(fsmod.os, "setuid", lambda u: calls.append(("setuid", u)))
    preexec()

    assert ("setgid", 30003) in calls
    assert ("setuid", 30003) in calls
    assert calls.index(("setgid", 30003)) < calls.index(("setuid", 30003))


def test_probe_without_operator_keeps_server_identity(tmp_path: Path, monkeypatch) -> None:
    captured = _run_probe_capturing(tmp_path, monkeypatch)
    assert captured.get("preexec_fn") is None
