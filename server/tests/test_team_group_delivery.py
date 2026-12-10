"""Run the normal Team APIs through both existing group adapters, without sending to real groups."""
from __future__ import annotations

import json

import pytest
from sqlalchemy import select

from awb_cp.team import channel_dingtalk as ding, channel_weaver as weaver, group_delivery as delivery, models as tm
from awb_cp.team.core import iso, iso_after
from test_team_channels import _env, api, setup  # noqa: F401


def configure_groups(monkeypatch):
    x = setup()
    stamp = iso()
    with x.h.ctx.session() as session:
        for channel, secrets in (
            ("dingtalk", {"app_secret": "ding-secret"}),
            ("weaver", {"robot_token": "weaver-token"}),
        ):
            session.add(tm.TeamChannelInstallation(
                id=channel, space_id="tsp", employee_id=x.emp, channel_type=channel, app_id=channel,
                config_json={"app_key": "ding-key"} if channel == "dingtalk" else {},
                secrets_json=secrets, installer_id=x.alice["id"], created_at=stamp, updated_at=stamp,
            ))
        session.add(tm.TeamChannelGroupPresence(
            installation_id="dingtalk", conversation_id="ding-group", space_id="tsp", title="钉钉项目群",
            created_at=stamp, updated_at=stamp,
        ))
        session.add(tm.TeamChannelChatBinding(
            id="weaver-binding", installation_id="weaver", space_id="tsp", external_chat_id="weaver-group",
            chat_type="group", chat_id="chat-test", created_at=stamp, updated_at=stamp,
        ))
    sent = []

    def ding_api(key, secret, path, params):
        assert key == params["robotCode"] == "ding-key" and secret == "ding-secret"
        sent.append((path, params["openConversationId"], json.loads(params["msgParam"])["text"]))
        return {"processQueryKey": "confirmed"}

    def weaver_im(path, params, **_):
        if path == weaver.IM_GROUP_INFO:
            return {"datas": [{"groupinfo": {"group_id": "weaver-group", "name": "泛微进展群"}}]}
        sent.append((path, params["groupId"], params["txt"]))
        return {}

    monkeypatch.setattr(ding, "api", ding_api)
    monkeypatch.setattr(weaver, "GROUPS", weaver.GroupDirectory())
    monkeypatch.setattr(weaver.BRIDGE, "im", weaver_im)
    candidates = api(x, "GET", f"/v1/spaces/tsp/employees/{x.emp}/group-destinations", x.alice)
    assert {item["name"] for item in candidates} == {"钉钉项目群", "泛微进展群"}
    refs = [{key: item[key] for key in ("installation_id", "group_id")} for item in candidates]
    return x, refs, sent


def node(x, path, body, status=200):
    response = x.h.client.post(f"/team/node/v1/{path}", json=body, headers=x.h.default_node["headers"])
    assert response.status_code == status, response.text
    return response.json().get("result")


def start_run(x):
    commands = node(x, "poll", {"resources": None, "runs": []})["commands"]
    dispatch = next(command["run"] for command in commands if command["type"] == "run")
    x.h.start_dispatch(dispatch, {"work_dir": "/w"})
    return dispatch


def schedule(x, source, refs):
    if source.startswith("autopilot"):
        rule = api(x, "POST", "/v1/spaces/tsp/autopilots", x.alice, {
            "title": "每周简报", "description": "发一条催交", "assignee_type": "employee", "assignee_id": x.emp,
            "execution_mode": source.split(":")[1], "group_targets": refs,
        })
        return api(x, "POST", f"/v1/autopilots/{rule['id']}/trigger", x.alice)
    issue = api(x, "POST", "/v1/spaces/tsp/issues", x.alice, {
        "title": "检查当前进度", "description": "发一条催交", "assignee_type": "employee", "assignee_id": x.emp,
        **({"group_targets": refs} if source == "issue" else {"suppress_run": True}),
    })
    if source == "wakeup":
        wakeup = api(x, "POST", f"/v1/issues/{issue['id']}/wakeups", x.alice, {
            "employee_id": x.emp, "instruction": "发一条催交", "kind": "at", "at": iso_after(3600),
            "group_targets": refs,
        })
        return api(x, "POST", f"/v1/issues/{issue['id']}/wakeups/{wakeup['id']}/trigger", x.alice)
    return issue


@pytest.mark.parametrize("source", ["issue", "autopilot:run_only", "autopilot:create_issue", "wakeup"])
def test_group_send_uses_the_saved_destination_for_each_run_source(monkeypatch, source):
    x, refs, sent = configure_groups(monkeypatch)
    rule = schedule(x, source, refs)
    dispatch = start_run(x)
    token = dispatch["run_token"]
    listed = node(x, "tools/list", {"token": token, "category": "issue"})
    assert delivery.TOOL in {tool["name"] for tool in listed["tools"]}
    call = {"token": token, "name": delivery.TOOL, "args": {"text": "请在今天下班前补交。"}}
    node(x, "tool", {**call, "args": {"text": "😀" * 3000}}, 400)
    node(x, "tool", {**call, "args": {"text": "hello", "group_id": "other-group"}}, 400)
    result = node(x, "tool", call)
    assert {row["state"] for row in result["groups"]} == {"sent"}
    assert node(x, "tool", call) == result
    assert sorted(sent) == sorted([
        ("/v1.0/robot/groupMessages/send", "ding-group", "请在今天下班前补交。"),
        (weaver.IM_SEND_GROUP, "weaver-group", "请在今天下班前补交。"),
    ])
    assert any(event["type"] == "run:updated" and event["payload"]["group_delivery"] == result["groups"]
               for event in x.h.events_for(x.alice, "run:"))
    if source.startswith("autopilot"):
        history = api(x, "GET", f"/v1/autopilots/{rule['autopilot_id']}/runs", x.alice)
        assert history[0]["group_delivery"] == result["groups"]


def test_group_send_rechecks_destinations_records_unknown_and_does_not_resend(monkeypatch):
    x, refs, sent = configure_groups(monkeypatch)
    bad = {**refs[0], "group_id": "new-group"}
    api(x, "POST", "/v1/spaces/tsp/issues", x.alice, {
        "title": "坏群", "assignee_type": "employee", "assignee_id": x.emp, "group_targets": [bad],
    }, status=400)
    schedule(x, "issue", refs)
    dispatch = start_run(x)
    with x.h.ctx.session() as session:
        session.get(tm.TeamChannelInstallation, "dingtalk").status = "revoked"

    def late(*_args, **_kwargs):
        raise TimeoutError("callback timed out")

    monkeypatch.setattr(weaver.BRIDGE, "im", late)
    call = {"token": dispatch["run_token"], "name": delivery.TOOL, "args": {"text": "请补交。"}}
    result = node(x, "tool", call)
    assert {row["platform"]: (row["state"], row["reason"]) for row in result["groups"]} == {
        "dingtalk": ("failed", "destination_unavailable"),
        "weaver": ("unconfirmed", "receipt_unconfirmed"),
    }
    with x.h.ctx.session() as session:
        run = session.scalar(select(tm.TeamRun).where(tm.TeamRun.id == dispatch["run_id"]))
        assert delivery.results(session, run) == result["groups"]
    assert node(x, "tool", call) == result
    assert not sent
