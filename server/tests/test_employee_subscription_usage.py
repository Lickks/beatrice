from types import SimpleNamespace

import pytest

from awb_common.engine import codex_auth, engine_auth, subscription_pool
from awb_common.engine import subscription_usage
from awb_common.node_ops import NodeOperations, NodeOpsError, UserProjectionStore
from awb_cp.team import models as tm
from test_mysql_util import store_for_test
from test_team_solo_tools import SoloEnv


def test_windows_are_read_from_the_selected_accounts(monkeypatch, tmp_path):
    now = 1_800_000_000
    monkeypatch.setattr(subscription_usage.time, "time", lambda: now)
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine: engine_auth.MODE_SUBSCRIPTION)
    selected = []

    def current(engine, operator_id):
        selected.append((engine, operator_id))
        return f"{engine}-pool"

    def claude(*, account):
        assert account == "claude-pool"
        return {
            "available": True,
            "updatedAt": now * 1000,
            "fiveHour": {"utilization": 0, "resetsAt": now + 300, "secret": "do-not-return"},
            "sevenDay": {"utilization": 80, "resetsAt": now - 1},
        }

    def codex(account):
        assert account == "codex-pool"
        return {
            "collected_at": now,
            "rate_limit": {"primary_window": {"used_percent": 100, "limit_window_seconds": 3600, "reset_at": None}},
            "account": "do-not-return",
        }

    monkeypatch.setattr(subscription_pool, "current", current)
    monkeypatch.setattr(engine_auth, "subscription_usage_snapshot", claude)
    monkeypatch.setattr(codex_auth, "read_login", lambda account: object())
    monkeypatch.setattr(codex_auth, "usage_snapshot", codex)
    ops = object.__new__(NodeOperations)
    ops.store = store_for_test(tmp_path / "operators")
    projections = UserProjectionStore(ops.store, tmp_path / "projections.json")
    employee = projections.upsert({
        "user_id": "user_employee", "username": "employee", "kind": "ai",
        "assignment_revision": 1, "session_epoch": 1,
    })
    assert employee.id != employee.name

    result = ops.user_subscription_usage({"user_id": "user_employee"})
    assert set(selected) == {("claude", employee.id), ("codex", employee.id)}
    with pytest.raises(NodeOpsError, match="user not found"):
        ops.user_subscription_usage({"user_id": employee.id})
    assert result == {
        "claude": {
            "status": "stale", "collected_at": now,
            "windows": [{"used_percent": 0, "duration_seconds": 18000, "resets_at": now + 300}],
        },
        "codex": {
            "status": "available", "collected_at": now,
            "windows": [{"used_percent": 100, "duration_seconds": 3600, "resets_at": None}],
        },
    }


def test_node_subscription_handles_gateway_missing_login_and_provider_failure(monkeypatch):
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine: engine_auth.MODE_GATEWAY
                        if engine == "claude" else engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(subscription_pool, "current", lambda engine, user: "default")
    monkeypatch.setattr(codex_auth, "read_login", lambda account: None)
    ops = object.__new__(NodeOperations)
    ops.store = SimpleNamespace(get_operator_by_name=lambda user_id: SimpleNamespace(id=user_id))
    assert ops.user_subscription_usage({"user_id": "employee"}) == {
        "claude": {"status": "gateway"}, "codex": {"status": "not_configured"},
    }

    def unavailable(_account):
        raise OSError("provider failure")

    monkeypatch.setattr(codex_auth, "read_login", unavailable)
    assert ops.user_subscription_usage({"user_id": "employee"}) == {
        "claude": {"status": "gateway"}, "codex": {"status": "unavailable"},
    }


def test_subscription_usage_routes_to_employees_node_and_restricts_access():
    e = SoloEnv()
    node = e.h.add_node("other-node")
    e.h.store.assign_user(e.emp, node["id"])
    engines = {"claude": {"status": "gateway"}, "codex": {"status": "no_data"}}
    e.h.node_handler = lambda *_args: engines
    path = f"/team/v1/employees/{e.emp}/subscription-usage"

    result = e.h.client.get(path, headers=e.alice["headers"])
    expected = {"status": "available", "node_name": "other-node", "engines": engines}
    assert result.status_code == 200 and result.json()["result"] == expected
    assert e.h.node_calls[-1] == (node["id"], "user_subscription_usage", {"user_id": e.emp})
    assert e.ok(e.solo_token(), "employee_subscription_usage", {"employee_id": e.emp}) == expected

    assert e.h.client.get(path, headers=e.bob["headers"]).status_code == 404
    member = e.h.client.post(f"/team/v1/spaces/{e.space}/members",
                             headers=e.alice["headers"], json={"user_id": e.bob["id"], "role": "member"})
    assert member.is_success
    assert e.h.client.get(path, headers=e.bob["headers"]).status_code == 403
    assert e.call(e.solo_token(e.bob), "employee_subscription_usage", {"employee_id": e.emp}).status_code == 403
    token, _ = e.token()
    assert "employee_subscription_usage" not in {tool["name"] for tool in e.list_tools(token, "employee")["tools"]}
    assert e.call(token, "employee_subscription_usage", {"employee_id": e.emp}).status_code == 404


@pytest.mark.parametrize("change", ["node", "permission", "connection"])
def test_subscription_usage_checks_for_changes_during_read(change):
    e = SoloEnv()
    node = e.h.add_node("other-node")

    def read(*_args):
        if change == "node":
            e.h.store.assign_user(e.emp, node["id"])
        elif change == "permission":
            with e.h.ctx.session() as session:
                session.delete(session.get(tm.TeamMember, (e.space, e.alice["id"])))
        else:
            raise OSError("do not expose this error")
        return {"claude": {"status": "gateway"}, "codex": {"status": "gateway"}}

    e.h.node_handler = read
    response = e.h.client.get(f"/team/v1/employees/{e.emp}/subscription-usage", headers=e.alice["headers"])
    if change == "permission":
        assert response.status_code == 404
    else:
        assert response.status_code == 200
        assert response.json()["result"] == {"status": "assignment_changed" if change == "node" else "node_unavailable"}


def test_configured_codex_provider_failure_is_unavailable(monkeypatch):
    monkeypatch.setattr(engine_auth, "get_mode", lambda _engine: engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(subscription_pool, "current", lambda _engine, _user: "failure-pool")
    monkeypatch.setattr(codex_auth, "read_login", lambda _account: {"accountId": "current-login"})

    def unavailable(_calls, *, account):
        assert account == "failure-pool"
        raise codex_auth.CodexAuthError("provider unavailable")

    monkeypatch.setattr(codex_auth, "run_login_app_server", unavailable)
    try:
        assert subscription_usage.read("codex", "emp") == {"status": "unavailable"}
    finally:
        codex_auth.clear_usage_cache("failure-pool")


@pytest.mark.parametrize("change", ["revoke", "disable"])
def test_subscription_usage_rechecks_solo_token_after_node_call(change):
    from test_team_solo_tools import SESSION

    e = SoloEnv()
    token = e.solo_token()

    def read(*_args):
        if change == "revoke":
            result = e.h.client.delete(f"/team/v1/me/solo-token/{SESSION}", headers=e.alice["headers"])
        else:
            result = e.h.client.patch("/team/v1/me", headers=e.alice["headers"], json={"solo_team_tools": False})
        assert result.status_code == 200
        return {"claude": {"status": "gateway"}, "codex": {"status": "gateway"}}

    e.h.node_handler = read
    response = e.call(token, "employee_subscription_usage", {"employee_id": e.emp})
    assert response.status_code == 403
    assert response.json()["code"] == "team_run_token_invalid"
