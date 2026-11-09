"""Team · 聊天工具渠道（ADR-0043）：W-1152 ~ W-1154。

lab 的控制面配了 AWB_CHANNEL_SECRET_KEY 和 AWB_CHANNEL_TEST=1：钉钉、泛微只能存连接配置（还没接通），
另有一个测试渠道，用公开入口 ``/team/hooks/channel-test/{连接}`` 塞入站消息、读机器人发出去的消息，
走完绑定 → 消息进对话 → 数字员工跑完 → 结果发回的整条链路。只经控制面对外接口。
"""

from __future__ import annotations

import re
import time
from typing import Any

import pytest

from lab import CP_URL, PASSWORD, USER, Cp, Node, acc_name, http
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_tools import ENGINES, RUN_TIMEOUT, team_space

SECRET = "acc-test-channel-secret"


def connect_test(node: Node, emp: dict[str, Any]) -> str:
    return must(team("POST", f"/employees/{emp['id']}/channels", node,
                     {"channel_type": "test", "config": {"secret": SECRET}}), "连测试渠道")["id"]


def inbound(inst: str, text: str, *, sender: str = "acc-u1", chat: str = "acc-c1", chat_type: str = "p2p",
            addressed: bool = False, mid: str | None = None) -> dict[str, Any]:
    r = http("POST", f"{CP_URL}/team/hooks/channel-test/{inst}/inbound", headers={"X-Channel-Test-Secret": SECRET},
             json_body={"message_id": mid or acc_name("m"), "chat_id": chat, "chat_type": chat_type,
                        "sender_id": sender, "text": text, "addressed_to_bot": addressed})
    assert r.ok, f"塞入站消息失败: {r.status} {r.body!r:.400}"
    return r.result


def outbox(inst: str) -> list[dict[str, Any]]:
    r = http("GET", f"{CP_URL}/team/hooks/channel-test/{inst}/outbox", headers={"X-Channel-Test-Secret": SECRET})
    assert r.ok, f"读发件箱失败: {r.status} {r.body!r:.400}"
    return r.result


def bind_marcus(inst: str, sender: str = "acc-u1") -> None:
    res = inbound(inst, "你好", sender=sender)
    assert res["outcome"] == "needs_binding", res
    link = outbox(inst)[-1]["text"]
    url = re.search(r"(http\S+/team/channel-bind\?token=\S+)", link).group(1)
    page = http("GET", url)
    assert page.status == 200, page.status
    token = url.split("token=", 1)[1]
    r = http("POST", f"{CP_URL}/team/channel-bind", json_body={"token": token, "username": USER, "password": PASSWORD})
    assert r.ok, f"绑定失败: {r.status} {r.body!r:.300}"


@pytest.mark.case("W-1152")
def test_connection_management(cp: Cp, me: Node) -> None:
    cfg = must(team("GET", "/channels/config", me), "读渠道开关")
    assert cfg["enabled"] is True and [t["type"] for t in cfg["types"]] == ["dingtalk", "weaver"], cfg
    with space_with_employees(cp, me) as (sid, made):
        emp, other = new_employee(me, sid, made), new_employee(me, sid, made)
        path = f"/employees/{emp['id']}/channels"
        r = team("POST", path, me, {"channel_type": "weaver", "config": {"robot_token": "t", "callback_secret": "short"}})
        assert (r.status, r.body.get("code")) == (400, "team_channel_field_invalid"), r.body
        ding = {"channel_type": "dingtalk", "config": {"app_key": acc_name("ak"), "app_secret": "acc-sk-plain"}}
        view = must(team("POST", path, me, ding), "连钉钉")
        assert view["config"] == {"app_key": ding["config"]["app_key"]}, view
        assert view["connection"]["state"] == "unsupported", view
        weaver = must(team("POST", path, me, {"channel_type": "weaver",
                                              "config": {"robot_token": "acc-rt", "callback_secret": "acc-cb-secret"}}),
                      "连泛微")
        assert weaver["config"] == {}, weaver
        assert team("POST", path, me, ding).body.get("code") == "team_channel_already_connected"
        r = team("POST", f"/employees/{other['id']}/channels", me, ding)
        assert r.body.get("code") == "team_channel_app_in_use", r.body
        listed = must(team("GET", f"/spaces/{sid}/channels", me), "列空间连接")
        assert sorted(c["channel_type"] for c in listed) == ["dingtalk", "weaver"]
        assert "acc-sk-plain" not in str(listed) and "acc-cb-secret" not in str(listed)
        must(team("DELETE", f"/channels/{view['id']}", me), "断开钉钉")
        assert [c["channel_type"] for c in must(team("GET", path, me), "列员工连接")] == ["weaver"]
        must(team("POST", f"/employees/{other['id']}/channels", me, ding), "另一名员工改用这个 AppKey")


