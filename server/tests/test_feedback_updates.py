from __future__ import annotations

from copy import deepcopy

from team_harness import TeamHarness

SECRET = "test-feedback-secret"
PROJECT = "beatrice/feedback"
UNREAD = "/team/v1/feedback-updates"
HOOK = "/team/hooks/feedback"
CHANGED = "feedback_updates:changed"


def test_feedback_delivery_and_read_are_private_and_idempotent() -> None:
    h = TeamHarness()
    owner = h.add_user("reporter")
    other = h.add_user("other")
    h.service.apply_platform_settings({
        "gitlab_base_url": "https://git.example",
        "gitlab_project_path": PROJECT,
        "gitlab_feedback_webhook_secret": SECRET,
    })
    view = h.service.platform_settings()
    assert view["gitlab"]["feedback_webhook_configured"]
    assert view["gitlab"]["feedback_webhook_path"] == HOOK
    assert SECRET not in str(view)
    assert SECRET not in str(h.service.runtime_config())

    def unread(user=owner):
        response = h.client.get(UNREAD, headers=user["headers"])
        assert response.status_code == 200
        return response.json()["result"]["events"]

    def deliver(body, token=SECRET, uuid="event-123", delivery_id="delivery-123"):
        return h.client.post(HOOK, json=body, headers={
            "X-Gitlab-Token": token,
            "X-Gitlab-Event-UUID": uuid,
            "Idempotency-Key": delivery_id,
        }).status_code

    labels = [{"title": "bug"}, {"title": f"awb-operator:{owner['id']}"}]
    project = {"path_with_namespace": PROJECT}
    note = {"object_kind": "note", "project": project, "issue": {"iid": 42, "labels": labels},
            "object_attributes": {"id": 177, "noteable_type": "Issue", "action": "create",
                                  "created_at": "2026-11-19 11:12:13 UTC"}}
    close = {"object_kind": "issue", "project": project, "labels": labels,
             "object_attributes": {"iid": 42, "action": "close", "updated_at": "2026-11-19T11:20:10Z"}}

    assert deliver(note, token="different") == 401
    assert deliver({**note, "project": {"path_with_namespace": "other/project"}}) == 400
    for flag in [{"system": True}, {"internal": True}, {"confidential": True}, {"action": "update"},
                 {"noteable_type": "MergeRequest"}]:
        assert deliver({**note, "object_attributes": {**note["object_attributes"], **flag}}) == 204
    assert deliver({**note, "event_type": "confidential_note"}) == 204
    assert deliver({**note, "issue": {"iid": 42, "labels": []}}) == 204
    assert deliver({**close, "object_attributes": {**close["object_attributes"], "action": "update"}}) == 204
    assert unread() == []

    assert deliver(note) == 204
    assert deliver(note, uuid="retried-note") == 204
    assert deliver(close) == 204
    assert deliver(close, uuid="retried-close") == 204
    assert [event["kind"] for event in unread()] == ["closed", "reply"]
    assert unread()[-1]["noteId"] == 177
    old_ids = [event["id"] for event in unread()]
    assert not unread(other)
    assert h.client.get(UNREAD).status_code == 401
    assert h.client.post(UNREAD + "/read", headers=other["headers"], json={"ids": old_ids}).status_code == 200
    assert len(unread()) == 2

    reopen = deepcopy(close)
    reopen["object_attributes"].update(action="reopen", updated_at="2026-11-20T12:00:00Z")
    assert deliver(reopen, delivery_id="delivery-456") == 204
    other_device = {"headers": {"Authorization": f"Bearer {h.token_for(owner['id'])}"}}
    assert h.client.post(UNREAD + "/read", headers=other_device["headers"], json={"ids": old_ids}).status_code == 200
    assert deliver(note) == 204
    assert [event["kind"] for event in unread()] == ["reopened"]
    assert unread(other_device) == unread()
    assert [event["type"] for event in h.events_for(owner, CHANGED)] == [CHANGED] * 4
    assert not h.events_for(other, CHANGED)

    h.service.apply_platform_settings({"gitlab_project_path": "beatrice/next-feedback"})
    assert not unread()
    assert deliver(reopen) == 400
    h.service.apply_platform_settings({"clear_gitlab_feedback_webhook_secret": True})
    assert not h.service.platform_settings()["gitlab"]["feedback_webhook_configured"]
    assert deliver(reopen) == 401
