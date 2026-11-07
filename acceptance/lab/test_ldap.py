"""LDAP / AD 登录：A-06 ~ A-12。连的是测试 AD（默认 10.0.10.171，company.local，和 lab 平时连的是同一台）。

测试域账号（ACC_LDAP_USER，现用 administrator）要求：在 AD 里存在、启用，且 lab 上没有同名 Beatrice 账号、没被任何账号绑定。
绑定密码和测试域账号的密码走环境变量；缺了直接判失败，不 skip。
lab 自己平时开着 LDAP（marcus 绑了域账号走域登录）。用例把设置临时指向测试 AD，收尾放回原值；
接口读不出原来的绑定密码，所以要 ACC_LAB_LDAP_BIND_PASSWORD 把它带回去，缺了不改设置直接判失败，
免得收尾后 lab 的 LDAP 绑不上、marcus 登不进。
"""

from __future__ import annotations

import os
from typing import Any, Iterator

import pytest

from lab import Cp, acc_name, delete_operator

LDAP = {
    "enabled": True,
    "label": "acc-ldap",
    "host": os.environ.get("ACC_LDAP_HOST", "10.0.10.171"),
    "port": int(os.environ.get("ACC_LDAP_PORT", "389")),
    "tls": os.environ.get("ACC_LDAP_TLS", "none"),
    "bind_dn": os.environ.get("ACC_LDAP_BIND_DN", "Administrator@company.local"),
    "bind_password": os.environ.get("ACC_LDAP_BIND_PASSWORD", ""),
    "search_base": os.environ.get("ACC_LDAP_BASE", "DC=company,DC=local"),
    "username_attr": "sAMAccountName",
    "mail_attr": "mail",
    "filter": "(&(objectCategory=person)(objectClass=user))",
}
AD_USER = os.environ.get("ACC_LDAP_USER", "").lower()
AD_PASSWORD = os.environ.get("ACC_LDAP_USER_PASSWORD", "")
LAB_BIND_PASSWORD = os.environ.get("ACC_LAB_LDAP_BIND_PASSWORD", "")


@pytest.fixture
def ldap_on(cp: Cp) -> Iterator[dict[str, Any]]:
    """把 LDAP 指向测试 AD 并启用，收尾按原值放回（含 lab 原来的绑定密码）。"""
    missing = [k for k, v in (("ACC_LDAP_BIND_PASSWORD", LDAP["bind_password"]), ("ACC_LDAP_USER", AD_USER),
                              ("ACC_LDAP_USER_PASSWORD", AD_PASSWORD)) if not v]
    if missing:
        pytest.fail(f"没配测试 AD 凭据：{', '.join(missing)}")
    before = cp.must("admin_ldap_settings_get")
    if before["bind_password_configured"] and not LAB_BIND_PASSWORD:
        pytest.fail("lab 已配了 LDAP，没有 ACC_LAB_LDAP_BIND_PASSWORD 收尾放不回原绑定密码")
    cp.must("admin_ldap_settings_set", LDAP)
    try:
        yield LDAP
    finally:
        restore = {k: v for k, v in before.items() if k not in ("bind_password_configured", "tls_modes")}
        restore["bind_password"] = LAB_BIND_PASSWORD
        cp.must("admin_ldap_settings_set", restore)


def _entry(cp: Cp, name: str) -> dict[str, Any] | None:
    rows = cp.must("admin_ldap_directory", timeout=120)["entries"]
    return next((r for r in rows if r["ldap_username"] == name), None)


def _bind(cp: Cp, user_id: str, name: str | None) -> None:
    cp.must("admin_operator_ldap_bind", {"bindings": [{"user_id": user_id, "ldap_username": name}]})


