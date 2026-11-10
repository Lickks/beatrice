"""Team · 聊天工具渠道（ADR-0043）：W-1152 ~ W-1155、W-1158。

钉钉、泛微由管理端「聊天工具渠道」开关打开（用例经管理端接口打开，收尾还原）。
lab 的控制面配了 AWB_CHANNEL_TEST=1，另有一个测试渠道，用公开入口 ``/team/hooks/channel-test/{连接}`` 塞入站消息、读机器人发出去的消息，
走完绑定 → 消息进对话 → 数字员工跑完 → 结果发回的整条链路。
泛微（W-1158）由用例自己扮演 E10：往 ``/team/hooks/weaver/callback`` 发机器人回调，在后台线程里扮演桥接插件长轮询取指令、回结果。
钉钉要真的钉钉企业应用，不写端到端，由 ``server/tests/test_team_channel_adapters.py`` 覆盖。只经控制面对外接口。
"""

from __future__ import annotations

import json
import re
import threading
import time
from contextlib import contextmanager
from typing import Any, Iterator

import pytest

from lab import CP_URL, PASSWORD, USER, Cp, Node, acc_name, http
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_tools import ENGINES, RUN_TIMEOUT, team_space

SECRET = "acc-test-channel-secret"
BRIDGE_TOKEN = "acc-weaver-bridge-token-0001"


@contextmanager
def platforms(cp: Cp, **switches: bool) -> Iterator[str | None]:
    """临时改管理端的平台开关，收尾还原成原来的样子。打开泛微时还没有桥接令牌就临时配一个，返回它（收尾清掉）。"""
    before = cp.must("admin_channel_settings_get")
    patch: dict[str, Any] = dict(switches)
    own_token = bool(switches.get("weaver")) and not before["weaver_bridge_token_configured"]
    if own_token:
        patch["weaver_bridge_token"] = BRIDGE_TOKEN
    try:
        cp.must("admin_channel_settings_set", patch)
        yield BRIDGE_TOKEN if own_token else None
    finally:
        restore: dict[str, Any] = {"dingtalk": before["dingtalk"], "weaver": before["weaver"]}
        if own_token:
            restore["weaver_bridge_token"] = ""
        cp.must("admin_channel_settings_set", restore)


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
    url = re.search(r"(http\S+/team/channel-bind\?token=[\w-]+)", link).group(1)  # 链接在 Markdown 的 [..](..) 里
    page = http("GET", url)
    assert page.status == 200, page.status
    token = url.split("token=", 1)[1]
    r = http("POST", f"{CP_URL}/team/channel-bind", json_body={"token": token, "username": USER, "password": PASSWORD})
    assert r.ok, f"绑定失败: {r.status} {r.body!r:.300}"


@pytest.mark.case("W-1152")
def test_connection_management(cp: Cp, me: Node) -> None:
    with platforms(cp, dingtalk=True, weaver=True), space_with_employees(cp, me) as (sid, made):
        cfg = must(team("GET", "/channels/config", me), "读渠道开关")
        assert cfg["enabled"] is True and [t["type"] for t in cfg["types"]] == ["dingtalk", "weaver"], cfg
        emp, other = new_employee(me, sid, made), new_employee(me, sid, made)
        path = f"/employees/{emp['id']}/channels"
        r = team("POST", path, me, {"channel_type": "weaver", "config": {"robot_token": "t", "callback_secret": "short"}})
        assert (r.status, r.body.get("code")) == (400, "team_channel_field_invalid"), r.body
        # 钉钉连接时当场换一次令牌（Multica 同）：假的 AppKey / AppSecret 直接被拒，什么都不存
        ding = {"channel_type": "dingtalk", "config": {"app_key": acc_name("ak"), "app_secret": "acc-sk-plain"}}
        r = team("POST", path, me, ding)
        assert (r.status, r.body.get("code")) == (400, "team_channel_credentials_invalid"), r.body
        assert must(team("GET", path, me), "列员工连接") == []
        secret = acc_name("cb-secret")
        weaver = {"channel_type": "weaver", "config": {"robot_token": "acc-rt", "callback_secret": secret}}
        view = must(team("POST", path, me, weaver), "连泛微")
        assert view["config"] == {} and view["bot_name"] == "", view
        assert team("POST", path, me, weaver).body.get("code") == "team_channel_already_connected"
        r = team("POST", f"/employees/{other['id']}/channels", me, weaver)
        assert r.body.get("code") == "team_channel_app_in_use", r.body
        listed = must(team("GET", f"/spaces/{sid}/channels", me), "列空间连接")
        assert [c["channel_type"] for c in listed] == ["weaver"]
        assert "acc-rt" not in str(listed) and secret not in str(listed)
        must(team("DELETE", f"/channels/{view['id']}", me), "断开泛微")
        assert must(team("GET", path, me), "列员工连接") == []
        must(team("POST", f"/employees/{other['id']}/channels", me, weaver), "另一名员工改用这个回调密钥")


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


