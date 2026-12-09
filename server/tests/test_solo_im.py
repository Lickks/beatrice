from __future__ import annotations

from urllib.parse import parse_qs, urlsplit

from sqlalchemy import select

from awb_cp.team import channel_engine as ce, models as tm
from awb_cp.team.channels import redeem_binding
from awb_cp.team.core import TeamError, iso_after, parse_iso, sha256_hex
from team_harness import TeamHarness

import pytest


def test_solo_im_task_links_use_the_requesters_space_and_project_permissions():
    from awb_cp.solo_im import _format_reply

    harness = TeamHarness()
    owner = harness.add_user("owner")
    visitor = harness.add_user("visitor")
    client = harness.client

    def create(path, body):
        response = client.post(path, headers=owner["headers"], json=body)
        assert response.status_code == 200, response.text
        return response.json()["result"]

    first = create("/team/v1/spaces", {"name": "First", "slug": "first", "issue_prefix": "ONE"})
    second = create("/team/v1/spaces", {"name": "Second", "slug": "second", "issue_prefix": "TWO"})
    for space in (first, second):
        path = f"/team/v1/spaces/{space['id']}/issues"
        space["issue"] = create(path, {"title": "Task"})
    project = create(f"/team/v1/spaces/{first['id']}/projects", {"title": "Private", "visibility": "private"})
    secret = create(f"/team/v1/spaces/{first['id']}/issues", {"title": "Private task", "project_id": project["id"]})
    create(f"/team/v1/spaces/{first['id']}/members", {"user_id": visitor["id"], "role": "member"})

    refs = " ".join(f"[task](mention://issue/{space['issue']['id']})" for space in (first, second))
    with harness.ctx.session() as session:
        assert _format_reply(session, refs, owner["id"], private=True) == " ".join(
            ce.issue_label(space["id"], space["issue"]["id"], f"{prefix}-1")
            for space, prefix in ((first, "ONE"), (second, "TWO"))
        )
        assert _format_reply(session, refs, owner["id"], private=False) == "task task"
        assert _format_reply(session, refs, visitor["id"], private=True) == (
            ce.issue_label(first["id"], first["issue"]["id"], "ONE-1") + " task"
        )
        assert _format_reply(session, f"[private](mention://issue/{secret['id']})",
                            visitor["id"], private=True) == "private"


def test_solo_dingtalk_binds_from_private_chat_link(monkeypatch):
    harness = TeamHarness()
    monkeypatch.setattr(harness.service, "public_base_url", lambda: "https://beatrice.example")
    monkeypatch.setitem(ce.VALIDATORS, "dingtalk", lambda _config: None)
    harness.service.set_channel_settings({"dingtalk": True})
    owner = harness.add_user("solo-owner")
    visitor = harness.add_user("solo-visitor")
    router = harness.ctx.services["channels"]
    harness.ctx.services.pop("solo_im_runtime")
    router.spawn = lambda fn: fn()
    sent = []
    monkeypatch.setattr(router.supervisor, "send", lambda installation_id, message: sent.append(message))
    monkeypatch.setattr(router.supervisor, "call", lambda *args: None)
    client = harness.client
    root = "/team/v1/me/im"
    device = {"device_id": "a" * 64}
    connected = client.post(root, headers=owner["headers"], json={
        **device, "channel_type": "dingtalk",
        "config": {"app_key": "solo-app-key", "app_secret": "solo-app-secret"},
        "working_dir": "awb://docs", "engine": "codex",
    })
    assert connected.status_code == 200, connected.text
    installation_id = connected.json()["result"]["id"]
    assert client.post(f"{root}/{installation_id}/pairing", headers=owner["headers"], json=device).status_code == 404

    def inbound(message_id, *, sender="owner-im", group=False):
        return router.handle(ce.InboundMessage(
            installation_id=installation_id, message_id=message_id, chat_id="group" if group else "direct",
            chat_type=ce.GROUP if group else ce.P2P, addressed_to_bot=group, sender_id=sender, text="你好",
        ))

    def binding_link(message_id, *, sender="owner-im"):
        result = inbound(message_id, sender=sender)
        assert result.outcome == ce.NEEDS_BINDING
        assert result.binding_url in sent[-1].text
        assert sent[-1].chat_type == ce.P2P and sent[-1].sender_id == sender
        parsed = urlsplit(result.binding_url)
        assert (parsed.netloc, parsed.path) == ("beatrice.example", "/team/channel-bind")
        assert client.get(f"{parsed.path}?{parsed.query}").status_code == 200
        return parse_qs(parsed.query)["token"][0]

    def bind(token, username="solo-owner"):
        return client.post("/team/channel-bind", json={
            "token": token, "username": username, "password": f"pw-{username}",
        })

    assert inbound("group", group=True).outcome == ce.DROPPED
    assert not sent
    expired = binding_link("hello")
    with harness.ctx.session() as session:
        session.get(tm.TeamChannelBindingToken, sha256_hex(expired)).expires_at = iso_after(-1)
    assert bind(expired).json()["code"] == "team_channel_binding_expired"
    other_sender = binding_link("hello-from-visitor", sender="visitor-im")
    token = binding_link("hello-again")
    assert bind(token, "solo-visitor").json()["code"] == "solo_im_owner_required"
    assert client.post(root + "/poll", headers=owner["headers"], json=device).json()["result"] == []
    assert bind(token).json()["result"]["user_id"] == owner["id"]
    assert bind(token).json()["code"] == "team_channel_binding_expired"
    assert bind(other_sender).json()["code"] == "solo_im_account_bound"
    assert inbound("visitor-after-binding", sender="visitor-im").outcome == ce.DROPPED
    assert inbound("owner-after-binding").outcome == ce.INGESTED
    assert client.get(root, headers=owner["headers"], params=device).json()["result"][0]["bound"] is True
    assert len(client.post(root + "/poll", headers=owner["headers"], json=device).json()["result"]) == 1