@pytest.mark.case("A-06")
def test_connect_test_ad_and_list_directory(cp: Cp, ldap_on) -> None:
    tested = cp.must("admin_ldap_settings_test", LDAP, timeout=120)
    assert tested["ok"] and tested["user_count"] > 0
    view = cp.must("admin_ldap_settings_get")
    assert view["enabled"] and view["bind_password_configured"] and "bind_password" not in view
    entry = _entry(cp, AD_USER)
    assert entry is not None, f"目录里没有测试域账号 {AD_USER}"
    assert "department" in entry and "ou" in entry
    # 只列人：每个 AD 都有的内置组 Domain Users 不能出现
    names = {r["ldap_username"] for r in cp.must("admin_ldap_directory", timeout=120)["entries"]}
    assert "domain users" not in names, "目录里混进了 AD 组"
    assert entry["user"] is None and entry["suggested_user"] is None, f"测试域账号应是未开号: {entry}"
    # 绑定密码错 → 测试连接报 ldap_unavailable，不落库
    bad = cp.admin("admin_ldap_settings_test", {**LDAP, "bind_password": "acc-wrong-password"}, timeout=120)
    assert bad.code == "ldap_unavailable", bad.body


@pytest.mark.case("A-07")
def test_bound_account_signs_in_with_domain_password(cp: Cp, ldap_on, tmp_account) -> None:
    acct = tmp_account()
    _bind(cp, acct.user_id, AD_USER)
    try:
        assert _entry(cp, AD_USER)["user"]["id"] == acct.user_id
        for name in (AD_USER, AD_USER.upper(), acct.username):
            node = cp.login(name, AD_PASSWORD)
            assert node.login["user"]["id"] == acct.user_id
            assert node.must("whoami")["display_name"] == acct.username
        assert cp.login_raw(acct.username, acct.password).code == "login_failed"
        assert cp.login_raw(AD_USER, "").status != 200
        assert cp.login_raw(AD_USER, "acc-wrong-password").code == "login_failed"
        assert cp.admin("admin_operator_reset_password", {"user_id": acct.user_id}).code == "ldap_bound"
        # 没绑定的账号不受影响（marcus 在 lab 上绑了域账号，另建一个）
        other = tmp_account()
        cp.login(other.username, other.password)
    finally:
        _bind(cp, acct.user_id, None)
    # 解绑后回到本地密码
    cp.login(acct.username, acct.password)


@pytest.mark.case("A-08")
def test_unprovisioned_domain_user_waits_for_admin(cp: Cp, ldap_on) -> None:
    assert cp.login_raw(AD_USER, AD_PASSWORD).code == "account_not_provisioned"
    assert cp.login_raw(AD_USER, "acc-wrong-password").code == "login_failed"
    username = acc_name("ldap").replace("-", "_")
    created = cp.must("admin_operator_create", {"username": username, "node_id": "node_a", "ldap_username": AD_USER})
    try:
        assert created["operator"]["ldap_username"] == AD_USER
        node = cp.login(AD_USER, AD_PASSWORD)
        assert node.login["node"]["id"] == "node_a"
        assert node.must("whoami")["display_name"] == username
        assert _entry(cp, AD_USER)["user"]["username"] == username
    finally:
        delete_operator(cp, username)
    assert cp.login_raw(AD_USER, AD_PASSWORD).code == "account_not_provisioned"


@pytest.mark.case("A-09")
def test_unreachable_ad_is_not_reported_as_wrong_password(cp: Cp, ldap_on, tmp_account) -> None:
    acct = tmp_account()
    _bind(cp, acct.user_id, AD_USER)
    try:
        cp.must("admin_ldap_settings_set", {**LDAP, "host": "127.0.0.1", "port": 1})
        assert cp.login_raw(AD_USER, AD_PASSWORD).code == "ldap_unavailable"
        other = tmp_account()
        cp.login(other.username, other.password)
    finally:
        cp.must("admin_ldap_settings_set", LDAP)
        _bind(cp, acct.user_id, None)


