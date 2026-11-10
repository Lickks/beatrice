"""泛微 E10 渠道适配器（ADR-0043）：回调翻译、发消息参数、桥接插件往返、回调到回复的整条链路。钉钉见 test_team_channel_dingtalk.py。"""

from __future__ import annotations

import base64
import functools
import json
import re
import threading
from types import SimpleNamespace
from typing import Any

import pytest

from awb_cp.team import channel_dingtalk as dt
from awb_cp.team import channel_engine as ce
from awb_cp.team import channel_weaver as wv
import team_harness
from team_harness import TeamHarness
from test_team_channels import BOTH, _fake_dingtalk, api, setup

SECRET = "weaver-callback-secret"


@pytest.fixture(autouse=True)
def _env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(team_harness, "Settings", functools.partial(team_harness.Settings,
                                                                     public_base_url="http://cp.test/"))
    monkeypatch.setenv("AWB_CHANNEL_TEST", "1")
    monkeypatch.setattr(dt, "http_json", _fake_dingtalk)
    bridge = wv.Bridge()
    bridge.poll_wait = 0.05
    monkeypatch.setattr(wv, "BRIDGE", bridge)


# ---------------------------------------------------------------------------
# 泛微：回调翻译
# ---------------------------------------------------------------------------


def _cb(event: str = "7", text: str = "你好", **extra: Any) -> dict[str, Any]:
    msg = {"sname": "张三", "scid": "c1", "suid": "u1", "dt": [{"txt": {"v": text}}]}
    msg.update(extra.pop("msg", {}))
    return {"robotUid": "r1", "robotName": "小E", "eventType": event, "msgSource": "0", "msgIds": [101],
            "msg": json.dumps(msg), **extra}


def test_weaver_callback_direct_and_group() -> None:
    p2p = wv.parse_callback(_cb(text="第一行\n第二行"), "inst")
    assert p2p is not None and p2p.msg.chat_type == ce.P2P and p2p.msg.chat_id == "c1:u1"
    assert p2p.msg.sender_id == "c1:u1" and p2p.msg.text == "第一行\n第二行" and p2p.msg.message_id == "101"
    # 群里：去掉 @机器人名 和 ":@机器人uid;"，这样打头的 /new 认得出来
    group = wv.parse_callback(_cb("8", "@小E :@r1; /new 换个话题", msgSource=1, groupId=900), "inst")
    assert group.msg.chat_type == ce.GROUP and group.msg.chat_id == "900" and group.msg.text == "/new 换个话题"
    assert group.msg.addressed_to_bot and group.group_id == "900"
    # 不处理的：群里普通消息事件、机器人自己发的、没消息 id、什么都没有
    assert wv.parse_callback(_cb("104"), "inst") is None
    assert wv.parse_callback(_cb(msg={"suid": "r1"}), "inst") is None
    assert wv.parse_callback({**_cb(), "msgIds": []}, "inst") is None
    assert wv.parse_callback(_cb(text=" "), "inst") is None


def test_weaver_callback_files_and_quote_id() -> None:
    cb = wv.parse_callback(_cb(text="", msg={"dt": [{"img": {"src": 55, "t": "image/png"}},
                                                    {"file": {"id": "66", "src": "66", "nm": "a.pdf", "s": "12"}}],
                                             "rmsg": {"id": 99}}), "inst")
    assert [(f.file_id, f.image, f.name) for f in cb.files] == [("55", True, ""), ("66", False, "a.pdf")]
    assert cb.quoted_id == "99" and cb.msg.text == ""


