"""Unit tests for GitLab feedback mapping and operator stamps."""

from __future__ import annotations

from awb_server.tools.gitlab_issues import (
    _build_description,
    _infer_type,
    _map_item,
    _owned_by,
    issue_web_url,
    operator_label,
)
from awb_server.core.store import Operator


def _operator() -> Operator:
    return Operator(
        id="op-1",
        name="alice",
        display_name="Alice",
        personal_root="/tmp/alice",
        created_at="2026-01-01T00:00:00Z",
    )


def test_operator_label_and_url() -> None:
    assert operator_label("alice") == "awb-operator:alice"
    assert (
        issue_web_url("https://git.example.com", "beatrice/feedback", 12)
        == "https://git.example.com/beatrice/feedback/-/issues/12"
    )


def test_map_item_and_ownership() -> None:
    raw = {
        "iid": 7,
        "title": "login broken",
        "state": "opened",
        "labels": ["bug", "awb-operator:alice"],
        "created_at": "2026-08-17T00:00:00Z",
        "updated_at": "2026-08-17T01:00:00Z",
        "user_notes_count": 2,
        "description": "steps",
    }
    item = _map_item(raw, base_url="https://git.example.com", project_path="beatrice/feedback")
    assert item["number"] == 7
    assert item["type"] == "bug"
    assert item["state"] == "open"
    assert item["sources"] == ["awb-bot"]
    assert item["url"].endswith("/-/issues/7")
    assert _owned_by(item["labels"], "alice")
    assert not _owned_by(item["labels"], "bob")
    assert _infer_type(["feature"]) == "feature"


def test_description_stamps_operator() -> None:
    text = _build_description(
        operator=_operator(),
        public_name="Alice",
        body="cannot login",
        issue_type="bug",
    )
    assert "**Beatrice operator**: `Alice`" in text
    assert "**Display name**" not in text
    assert "**Public name**: Alice" in text
    assert "cannot login" in text


def test_description_uses_username_not_user_id() -> None:
    """节点上 name=控制面 user_id、display_name=用户名，描述必须显示用户名。"""
    operator = Operator(
        id="op-2",
        name="cmxk3q9r0000abcd",
        display_name="marcus",
        personal_root="/tmp/marcus",
        created_at="2026-01-01T00:00:00Z",
    )
    text = _build_description(
        operator=operator,
        public_name=None,
        body="",
        issue_type="bug",
    )
    assert "**Beatrice operator**: `marcus`" in text
    assert "cmxk3q9r0000abcd" not in text