@pytest.mark.case("W-1155")
def test_admin_platform_switch(cp: Cp, me: Node) -> None:
    # 借 platforms 配好泛微桥接令牌（收尾还原），再把两个平台都关掉
    with platforms(cp, dingtalk=False, weaver=True), space_with_employees(cp, me) as (sid, made):
        cp.must("admin_channel_settings_set", {"weaver": False})
        view = cp.must("admin_channel_settings_get")
        assert (view["dingtalk"], view["weaver"], view["public_base_url_configured"]) == (False, False, True), view
        assert must(team("GET", "/channels/config", me), "读渠道开关") == {"enabled": False, "types": []}
        emp = new_employee(me, sid, made)
        weaver = {"channel_type": "weaver", "config": {"robot_token": "acc-rt", "callback_secret": acc_name("cb-secret")}}
        r = team("POST", f"/employees/{emp['id']}/channels", me, weaver)
        assert (r.status, r.body.get("code")) == (400, "team_channel_type_disabled"), r.body
        r = cp.admin("admin_channel_settings_set", {"weaver": "yes"})
        assert not r.ok, f"开关值不是布尔也存进去了: {r.body!r:.300}"

        assert cp.must("admin_channel_settings_set", {"weaver": True})["weaver"] is True
        assert [t["type"] for t in must(team("GET", "/channels/config", me), "读渠道开关")["types"]] == ["weaver"]
        inst = must(team("POST", f"/employees/{emp['id']}/channels", me, weaver), "连泛微")["id"]
        cp.must("admin_channel_settings_set", {"weaver": False})
        assert inst not in [c["id"] for c in must(team("GET", f"/spaces/{sid}/channels", me), "列空间连接")]
        cp.must("admin_channel_settings_set", {"weaver": True})
        assert inst in [c["id"] for c in must(team("GET", f"/spaces/{sid}/channels", me), "列空间连接")], "重新打开后连接没回来"


class FakeE10Plugin:
    """扮演部署在 E10 里的桥接插件：后台线程长轮询控制面取指令，IM 指令一律答成功，记下收到的指令。"""

    def __init__(self, token: str) -> None:
        self.auth = {"Authorization": f"Bearer {token}"}
        self.commands: list[dict[str, Any]] = []
        self.errors: list[str] = []
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._loop, daemon=True)

    def __enter__(self) -> "FakeE10Plugin":
        self.thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self.stop.set()
        self.thread.join(40)  # 控制面的长轮询窗口 25 秒

    def _loop(self) -> None:
        while not self.stop.is_set():
            r = http("GET", f"{CP_URL}/team/hooks/weaver/bridge/poll", headers=self.auth, timeout=40)
            if r.status != 200:
                self.errors.append(f"poll {r.status} {r.body!r:.200}")
                time.sleep(1)
                continue
            for cmd in r.body.get("commands") or []:
                self.commands.append(cmd)
                done = http("POST", f"{CP_URL}/team/hooks/weaver/bridge/results", headers=self.auth, json_body={
                    "id": cmd["id"], "ok": True, "data": json.dumps({"data": {}, "actionMsg": {"code": 0}})})
                if done.status != 204:
                    self.errors.append(f"results {done.status}")

    def sent(self, url: str, timeout: float = 20) -> list[dict[str, Any]]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            hits = [c["param"] for c in self.commands if c.get("op") == "im" and c.get("url") == url]
            if hits:
                return hits
            time.sleep(0.5)
        raise AssertionError(f"{timeout}s 内插件没收到 {url} 指令；收到的: {self.commands!r:.500}；错误: {self.errors}")


