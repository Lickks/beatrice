"""Unit tests for the beatrice_ssh per-operator host inventory (fs layer)."""

from __future__ import annotations

from pathlib import Path

import pytest

from awb_server.fs import (
    FsError,
    add_ssh_host,
    list_ssh_hosts,
    remove_ssh_host,
    update_ssh_host,
)


def _ssh_dir(tmp_path: Path) -> Path:
    d = tmp_path / "home" / ".ssh"
    d.mkdir(parents=True)
    return d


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
    assert (d / "keys" / "web-1").read_text(encoding="utf-8") == "KEYDATA"

    update_ssh_host(
        d, id="web-1", host="10.0.0.9", port=2222,
        user="root", auth="key", secret="",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["host"] == "10.0.0.9"
    assert hosts[0]["port"] == 2222

    remove_ssh_host(d, id="web-1")
    assert list_ssh_hosts(d) == []
    assert not (d / "keys" / "web-1").exists()


def test_add_password_stores_secret_not_in_list(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="db", host="10.0.0.5", port=22,
        user="ops", auth="password", secret="P@ssw0rd",
    )
    hosts = list_ssh_hosts(d)
    assert hosts[0]["auth"] == "password"
    assert "P@ssw0rd" not in str(hosts)
    assert (d / "keys" / "db").read_text(encoding="utf-8") == "P@ssw0rd"


def test_update_can_switch_auth_and_secret(tmp_path: Path) -> None:
    d = _ssh_dir(tmp_path)
    add_ssh_host(
        d, id="a", host="h", port=22, user="u", auth="key", secret="KEY",
    )
    # switch to password (with new secret)
    update_ssh_host(d, id="a", host="h", port=22, user="u", auth="password", secret="PW")
    assert (d / "keys" / "a").read_text(encoding="utf-8") == "PW"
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
