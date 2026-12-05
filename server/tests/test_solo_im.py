from __future__ import annotations

from sqlalchemy import select

from awb_cp.team import channel_engine as ce, models as tm
from awb_cp.team.channels import redeem_binding
from awb_cp.team.core import TeamForbidden
from team_harness import TeamHarness

import pytest


def test_solo_im_owner_device_and_conversation_boundaries(monkeypatch):
    harness = TeamHarness()
    monkeypatch.setattr(harness.service, "public_base_url", lambda: "https://beatrice.example")
    harness.service.set_channel_settings({"weaver": True, "weaver_bridge_token": "test-bridge-token"})
    owner = harness.add_user("solo-owner")
    visitor = harness.add_user("solo-visitor")
    router = harness.ctx.services["channels"]
    router.spawn = lambda fn: fn()
    sent = []
    monkeypatch.setattr(router.supervisor, "send", lambda installation_id, message: sent.append(message))
    monkeypatch.setattr(router.supervisor, "call", lambda *args: None)
    device_id = "a" * 64
    client = harness.client
    root = "/team/v1/me/im"
    params = {
        "device_id": device_id,
        "channel_type": "weaver",
        "config": {"robot_token": "solo-robot-token", "callback_secret": "solo-callback-secret"},
        "working_dir": "awb://docs",
        "engine": "codex",
    }
    connected = client.post(root, json=params, headers=owner["headers"])
    assert connected.status_code == 200, connected.text
    installation_id = connected.json()["result"]["id"]
    assert "solo-callback-secret" not in connected.text
    assert client.post(root, json=params, headers=visitor["headers"]).status_code == 409

    def inbound(message_id, text, *, sender="owner-im", chat_id="direct", group=False):
        return router.handle(ce.InboundMessage(
            installation_id=installation_id, message_id=message_id, chat_id=chat_id,
            chat_type=ce.GROUP if group else ce.P2P, addressed_to_bot=group, sender_id=sender, text=text,
        ))

    result = inbound("bind", "你好")
    assert result.outcome == ce.NEEDS_BINDING
    token = result.binding_url.split("token=")[-1]
    monkeypatch.setattr(harness.service, "password_login", lambda **_: {"user": visitor})
    with pytest.raises(TeamForbidden):
        redeem_binding(harness.ctx, token, "visitor", "password")
    monkeypatch.setattr(harness.service, "password_login", lambda **_: {"user": owner})
    redeem_binding(harness.ctx, token, "owner", "password")

    poll = root + "/poll"
    assert inbound("guest", "读取项目", sender="stranger").outcome == ce.DROPPED
    assert inbound("one", "继续").outcome == ce.INGESTED
    assert inbound("one", "重复").drop_reason == "duplicate"
    assert inbound("two", "同一段").outcome == ce.INGESTED
    assert inbound("three", "/new 新一段").outcome == ce.INGESTED
    assert inbound("four", "群聊", chat_id="group", group=True).outcome == ce.INGESTED

    offers = client.post(poll, headers=owner["headers"], json={"device_id": device_id}).json()["result"]
    assert len(offers) == 4
    assert offers[0]["session_id"] == offers[1]["session_id"]
    assert len({offer["session_id"] for offer in offers}) == 3
    assert client.post(poll, headers=visitor["headers"], json={"device_id": device_id}).json()["result"] == []
    claim = {"device_id": device_id, "claim_id": "11111111-1111-4111-8111-111111111111"}
    response = f"{root}/deliveries/{offers[0]['id']}"
    assert client.post(response + "/claim", headers=owner["headers"], json={**claim, "device_id": "b" * 64}).status_code == 404
    assert client.post(response + "/claim", headers=visitor["headers"], json=claim).status_code == 404
    assert client.post(response + "/claim", headers=owner["headers"], json=claim).json()["result"]["text"] == "继续"
    assert client.post(response + "/defer", headers=owner["headers"], json=claim).json()["result"]["deferred"]
    assert client.post(response + "/claim", headers=owner["headers"], json=claim).status_code == 200
    assert client.post(response + "/start", headers=owner["headers"], json=claim).status_code == 200
    assert client.post(response + "/defer", headers=owner["headers"], json=claim).status_code == 409
    finish = {**claim, "text": "完成", "success": True}
    for _ in range(2):
        assert client.post(response + "/finish", headers=owner["headers"], json=finish).json()["result"]["sent"]
    assert [message.text for message in sent].count("完成") == 1

    assert client.delete(f"{root}/{installation_id}", headers=visitor["headers"]).status_code == 404
    assert client.delete(f"{root}/{installation_id}", headers=owner["headers"]).status_code == 200
    assert client.post(poll, headers=owner["headers"], json={"device_id": device_id}).json()["result"] == []
    with harness.ctx.session() as session:
        assert session.scalar(select(tm.TeamChannelInstallation.status).where(
            tm.TeamChannelInstallation.id == installation_id)) == "revoked"