def test_weaver_send_params() -> None:
    direct = wv.send_params("tok", ce.OutboundMessage(chat_id="c1:u1", text="hi", sender_id="c1:u1"))
    assert direct == [(wv.IM_SEND_SINGLE, {"robotToken": "tok", "txt": "hi", "txtAsMK": 1,
                                           "reciver": {"cid": "c1", "uid": "u1"}})]
    group = wv.send_params("tok", ce.OutboundMessage(
        chat_id="900", chat_type=ce.GROUP, text="a" * 4500, reply_to="101", sender_id="c1:u1", sender_name="张三"))
    assert [u for u, _ in group] == [wv.IM_SEND_GROUP, wv.IM_SEND_GROUP]
    first, second = group[0][1], group[1][1]
    assert first["rMsgId"] == "101" and first["atUsers"] == [{"cid": "c1", "uid": "u1"}]
    assert first["txt"].startswith("@张三 a") and "rMsgId" not in second and second["groupId"] == "900"
    # 群里的绑定链接私聊发给本人
    link = wv.send_params("tok", ce.OutboundMessage(chat_id="900", chat_type=ce.GROUP, text="x",
                                                    direct_user_id="c1:u1"))
    assert link[0][0] == wv.IM_SEND_SINGLE
    with pytest.raises(RuntimeError, match="IM identity"):
        wv.send_params("tok", ce.OutboundMessage(chat_id="u1", text="x", sender_id="u1"))


# ---------------------------------------------------------------------------
# 泛微：桥接
# ---------------------------------------------------------------------------


class FakePlugin:
    """在后台线程里扮演 E10 里的桥接插件：取指令、按 op 回结果。"""

    def __init__(self, bridge: wv.Bridge, answer: Any = None) -> None:
        self.bridge, self.answer = bridge, answer or (lambda cmd: {"ok": True, "data": '{"actionMsg":{"code":0}}'})
        self.commands: list[dict[str, Any]] = []
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._loop, daemon=True)

    def __enter__(self) -> "FakePlugin":
        self.bridge.poll()  # 先轮询一次：算在线
        self.thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self.stop.set()
        self.thread.join(2)

    def _loop(self) -> None:
        while not self.stop.is_set():
            for cmd in self.bridge.poll():
                self.commands.append(cmd)
                self.bridge.deliver({"id": cmd["id"], **self.answer(cmd)})


def test_bridge_round_trip_offline_and_failures() -> None:
    bridge = wv.Bridge()
    bridge.poll_wait = 0.05
    with pytest.raises(wv.BridgeOffline):
        bridge.im(wv.IM_SEND_SINGLE, {})
    with FakePlugin(bridge, lambda c: {"ok": True, "data": '{"data":{"x":1},"actionMsg":{"code":0}}'}) as plugin:
        assert bridge.im(wv.IM_QUERY_MESSAGES, {"a": 1}) == {"x": 1}
        assert plugin.commands[0]["op"] == "im" and plugin.commands[0]["param"] == {"a": 1}
    with FakePlugin(bridge, lambda c: {"ok": True, "data": '{"actionMsg":{"code":7,"message":"bad"}}'}):
        with pytest.raises(wv.BridgeFailed, match="IM error 7"):
            bridge.im(wv.IM_SEND_GROUP, {})
    with FakePlugin(bridge, lambda c: {"ok": False, "unavailable": True, "error": "instance does not exist"}):
        with pytest.raises(wv.BridgeOffline):
            bridge.call({"op": "im"})


def test_bridge_offline_after_grace() -> None:
    bridge = wv.Bridge()
    now = [1000.0]
    bridge.clock = lambda: now[0]
    bridge.poll_wait = 0.01
    bridge.poll()
    assert bridge.online()
    now[0] += wv.ONLINE_GRACE_SEC + 1
    assert not bridge.online()


def _weaver_setup() -> SimpleNamespace:
    x = setup()
    x.h.ctx.services["channels"].spawn = lambda fn: fn()
    x.winst = api(x, "POST", f"/v1/employees/{x.emp}/channels", x.alice, {
        "channel_type": "weaver", "config": {"robot_token": "robot-tok", "callback_secret": SECRET}})["id"]
    return x


def test_weaver_bridge_endpoints_need_token() -> None:
    x = _weaver_setup()
    c = x.h.client
    assert c.get("/team/hooks/weaver/bridge/poll").status_code == 401
    assert c.get("/team/hooks/weaver/bridge/poll", headers={"Authorization": "Bearer wrong"}).status_code == 401
    auth = {"Authorization": "Bearer " + BOTH["weaver_bridge_token"]}
    r = c.get("/team/hooks/weaver/bridge/poll", headers=auth)
    assert r.status_code == 200 and r.json() == {"commands": []} and wv.BRIDGE.online()
    assert c.post("/team/hooks/weaver/bridge/results", headers=auth, json={"id": "nope", "ok": True}).status_code == 204
    # 平台关掉后插件也取不到活
    x.h.service.set_channel_settings({"weaver": False})
    assert c.get("/team/hooks/weaver/bridge/poll", headers=auth).status_code == 404