def test_solo_im_owner_device_and_conversation_boundaries(monkeypatch):
    harness = TeamHarness()
    monkeypatch.setattr(harness.service, "public_base_url", lambda: "https://beatrice.example")
    harness.service.set_channel_settings({"weaver": True, "weaver_bridge_token": "test-bridge-token"})
    owner = harness.add_user("solo-owner")
    visitor = harness.add_user("solo-visitor")
    router = harness.ctx.services["channels"]
    harness.ctx.services.pop("solo_im_runtime")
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

    result = inbound("bind", "你好", sender="stranger")
    assert result.outcome == ce.NEEDS_BINDING and not result.binding_url
    assert "复制绑定消息" in sent[-1].text
    pairing = f"{root}/{installation_id}/pairing"
    device = {"device_id": device_id}
    assert client.post(pairing, json=device, headers=visitor["headers"]).status_code == 404

    def new_pairing():
        response = client.post(pairing, json=device, headers=owner["headers"])
        assert response.status_code == 200, response.text
        return response.json()["result"]["message"]

    expired = new_pairing()
    with harness.ctx.session() as session:
        row = session.get(tm.TeamChannelBindingToken, sha256_hex(expired.split()[1]))
        row.expires_at = iso_after(-1)
    assert inbound("expired", expired).outcome == ce.NEEDS_BINDING
    old = new_pairing()
    command = new_pairing()
    assert inbound("old", old).outcome == ce.NEEDS_BINDING
    assert inbound("group-bind", command, group=True).outcome == ce.DROPPED
    with pytest.raises(TeamError):
        redeem_binding(harness.ctx, command.split()[1], "owner", "password")
    assert inbound("owner-bind", command).outcome == "bound"
    assert inbound("reuse", command, sender="stranger").outcome == ce.DROPPED
    assert not any(command in reply.text or command in reply.quote for reply in sent)
    assert client.post(pairing, json=device, headers=owner["headers"]).status_code == 409
    routing = {"working_dir": "awb://project", "engine": "claude-code", "model": "model-a"}
    assert client.patch(f"{root}/{installation_id}", json=routing, headers=visitor["headers"]).status_code == 404
    assert client.patch(f"{root}/{installation_id}", json=routing, headers=owner["headers"]).status_code == 200

    projects_path = root + "/projects"
    assert client.get(projects_path, headers=owner["headers"]).json()["result"] == [
        {**routing, "permission_mode": "bypassPermissions", "effort": None},
    ]
    settings = {**routing, "engine": "codex", "model": "model-b", "effort": "high", "permission_mode": "auto"}
    assert client.get(projects_path, headers=visitor["headers"]).json()["result"] == []
    assert client.put(projects_path, json={**settings, "permission_mode": "acceptEdits"},
                      headers=owner["headers"]).status_code == 400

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
    delivery = client.post(response + "/claim", headers=owner["headers"], json=claim).json()["result"]
    assert delivery["text"] == "继续"
    assert delivery["permission_mode"] == "bypassPermissions"
    assert client.put(projects_path, json=settings, headers=owner["headers"]).json()["result"] == settings
    assert client.post(response + "/defer", headers=owner["headers"], json=claim).json()["result"]["deferred"]
    configured = client.post(response + "/claim", headers=owner["headers"], json=claim).json()["result"]
    assert all(configured[key] == value for key, value in settings.items())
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