def weaver_callback(secret: str, *, event: str, text: str, mid: str, group: str = "") -> Any:
    msg = {"sname": "acc 张三", "scid": "acc-cid", "suid": "acc-uid", "dt": [{"txt": {"v": text}}]}
    body = {"robotUid": "acc-robot-uid", "robotName": "acc机器人", "eventType": event, "msgSource": 1 if group else 0,
            "groupId": group or 0, "msgIds": [mid], "msg": json.dumps(msg, ensure_ascii=False)}
    return http("POST", f"{CP_URL}/team/hooks/weaver/callback", headers={"secret": secret}, json_body=body)


@pytest.mark.case("W-1158")
def test_weaver_callback_and_bridge(cp: Cp, me: Node) -> None:
    with platforms(cp, weaver=True) as token, space_with_employees(cp, me) as (sid, made):
        assert token, "lab 已经配了泛微桥接令牌（可能有真的 E10 插件在轮询），用例会抢它的指令：先在管理端清掉令牌再跑"
        emp = new_employee(me, sid, made)
        secret = acc_name("cb-secret")
        cfg = must(team("GET", "/channels/config", me), "读渠道开关")
        assert next(t for t in cfg["types"] if t["type"] == "weaver")["callback_url"].endswith(
            "/team/hooks/weaver/callback"), cfg
        inst = must(team("POST", f"/employees/{emp['id']}/channels", me, {
            "channel_type": "weaver", "config": {"robot_token": "acc-robot-token", "callback_secret": secret}}),
            "连泛微")["id"]
        assert http("GET", f"{CP_URL}/team/hooks/weaver/bridge/poll").status == 401
        assert http("GET", f"{CP_URL}/team/hooks/weaver/bridge/poll",
                    headers={"Authorization": "Bearer acc-wrong-token-000"}).status == 401
        assert weaver_callback("acc-wrong-secret", event="7", text="x", mid=acc_name("m")).status == 401

        def connection() -> dict[str, Any]:
            return next(c for c in must(team("GET", f"/employees/{emp['id']}/channels", me), "列员工连接")
                        if c["id"] == inst)

        with FakeE10Plugin(token) as plugin:
            deadline = time.time() + 40
            while connection()["connection"]["state"] != "connected" and time.time() < deadline:
                time.sleep(2)
            assert connection()["connection"]["state"] == "connected", connection()

            # 没关联的人单聊机器人 → 插件收到一条发给他本人的单聊，里面是绑定链接
            r = weaver_callback(secret, event="7", text="你好", mid=acc_name("m"))
            assert r.status == 200 and r.body == {"code": 0}, r.body
            single = plugin.sent("/send/sendSingleMsg")[-1]
            assert single["reciver"] == {"cid": "acc-cid", "uid": "acc-uid"} and single["robotToken"] == "acc-robot-token"
            url = re.search(r"(http\S+/team/channel-bind\?token=[\w-]+)", single["txt"]).group(1)
            done = http("POST", f"{CP_URL}/team/channel-bind", json_body={
                "token": url.split("token=", 1)[1], "username": USER, "password": PASSWORD})
            assert done.ok, f"绑定失败: {done.status} {done.body!r:.300}"
            view = connection()
            assert view["bot_name"] == "acc机器人" and view["config"].get("robot_uid") == "acc-robot-uid", view

            # 群里 @ 它 → 进一段归连接人的对话，消息带「名字：」前缀，@ 机器人的字样去掉
            group = acc_name("g")
            assert weaver_callback(secret, event="8", text="@acc机器人 acc 群里问一句", mid=acc_name("m"),
                                   group=group).status == 200
            deadline, msgs = time.time() + 20, []
            while time.time() < deadline and not msgs:
                chats = must(team("GET", f"/spaces/{sid}/chats", me), "列对话")
                for chat in (c for c in chats if c["employee_id"] == emp["id"]):
                    msgs += [m["content"] for m in must(team("GET", f"/chats/{chat['id']}/messages?limit=50", me),
                                                        "读对话")["messages"] if m["role"] == "user"]
                time.sleep(1)
            assert any(m.endswith("：acc 群里问一句") and "@acc机器人" not in m for m in msgs), msgs
            assert not plugin.errors, plugin.errors