@pytest.mark.case("W-1153")
def test_inbound_pipeline_binding_commands_and_group(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        inst = connect_test(me, emp)
        bind_marcus(inst)
        res = inbound(inst, "acc 第一条", mid="acc-dup-1")
        assert res["outcome"] == "ingested" and res["run_id"], res
        assert inbound(inst, "acc 第一条", mid="acc-dup-1")["drop_reason"] == "duplicate"
        chat = must(team("GET", f"/chats/{res['chat_id']}/messages?limit=50", me), "读对话")["messages"]
        assert [m["content"] for m in chat if m["role"] == "user"] == ["acc 第一条"]

        started = inbound(inst, "/new")
        assert started["outcome"] == "chat_started" and started["chat_id"] != res["chat_id"], started
        assert inbound(inst, "/clear")["outcome"] == "fresh_pending"
        assert inbound(inst, "/issue")["outcome"] == "issue_usage"
        title = acc_name("issue")
        made_issue = inbound(inst, f"/issue {title}\nacc 描述")
        assert made_issue["issue_identifier"], made_issue
        assert outbox(inst)[-1]["text"].startswith(f"✅ 已创建任务 {made_issue['issue_identifier']}")
        issues = must(team("GET", f"/spaces/{sid}/issues?limit=50", me), "列任务")["issues"]
        hit = next(i for i in issues if i["title"] == title)
        assert (hit["assignee_type"], hit["assignee_id"]) == ("employee", emp["id"]), hit

        assert inbound(inst, "群里闲聊", chat="acc-g1", chat_type="group")["drop_reason"] == "not_addressed"
        grp = inbound(inst, "群里叫你", chat="acc-g1", chat_type="group", addressed=True)
        assert grp["outcome"] == "ingested", grp
        view = must(team("GET", f"/chats/{grp['chat_id']}", me), "读群对话")
        assert view["user_id"] == str(me.login["user"]["id"])  # 群会话归连接机器人的人
        msgs = must(team("GET", f"/chats/{grp['chat_id']}/messages?limit=50", me), "读群对话消息")["messages"]
        assert msgs[0]["content"].endswith("：群里叫你"), msgs[0]

        must(team("DELETE", f"/channels/{inst}", me), "断开")
        assert inbound(inst, "断开后")["drop_reason"] == "revoked_installation"


@pytest.mark.case("W-1154")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_run_result_goes_back_to_platform(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        inst = connect_test(me, emp)
        bind_marcus(inst)
        res = inbound(inst, "这一条只回复 acc-pong 这几个字，不要别的。", mid="acc-ask-1")
        assert res["outcome"] == "ingested", res
        deadline, sent = time.time() + RUN_TIMEOUT, []
        while time.time() < deadline:
            sent = [m for m in outbox(inst) if m["reply_to"] == "acc-ask-1"]
            if sent:
                break
            time.sleep(3)
        assert sent, f"{RUN_TIMEOUT}s 内结果没发回平台"
        assert "acc-pong" in sent[0]["text"] and sent[0]["chat_id"] == "acc-c1", sent[0]
        replies = [m for m in must(team("GET", f"/chats/{res['chat_id']}/messages?limit=50", me), "读对话")["messages"]
                   if m["role"] == "assistant"]
        assert replies and "acc-pong" in replies[0]["content"], replies