@pytest.mark.parametrize("channel_type", ["weaver", "dingtalk"])
def test_personal_im_task_followup_uses_bound_private_chat(monkeypatch, channel_type):
    from types import SimpleNamespace

    from awb_common.solo_im_prompt import FOLLOWUP_INSTRUCTIONS

    from awb_cp.team.core import iso
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    monkeypatch.setattr(e.h.service, "public_base_url", lambda: "https://beatrice.example")
    e.h.service.set_channel_settings({channel_type: True, "weaver_bridge_token": "test-bridge-token"})
    monkeypatch.setitem(ce.VALIDATORS, "dingtalk", lambda _config: None)
    client, user = e.h.client, e.alice
    router = e.h.ctx.services["channels"]
    reminder_runtime = e.h.ctx.services.pop("solo_im_runtime")
    router.spawn = lambda fn: fn()
    sent = []
    monkeypatch.setattr(router.supervisor, "send", lambda installation, out: sent.append((installation, out)))
    monkeypatch.setattr(router.supervisor, "call", lambda *args: None)

    config = ({"app_key": "solo-key", "app_secret": "solo-secret"} if channel_type == "dingtalk" else
              {"robot_token": "solo-robot-token", "callback_secret": "solo-callback-secret"})
    device = {"device_id": "a" * 64}
    endpoint = "/team/v1/me/im"
    connected = client.post(endpoint, headers=user["headers"], json={
        **device, "channel_type": channel_type, "config": config, "working_dir": "awb://docs", "engine": "codex",
    })
    assert connected.status_code == 200, connected.text
    installation = connected.json()["result"]["id"]
    with e.h.ctx.session() as session:
        session.add(tm.TeamChannelUserBinding(installation_id=installation, external_user_id="bound-user",
                                              user_id=user["id"], space_id="", created_at=iso()))

    def start(message_id, chat_type, text="做完告诉我"):
        assert router.handle(ce.InboundMessage(
            installation_id=installation, message_id=message_id, chat_id=chat_type,
            chat_type=chat_type, addressed_to_bot=chat_type == ce.GROUP, sender_id="bound-user", text=text,
            context="这轮的聊天上下文",
        )).outcome == ce.INGESTED
        offer, = client.post(endpoint + "/poll", headers=user["headers"], json=device).json()["result"]
        target = f"{endpoint}/deliveries/{offer['id']}"
        claim = {**device, "claim_id": offer["id"]}
        response = client.post(target + "/claim", headers=user["headers"], json=claim)
        assert response.status_code == 200, response.text
        delivery = response.json()["result"]
        assert delivery["text"] == text and delivery["context"].endswith("这轮的聊天上下文")
        assert (FOLLOWUP_INSTRUCTIONS in delivery["context"]) == (chat_type == ce.P2P)
        assert client.post(target + "/start", headers=user["headers"], json=claim).status_code == 200
        return e.solo_token(session_id=offer["session_id"]), target, claim, offer["session_id"]

    group, _, _, _ = start("group", ce.GROUP)
    assert group is None
    args = {"title": "接入 LDAP", "assignee": "Eve", "notify_in_im": True}

    _, old_target, old_claim, old_session = start("direct-before-upgrade", ce.P2P)
    assert client.post(old_target + "/finish", headers=user["headers"], json={
        **old_claim, "text": "旧会话中的上一次回复", "success": True,
    }).status_code == 200
    # An existing desktop-delivered chat remains in the same conversation after the server runtime is enabled.
    e.h.ctx.services["solo_im_runtime"] = reminder_runtime
    private, target, claim, conversation_id = start(
        "direct-continued", ce.P2P, "任务下次进入待验收时在这里告诉我，最多等一小时",
    )
    assert conversation_id == old_session
    made = e.ok(private, "issue_create", args)
    assert made["notify_in_im"] is True and made["assignee_id"] == e.emp
    revoked = e.ok(private, "issue_create", {**args, "title": "已撤权项目任务"})
    reminder = e.ok(private, "solo_im_reminder_create", {"at": iso_after(120), "text": "记得检查 LDAP"})
    rejected_repeat = e.call(private, "solo_im_reminder_create", {
        "at": iso_after(120), "text": "每三分钟查任务状态", "repeat_seconds": 180, "run_prompt": True,
    })
    assert rejected_repeat.status_code == 400
    assert rejected_repeat.json()["code"] == "solo_im_repeat_requires_schedule"
    assert {r["id"] for r in e.ok(private, "solo_im_reminder_list")["reminders"]} == {reminder["id"]}
    check = e.ok(private, "solo_im_reminder_create", {
        "interval_seconds": 600, "expires_in_seconds": 3600, "text": "限时定期检查",
    })
    assert check["kind"] == "check" and check["repeat_seconds"] == 600
    assert (parse_iso(check["expires_at"]) - parse_iso(check["at"])).total_seconds() == 3000
    assert e.ok(private, "solo_im_reminder_cancel", {"id": check["id"]})["cancelled"] == check["id"]
    condition = e.ok(private, "solo_im_reminder_create", {
        "at": iso_after(120), "text": "汇报任务进展", "space": e.space,
        "condition": {"type": "issue", "issue_id": made["id"], "state": "done"},
    })
    def set_status(issue_id, status):
        response = client.patch(f"/team/v1/issues/{issue_id}", headers=user["headers"], json={"status": status})
        assert response.status_code == 200, response.text

    watched = e.ok(private, "issue_create", {"title": "任务再次进入待验收", "assignee": "Eve", "status": "backlog"})
    set_status(watched["id"], "in_review")
    reminder_tool = {tool["name"]: tool for tool in e.list_tools(private, "wakeup")["tools"]}
    assert "next_transition" in reminder_tool["solo_im_reminder_create"]["input_schema"]["properties"]["condition"]["properties"]
    assert {"employee_id", "wake_employee"} <= set(reminder_tool["issue_wakeup_create"]["input_schema"]["required"])
    task_wakeup = {"issue_id": watched["id"], "instruction": "任务进待验收时在原私聊告诉我", "until_status": "in_review"}
    denied = e.call(private, "issue_wakeup_create", task_wakeup)
    assert denied.status_code == 400 and denied.json()["code"] == "solo_im_employee_wakeup_intent_required"
    assert e.ok(private, "issue_wakeup_list", {"issue_id": watched["id"]}) == []
    next_review = e.ok(private, "solo_im_reminder_create", {
        "text": "再次进入待验收时在这个私聊告诉我", "space": e.space, "expires_in_seconds": 3600,
        "condition": {"type": "issue", "issue_id": watched["id"], "state": "in_review", "next_transition": True},
    })
    assert next_review["reply_target"] == "current_private_chat" and next_review["kind"] == "condition"
    assert (parse_iso(next_review["expires_at"]) - parse_iso(next_review["at"])).total_seconds() == 3600
    explicit = e.ok(private, "issue_wakeup_create", {
        **task_wakeup, "issue_id": revoked["id"], "employee_id": "Eve", "wake_employee": True,
        "instruction": "到时由 Eve 跟进任务", "until_status": "blocked",
    })
    assert explicit["id"]

    blocked_condition = e.ok(private, "solo_im_reminder_create", {
        "at": iso_after(120), "text": "不要在撤权后汇报", "space": e.space,
        "condition": {"type": "issue", "issue_id": revoked["id"], "state": "done"},
    })
    second_space = e.new_space("Other", "other", "OTH")
    cross_issue = e.ok(private, "issue_create", {"title": "另一个空间的任务", "space": second_space})
    cross_condition = e.ok(private, "solo_im_reminder_create", {
        "at": iso_after(120), "text": "汇报另一个空间", "space": second_space,
        "condition": {"type": "issue", "issue_id": cross_issue["id"], "state": "done"},
    })
    assert client.post(target + "/finish", headers=user["headers"], json={
        **claim, "text": "已派单", "success": True,
    }).status_code == 200

    def complete(issue_id):
        with e.h.ctx.session() as session:
            run = session.scalar(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id))
            router.on_run_status_changed(session, SimpleNamespace(
                id=run.id, issue_id=issue_id, chat_id=None, status="completed", result_output="测试通过",
            ), "running")

    from awb_cp import models as cm

    followups = f"{endpoint}/runtime/{conversation_id}/followups"
    created = client.post(followups, headers=user["headers"], json={
        "at": iso_after(120), "text": "桌面发起的提醒",
    })
    assert created.status_code == 200, created.text
    desktop_reminder = created.json()["result"]["id"]
    retry_reminder = client.post(followups, headers=user["headers"], json={
        "at": iso_after(120), "text": "等待重试的回报",
    }).json()["result"]["id"]
    rows = client.get(followups, headers=user["headers"]).json()["result"]
    assert {desktop_reminder, next_review["id"]} <= {row["id"] for row in rows if row["status"] == "active"}
    assert client.get(followups, headers=e.bob["headers"]).json()["result"] == []
    assert client.post(f"{followups}/{desktop_reminder}/cancel", headers=e.bob["headers"]).status_code == 404
    assert client.post(f"{followups}/{desktop_reminder}/cancel", headers=user["headers"]).status_code == 200

    sent.clear()
    complete(made["id"])
    complete(made["id"])
    assert len(sent) == 1
    installation_id, out = sent[0]
    assert installation_id == installation and (out.chat_type, out.sender_id) == (ce.P2P, "bound-user")
    assert "测试通过" in out.text and made["id"] in out.text

    reminder_runtime.send_reminders()
    with e.h.ctx.session() as session:
        assert session.get(cm.SoloImDelivery, next_review["id"]).state == "im_reminder"
        assert session.get(cm.SoloImDelivery, condition["id"]).state == "im_reminder"
        session.get(tm.TeamIssue, made["id"]).status = "done"
        session.get(cm.SoloImDelivery, condition["id"]).received_at = 1
    reminder_runtime.send_reminders()
    with e.h.ctx.session() as session:
        assert session.get(cm.SoloImDelivery, condition["id"]).state == "done"
        queued = session.scalars(select(cm.SoloImDelivery).where(cm.SoloImDelivery.state == "server_queued")).all()
        assert len(queued) == 1 and made["id"] in queued[0].input_json["context"]
    set_status(watched["id"], "backlog")
    e.h.ctx.services["chat_wakeups"].tick()
    reminder_runtime.send_reminders()
    with e.h.ctx.session() as session:
        assert session.get(cm.SoloImDelivery, next_review["id"]).state == "im_reminder"
        watched_runs = session.scalars(select(tm.TeamRun.id).where(tm.TeamRun.issue_id == watched["id"])).all()
    set_status(watched["id"], "in_review")
    set_status(watched["id"], "backlog")
    e.h.ctx.services["chat_wakeups"].tick()
    reminder_runtime.send_reminders()
    reminder_runtime.send_reminders()
    from awb_cp.solo_im_runner import RUNNING, RUNTIME

    with e.h.ctx.session() as session:
        followup, = session.scalars(select(cm.SoloImDelivery).where(
            cm.SoloImDelivery.input_json["reminder_id"].as_string() == next_review["id"])).all()
        assert followup.session_id == conversation_id and "in_review" in followup.input_json["context"]
        assert session.scalars(select(tm.TeamRun.id).where(tm.TeamRun.issue_id == watched["id"])).all() == watched_runs
        assert session.get(cm.SoloImDelivery, next_review["id"]).state == "done"
        followup_id = followup.id
        followup.state = RUNNING
        followup.input_json = {**followup.input_json, RUNTIME: {"node_id": "test-node"}}
    reminder_runtime.finish(followup_id, "已再次进入待验收", success=True)
    assert (sent[-1][0], sent[-1][1].sender_id, sent[-1][1].text) == (
        installation, "bound-user", "已再次进入待验收",
    )
    assert next(row for row in client.get(followups, headers=user["headers"]).json()["result"]
                if row["id"] == next_review["id"])["report_state"] == "sent"
    sent.pop()

    with e.h.ctx.session() as session:
        session.delete(session.get(tm.TeamMember, (e.space, user["id"])))
        session.get(cm.SoloImDelivery, blocked_condition["id"]).received_at = 1
        session.get(tm.TeamIssue, cross_issue["id"]).status = "done"
        session.get(cm.SoloImDelivery, cross_condition["id"]).received_at = 1
    complete(revoked["id"])
    assert len(sent) == 1

    reminder_runtime.send_reminders()
    with e.h.ctx.session() as session:
        assert session.get(cm.SoloImDelivery, blocked_condition["id"]).state == "cancelled"
        assert session.get(cm.SoloImDelivery, cross_condition["id"]).state == "done"
        session.get(cm.SoloImDelivery, reminder["id"]).received_at = 1
    sent.clear()
    reminder_runtime.send_reminders()
    reminder_runtime.send_reminders()
    assert [(inst, msg.sender_id, msg.text) for inst, msg in sent] == [
        (installation, "bound-user", "记得检查 LDAP"),
    ]

    with e.h.ctx.session() as session:
        session.get(cm.SoloImDelivery, retry_reminder).received_at = 1
    with monkeypatch.context() as broken:
        def offline(*_args):
            raise RuntimeError("test platform unavailable")
        broken.setattr(router.supervisor, "send", offline)
        reminder_runtime.send_reminders()
    retry_path = f"{followups}/{retry_reminder}/retry"
    rows = client.get(followups, headers=user["headers"]).json()["result"]
    assert next(row for row in rows if row["id"] == retry_reminder)["report_state"] == "failed"
    assert client.post(retry_path, headers=user["headers"]).json()["result"] == {"sent": True}
    assert sent[-1][1].text == "等待重试的回报"
    assert client.post(retry_path, headers=user["headers"]).status_code == 404