def test_weaver_callback_to_reply_through_bridge() -> None:
    x = _weaver_setup()
    c = x.h.client
    assert c.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": "wrong-secret"}).status_code == 401

    def answer(cmd: dict[str, Any]) -> dict[str, Any]:
        if cmd["op"] == "download":
            return {"ok": True, "data": base64.b64encode(b"PNG!").decode(), "name": "p.png", "mime": "image/png"}
        if cmd["url"] == wv.IM_QUERY_MESSAGES:
            detail = {"id": 99, "senderName": "李四", "fromUid": "u2", "msg": json.dumps({"dt": [{"txt": {"v": "原话"}}]})}
            return {"ok": True, "data": json.dumps({"data": {"details": [detail]}, "actionMsg": {"code": 0}})}
        if cmd["url"] == wv.IM_GROUP_MESSAGES:
            datas = [{"m": "98", "n": "王五", "uid": "u3", "c": "前面的话[img]"}, {"m": "102", "n": "张三", "c": "本条"}]
            return {"ok": True, "data": json.dumps({"data": {"datas": json.dumps(datas)}, "actionMsg": {"code": 0}})}
        return {"ok": True, "data": '{"actionMsg":{"code":0}}'}

    with FakePlugin(wv.BRIDGE, answer) as plugin:
        # 第一次：没关联账号 → 私聊发绑定链接；记下机器人 id 和名字
        r = c.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": SECRET})
        assert r.status_code == 200 and r.json() == {"code": 0}
        sent = [cmd["param"] for cmd in plugin.commands if cmd.get("url") == wv.IM_SEND_SINGLE]
        token = re.search(r"token=([\w-]+)", sent[-1]["txt"]).group(1)
        assert sent[-1]["reciver"] == {"cid": "c1", "uid": "u1"} and sent[-1]["robotToken"] == "robot-tok"
        view = api(x, "GET", f"/v1/employees/{x.emp}/channels", x.alice)
        weaver = next(v for v in view if v["channel_type"] == "weaver")
        assert weaver["bot_name"] == "小E" and weaver["config"]["robot_uid"] == "r1"
        r = c.post("/team/channel-bind", json={"token": token, "username": "alice", "password": "pw-alice"})
        assert r.status_code == 200, r.text
        # 群里 @ 它、引用一条消息、带一张图：上下文、附件进对话
        cb = _cb("8", "@小E 看看这个", msgSource=1, groupId=900, msgIds=[102],
                 msg={"dt": [{"txt": {"v": "@小E 看看这个"}}, {"img": {"src": 55}}], "rmsg": {"id": 99}})
        assert c.post("/team/hooks/weaver/callback", json=cb, headers={"secret": SECRET}).status_code == 200
    from awb_cp.team import models as tm
    from sqlalchemy import select

    with x.h.ctx.session() as s:
        message = s.scalars(select(tm.TeamChatMessage).where(tm.TeamChatMessage.role == "user")
                            .order_by(tm.TeamChatMessage.created_at.desc())).first()
        assert "<recent_context count=\"1\">\n[王五]: 前面的话[图片]\n</recent_context>" in message.content
        assert "> **李四:**\n>\n> 原话" in message.content and message.content.endswith("：看看这个")
        assert message.content.index("recent_context") < message.content.index("李四")
        delivery = s.scalars(select(tm.TeamChannelRunDelivery)).one()
        assert (delivery.chat_type, delivery.sender_id, delivery.sender_name, delivery.reply_to) == \
            ("group", "c1:u1", "张三", "102")
    assert any(cmd["op"] == "download" and cmd["file_id"] == "55" for cmd in plugin.commands)