@pytest.mark.case("A-10")
def test_batch_open_reports_each_domain_account(cp: Cp, ldap_on) -> None:
    username = acc_name("ldap").replace("-", "_")
    ghost = acc_name("nobody").replace("-", "_")
    dup = cp.admin("admin_ldap_provision", {"items": [
        {"ldap_username": AD_USER, "username": username, "node_id": "node_a"},
        {"ldap_username": AD_USER.upper(), "username": ghost, "node_id": "node_b"},
    ]})
    assert dup.status == 409, dup.body
    assert _entry(cp, AD_USER)["user"] is None
    try:
        result = cp.must("admin_ldap_provision", {"items": [
            {"ldap_username": AD_USER, "username": username, "node_id": "node_b"},
            {"ldap_username": ghost, "username": ghost, "node_id": "node_a"},
        ]}, timeout=120)
        by = {r["ldap_username"]: r for r in result["results"]}
        assert result["created"] == 1, result
        assert by[AD_USER]["ok"] and by[AD_USER]["operator"]["home_node_id"] == "node_b"
        assert by[AD_USER]["operator"]["display_name"] == _entry(cp, AD_USER)["display_name"]
        assert not by[ghost]["ok"] and "not found" in by[ghost]["error"]
        node = cp.login(AD_USER, AD_PASSWORD)
        assert node.login["user"]["id"] == by[AD_USER]["operator"]["id"]
        assert node.must("whoami")["kind"] == "operator"
    finally:
        delete_operator(cp, username)


@pytest.mark.case("A-11")
def test_sync_suspends_accounts_gone_from_ad_and_resumes_them(cp: Cp, ldap_on, tmp_account) -> None:
    acct = tmp_account()
    _bind(cp, acct.user_id, AD_USER)
    hidden = {**LDAP, "filter": f"(&{LDAP['filter']}(!(sAMAccountName={AD_USER})))"}
    try:
        node = cp.login(AD_USER, AD_PASSWORD)
        status = cp.must("admin_ldap_sync_run", timeout=120)
        assert status["ok"], status
        # 显示名跟 AD 走
        ad_name = _entry(cp, AD_USER)["display_name"]
        assert cp.must("admin_operator_get", {"user_id": acct.user_id})["display_name"] == ad_name
        # 用过滤器把他从目录里「拿掉」→ 同步停用并踢下线
        cp.must("admin_ldap_settings_set", hidden)
        status = cp.must("admin_ldap_sync_run", timeout=120)
        assert status["ok"] and acct.username in status["changes"]["suspended"], status
        assert acct.user_id in status["suspended_by_sync"]
        assert not node.rpc("whoami").ok, "同步停用前拿到的票应立即失效"
        assert cp.login_raw(AD_USER, AD_PASSWORD).status != 200
        # 回到目录 → 同步恢复
        cp.must("admin_ldap_settings_set", LDAP)
        status = cp.must("admin_ldap_sync_run", timeout=120)
        assert acct.username in status["changes"]["resumed"], status
        cp.login(AD_USER, AD_PASSWORD)
    finally:
        cp.must("admin_ldap_settings_set", LDAP)
        _bind(cp, acct.user_id, None)
        cp.must("admin_operator_set_active", {"user_id": acct.user_id, "active": True})


@pytest.mark.case("A-12")
def test_badge_counts_unmatched_accounts(cp: Cp, ldap_on, tmp_account) -> None:
    cp.must("admin_ldap_directory", timeout=120)
    before = cp.must("admin_ldap_sync_status")["pending"]
    acct = tmp_account()  # acc_ 开头，域里不会有同名 → 对不上
    cp.must("admin_ldap_directory", timeout=120)
    assert cp.must("admin_ldap_sync_status")["pending"] == before + 1
    _bind(cp, acct.user_id, AD_USER)
    try:
        cp.must("admin_ldap_directory", timeout=120)
        assert cp.must("admin_ldap_sync_status")["pending"] == before
    finally:
        _bind(cp, acct.user_id, None)