@pytest.mark.parametrize("channel_type", ["weaver", "dingtalk"])
@pytest.mark.parametrize("question", [False, True])
def test_personal_private_im_runs_on_node_without_polling_desktop(monkeypatch, channel_type, question):
    from awb_cp.team.core import iso

    harness = TeamHarness()
    monkeypatch.setattr(harness.service, "public_base_url", lambda: "https://beatrice.example")
    monkeypatch.setitem(ce.VALIDATORS, "dingtalk", lambda _: None)
    harness.service.set_channel_settings({channel_type: True, "weaver_bridge_token": "test-bridge-token"})
    user = harness.add_user("solo-owner")
    other = harness.add_user("another")
    router = harness.ctx.services["channels"]
    router.spawn = lambda fn: fn()
    sent = []
    monkeypatch.setattr(router.supervisor, "send", lambda installation, out: sent.append((installation, out)))
    monkeypatch.setattr(router.supervisor, "call", lambda *args: None)
    device = {"device_id": "e" * 64}
    endpoint = "/team/v1/me/im"
    config = ({"app_key": "solo-key", "app_secret": "solo-secret"} if channel_type == "dingtalk" else
              {"robot_token": "solo-robot-token", "callback_secret": "solo-callback-secret"})
    connected = harness.client.post(endpoint, headers=user["headers"], json={
        **device, "channel_type": channel_type, "config": config, "working_dir": "awb://docs", "engine": "codex",
    })
    assert connected.status_code == 200, connected.text
    installation = connected.json()["result"]["id"]
    with harness.ctx.session() as session:
        session.add(tm.TeamChannelUserBinding(installation_id=installation, external_user_id="bound-user",
                                              user_id=user["id"], space_id="", created_at=iso()))

    approved = False
    node_restarted = False
    reply_text = "测试工程师" if question else None
    expected = ({"kind": "ask_user_question", "answers": {"assignee": "测试工程师"}}
                if question else {"decision": "accept"})
    request = ({
        "kind": "ask_user_question",
        "request": {"params": {"arguments": {"questions": [{"id": "assignee", "question": "改派给谁？"}]}}},
    } if question else {
        "kind": "item/commandExecution/requestApproval",
        "request": {"params": {"command": "pwd", "cwd": "/workspace"}},
    })

    def node(_node_id, method, args):
        nonlocal approved
        if method == "solo_im_turn_start":
            assert args["user_id"] == user["id"]
            assert args["workspace"] == "docs" and args["prompt"].endswith("查团队空间")
            assert args["team_token"].startswith("tst_")
            return {"accepted": True}
        if method == "solo_im_turn_reply":
            assert args["request_id"] == "request-1" and args["response"] == expected
            approved = True
            return {"accepted": True}
        assert method == "solo_im_turn_status"
        if node_restarted:
            return {"lost": True}
        return {"events": [{"type": "tool_use", "tool": "beatrice_team", "call_id": "1", "content": ""}],
                "pending": {} if approved else {"request-1": request},
                "result": {"output": "查到了", "failure_reason": None, "interrupted": False} if approved else None}

    harness.node_handler = node
    assert router.handle(ce.InboundMessage(
        installation_id=installation, message_id="direct", chat_id="direct", chat_type=ce.P2P,
        sender_id="bound-user", text="查团队空间",
    )).outcome == ce.INGESTED
    runtime = harness.ctx.services["solo_im_runtime"]
    for _ in range(4):
        runtime.tick()
    assert len(sent) == 1 and ("直接在这里回复" if question else "等待批准") in sent[0][1].text
    pending = harness.client.get(endpoint + "/runtime", headers=user["headers"],
                                 params={**device, "active": True}).json()["result"]
    assert len(pending) == 1
    assert pending[0]["waiting_for_approval"] is (not question)
    assert bool(pending[0]["pending_question"]) is question
    code = runtime.approval_code(pending[0]["id"], "request-1")
    assert router.handle(ce.InboundMessage(
        installation_id=installation, message_id="other-approval", chat_id="direct", chat_type=ce.P2P,
        sender_id="intruder", text=reply_text or f"/allow {code}",
    )).outcome == ce.DROPPED
    assert not approved
    router.handle(ce.InboundMessage(
        installation_id=installation, message_id="correct-approval", chat_id="direct", chat_type=ce.P2P,
        sender_id="bound-user", text=reply_text or f"/allow {code}",
    ))
    assert not approved
    runtime.tick()
    runtime.tick()
    assert approved and (sent[-1][0], sent[-1][1].text) == (installation, "查到了")

    assert harness.client.post(endpoint + "/poll", headers=user["headers"], json=device).json()["result"] == []
    history = harness.client.get(endpoint + "/runtime", headers=user["headers"], params=device).json()["result"]
    assert len(history) == 1 and history[0]["question"] == "查团队空间" and history[0]["text"] == "查到了"
    assert history[0]["events"][0]["tool"] == "beatrice_team"
    assert [row["text"] for row in history[0]["answers"]] == ([reply_text] if question else [])
    assert harness.client.get(endpoint + "/runtime", headers=other["headers"], params=device).json()["result"] == []
    assert harness.client.get(endpoint + "/runtime", headers=user["headers"], params={
        **device, "after_time": history[0]["sync_at"], "after_id": history[0]["id"],
    }).json()["result"] == []

    from awb_cp import models as cm

    path = endpoint + f"/runtime/{history[0]['session_id']}/followups"
    response = harness.client.post(path, headers=user["headers"], json={
        "at": iso_after(120), "text": "查团队空间", "run_prompt": True,
    })
    assert response.status_code == 200, response.text
    reminder_id = response.json()["result"]["id"]
    with harness.ctx.session() as session:
        session.get(cm.SoloImDelivery, reminder_id).received_at = 1
    runtime.tick()
    runtime.tick()
    node_restarted = True
    sent.clear()
    runtime.tick()
    assert not sent
    assert harness.client.get(endpoint + "/runtime", headers=user["headers"],
                              params={**device, "active": True}).json()["result"] == []
    completed = harness.client.get(endpoint + "/runtime", headers=user["headers"], params=device).json()["result"]
    lost = next(record for record in completed if record["id"] != history[0]["id"])
    assert lost["session_id"] == history[0]["session_id"]
    assert lost["delivery_state"] == "failed" and lost["failure_reason"] == "solo_im_runtime_lost"
    [reminder] = harness.client.get(path, headers=user["headers"]).json()["result"]
    assert reminder["id"] == reminder_id and reminder["report_state"] == "failed"
