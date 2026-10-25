"""第 17 项：与数字员工的私人对话。"""

from __future__ import annotations

from types import SimpleNamespace

from awb_cp.team import models as tm
from awb_cp.team.chat import fallback_title, sanitize_title
from awb_cp.team.core import iso
from team_harness import TeamHarness


def setup(h: TeamHarness, *, access: str = "space") -> SimpleNamespace:
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    emp_user = h.store.create_user(username="emp-a", password="x", kind="ai")
    h.store.assign_user(emp_user["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamSpace(id="tsp", name="S", slug="s", issue_prefix="S", settings_json={}, created_by=alice["id"],
                           created_at=iso(), updated_at=iso()))
        for u, role in ((alice, "owner"), (bob, "member"), (carol, "admin")):
            s.add(tm.TeamMember(space_id="tsp", user_id=u["id"], role=role, created_at=iso()))
        s.add(tm.TeamEmployee(user_id=emp_user["id"], space_id="tsp", owner_id=alice["id"], name="Eve", engine="claude",
                              model="m", access=access, starters_json=[], access_members_json=[], custom_env_json={},
                              custom_args_json=[], mcp_config_json={}, created_at=iso(), updated_at=iso()))
        s.add(tm.TeamProject(id="tpj", space_id="tsp", title="P", created_by=alice["id"], created_at=iso(),
                             updated_at=iso()))
    return SimpleNamespace(alice=alice, bob=bob, carol=carol, emp=emp_user["id"])


def api(h, method, path, user, body=None, status=200):
    r = h.client.request(method, f"/team{path}", json=body, headers=user["headers"])
    assert r.status_code == status, r.text
    return r.json().get("result") if status == 200 else r.json()


def new_chat(h, x, user=None, **body):
    return api(h, "POST", "/v1/spaces/tsp/chats", user or x.alice, {"employee_id": x.emp, **body})


def poll(h, runs=()):
    r = h.client.post("/team/node/v1/poll", json={"runs": [{"run_id": i, "status": "running"} for i in runs]},
                      headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["commands"]


def node(h, path, body):
    r = h.client.post(f"/team/node/v1/{path}", json=body, headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]


def events(h, user_id=None, type_=None):
    with h.ctx.session() as s:
        q = s.query(tm.TeamEvent)
        if type_:
            q = q.filter(tm.TeamEvent.type == type_)
        return [(e.user_id, e.space_id, e.payload_json) for e in q.order_by(tm.TeamEvent.seq)]


def test_chat_is_private_to_creator_even_for_admins() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, x.bob)
    assert chat["user_id"] == x.bob["id"] and chat["status"] == "active" and chat["can_invoke"] is True
    assert [c["id"] for c in api(h, "GET", "/v1/spaces/tsp/chats", x.bob)] == [chat["id"]]
    assert api(h, "GET", "/v1/spaces/tsp/chats", x.carol) == []
    api(h, "GET", f"/v1/chats/{chat['id']}", x.carol, status=404)
    api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice, status=404)
    api(h, "DELETE", f"/v1/chats/{chat['id']}", x.carol, status=404)
    # 事件只推给发起人
    assert all(uid == x.bob["id"] and sid is None for uid, sid, _ in events(h, type_="chat:session_created"))


def test_create_requires_invoke_access_and_valid_project() -> None:
    h = TeamHarness()
    x = setup(h, access="private")
    # private 员工别人看不见也调不动：404
    api(h, "POST", "/v1/spaces/tsp/chats", x.bob, {"employee_id": x.emp}, status=404)
    # 管理员看得见 private 员工，但调用只认所有者
    assert api(h, "POST", "/v1/spaces/tsp/chats", x.carol, {"employee_id": x.emp}, status=403)["code"] == "invocation_not_allowed"
    chat = new_chat(h, x, project_id="tpj", title="hello")
    assert chat["project_id"] == "tpj" and chat["title"] == "hello"
    api(h, "POST", "/v1/spaces/tsp/chats", x.alice, {"employee_id": x.emp, "project_id": "nope"}, status=404)


def test_send_enqueues_chat_run_titles_and_queues_followups() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    sent = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "  帮我看看这个仓库的测试为什么一直失败，顺便给个修复建议吧  "})
    assert sent["queued"] is False and sent["message"]["role"] == "user" and sent["message"]["run_id"] == sent["run_id"]
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, sent["run_id"])
        assert (run.kind, run.chat_id, run.trigger_source, run.originator_user_id) == (
            "chat", chat["id"], "chat", x.alice["id"])
        assert s.get(tm.TeamChat, chat["id"]).title == fallback_title("帮我看看这个仓库的测试为什么一直失败，顺便给个修复建议吧")
    second = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "还有这个"})
    assert second["queued"] is True
    pending = api(h, "GET", f"/v1/chats/{chat['id']}/pending", x.alice)
    assert pending["run_id"] == sent["run_id"]
    assert [(q["run_id"], q["content"]) for q in pending["queued"]] == [(second["run_id"], "还有这个")]
    assert {p["run_id"] for p in api(h, "GET", "/v1/spaces/tsp/chats/pending", x.alice)} == {sent["run_id"], second["run_id"]}
    assert api(h, "GET", "/v1/spaces/tsp/chats/pending", x.bob) == []
    # 只有第一轮能领，同一对话串行
    cmds = poll(h)
    assert [c["run"]["run_id"] for c in cmds] == [sent["run_id"]]
    assert cmds[0]["run"]["workspace"]["workspace"].startswith("team-chat-")


def test_send_gates() -> None:
    h = TeamHarness()
    x = setup(h, access="members")
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).access_members_json = [x.bob["id"]]
    chat = new_chat(h, x, x.bob)
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": ""}, status=400)
    # 失去调用权限
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).access_members_json = []
    body = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "hi"}, status=403)
    assert body["code"] == "team_chat_access_revoked"  # 连看都看不见了（Multica 的私有员工门）
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).access = "space"
    api(h, "PATCH", f"/v1/chats/{chat['id']}/archive", x.bob, {"archived": True})
    assert api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "hi"}, status=409)["code"] == "team_chat_archived"
    api(h, "PATCH", f"/v1/chats/{chat['id']}/archive", x.bob, {"archived": False})
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).archived_at = iso()
    assert api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "hi"}, status=409)["code"] == "team_chat_employee_archived"
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.bob)["employee_archived"] is True


def test_completion_writes_reply_resume_and_unread() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    first = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q1"})["run_id"]
    poll(h)
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "**answer**", "session_id": "sdk-1", "work_dir": "/w"})
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert [(m["role"], m["content"]) for m in msgs] == [("user", "q1"), ("assistant", "**answer**")]
    assert msgs[1]["run_id"] == first and msgs[1]["elapsed_ms"] is not None
    view = api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)
    assert view["unread_count"] == 1 and view["last_message"]["role"] == "assistant"
    with h.ctx.session() as s:
        c = s.get(tm.TeamChat, chat["id"])
        assert (c.session_id, c.work_dir) == ("sdk-1", "/w")
    assert any(p["run_id"] == first and p["status"] == "completed" for _, _, p in events(h, type_="chat:done"))
    assert api(h, "POST", f"/v1/chats/{chat['id']}/read", x.alice)["unread_count"] == 0
    # 下一轮接回上次会话
    second = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q2"})["run_id"]
    cmds = poll(h)
    assert cmds[0]["run"]["run_id"] == second and cmds[0]["run"]["resume"] == {"session_id": "sdk-1", "work_dir": "/w"}


def test_failure_reply_only_after_retries_are_exhausted() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q"})["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "timeout", "error": "slow"})
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).one().id
        msgs = s.query(tm.TeamChatMessage).filter(tm.TeamChatMessage.chat_id == chat["id"]).all()
        assert [(m.role, m.run_id) for m in msgs] == [("user", retry)]  # 输入挪给重试，没有失败回复
    poll(h)
    node(h, f"runs/{retry}/start", {})
    node(h, f"runs/{retry}/fail", {"failure_reason": "timeout", "error": "slow again"})
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert msgs[-1]["role"] == "assistant" and msgs[-1]["failure_reason"] == "timeout"
    assert msgs[-1]["content"] == "slow again"

    # 失败卡片上的「重试」：重跑这一轮，回复接在后面
    rerun = api(h, "POST", f"/v1/runs/{retry}/retry", x.alice)["run_id"]
    assert api(h, "GET", f"/v1/chats/{chat['id']}/pending", x.alice)["run_id"] == rerun
    poll(h)
    node(h, f"runs/{rerun}/start", {})
    node(h, f"runs/{rerun}/complete", {"output": "ok"})
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert [(m["role"], m["content"]) for m in msgs][-2:] == [("assistant", "slow again"), ("assistant", "ok")]


def test_stop_restores_unstarted_input_and_stopped_reply_when_output_exists() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "draft me"})["run_id"]
    api(h, "POST", f"/v1/runs/{run_id}/cancel", x.alice)
    assert api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"] == []
    done = [p for _, _, p in events(h, type_="chat:done") if p["run_id"] == run_id][0]
    assert done["restored"][0]["content"] == "draft me"
    # 已经有执行记录：保留用户消息，写 Stopped.
    run2 = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "work"})["run_id"]
    poll(h)
    node(h, f"runs/{run2}/start", {})
    node(h, f"runs/{run2}/messages", {"messages": [{"seq": 1, "type": "tool_use", "tool": "Read"}]})
    api(h, "POST", f"/v1/runs/{run2}/cancel", x.alice)
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert [(m["role"], m["content"]) for m in msgs] == [("user", "work"), ("assistant", "Stopped.")]


def test_cancel_queued_returns_contents_for_restore() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    head = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "a"})["run_id"]
    b = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "b"})["run_id"]
    c = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "c"})["run_id"]
    out = api(h, "DELETE", f"/v1/chats/{chat['id']}/queued?run_id={b}", x.alice)["cancelled"]
    assert [(i["run_id"], i["content"]) for i in out] == [(b, "b")]
    api(h, "DELETE", f"/v1/chats/{chat['id']}/queued?run_id={b}", x.alice, status=409)
    out = api(h, "DELETE", f"/v1/chats/{chat['id']}/queued", x.alice)["cancelled"]
    assert [i["content"] for i in out] == ["c"]
    assert [m["content"] for m in api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]] == ["a"]
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, head).status == "queued" and s.get(tm.TeamRun, c).status == "cancelled"


def test_rename_project_pin_archive_delete() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    cid = chat["id"]
    api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"title": "x", "project_id": None}, status=400)
    assert api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"title": " New "})["title"] == "New"
    assert api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"project_id": "tpj"})["project_id"] == "tpj"
    assert api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"project_id": None})["project_id"] is None
    assert api(h, "PATCH", f"/v1/chats/{cid}/pin", x.alice, {"pinned": True})["pinned"] is True
    assert api(h, "PATCH", f"/v1/chats/{cid}/archive", x.alice, {"archived": True})["status"] == "archived"
    assert api(h, "GET", "/v1/spaces/tsp/chats", x.alice) == []
    assert [c["id"] for c in api(h, "GET", "/v1/spaces/tsp/chats?status=all", x.alice)] == [cid]
    api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, {"content": "q"}, status=409)
    api(h, "PATCH", f"/v1/chats/{cid}/archive", x.alice, {"archived": False})
    run_id = api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, {"content": "q"})["run_id"]
    api(h, "DELETE", f"/v1/chats/{cid}", x.alice)
    api(h, "GET", f"/v1/chats/{cid}", x.alice, status=404)
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).status == "cancelled"
        assert s.query(tm.TeamChatMessage).filter(tm.TeamChatMessage.chat_id == cid).count() == 0
    assert any(p == {"chat_id": cid} for _, _, p in events(h, type_="chat:session_deleted"))


def test_messages_pagination() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    with h.ctx.session() as s:
        for i in range(5):
            s.add(tm.TeamChatMessage(id=f"tcmsg_{i}", chat_id=chat["id"], role="user", content=str(i),
                                     created_at=f"2026-01-01T00:00:0{i}.000001Z"))
    page = api(h, "GET", f"/v1/chats/{chat['id']}/messages?limit=2", x.alice)
    assert [m["content"] for m in page["messages"]] == ["3", "4"] and page["has_more"]
    page = api(h, "GET", f"/v1/chats/{chat['id']}/messages?limit=2&before={page['next_cursor']}", x.alice)
    assert [m["content"] for m in page["messages"]] == ["1", "2"]
    page = api(h, "GET", f"/v1/chats/{chat['id']}/messages?limit=2&before={page['next_cursor']}", x.alice)
    assert [m["content"] for m in page["messages"]] == ["0"] and not page["has_more"]


def test_llm_title_replaces_fallback_unless_renamed() -> None:
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": '标题："修复 登录 问题"。'})
    x = setup(h)
    chat = new_chat(h, x)
    svc = h.ctx.services["chat"]
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "登录老是失败"})
    for t in __import__("threading").enumerate():
        if t.name == "team-chat-title":
            t.join(5)
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)["title"] == "修复 登录 问题"
    calls = [c for c in h.node_calls if c[1] == "team_oneshot"]
    assert calls and calls[0][2]["user_id"] == x.emp and calls[0][2]["engine"] == "claude"
    # 期间被手动改名：不覆盖
    assert svc.generate_title(chat["id"], x.emp, "claude", "旧标题", "x") is False


def test_issue_reference_marks_chat_and_titles_it() -> None:
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": "总结任务"})
    x = setup(h)
    chat = new_chat(h, x)
    assert chat["issue_id"] is None
    content = "[S-16 示例运行](mention://issue/tis16)\n\n总结这个任务"
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": content})
    for t in __import__("threading").enumerate():
        if t.name == "team-chat-title":
            t.join(5)
    view = api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)
    assert view["issue_id"] == "tis16"
    assert [c["issue_id"] for c in api(h, "GET", "/v1/spaces/tsp/chats", x.alice)] == ["tis16"]
    # 标题就是任务引用的文字，不拼消息开头、不交给模型改写
    assert view["title"] == "S-16 示例运行"
    assert not [c for c in h.node_calls if c[1] == "team_oneshot"]
    # 普通消息里的提及：起标题看到的是名字，不是 mention:// 链接
    assert fallback_title("看看 [S-1](mention://issue/x1) 吧") == "看看 S-1 吧"
    # 引用不在开头 / 不是任务：不算
    other = new_chat(h, x)
    api(h, "POST", f"/v1/chats/{other['id']}/messages", x.alice, {"content": "看看 [S-1](mention://issue/x1)"})
    assert api(h, "GET", f"/v1/chats/{other['id']}", x.alice)["issue_id"] is None


def test_sanitize_title() -> None:
    assert sanitize_title('"Title: Fix login".') == "Fix login"
    assert sanitize_title("「标题：修复登录问题」。") == "修复登录问题"
    assert sanitize_title("  a\n b  ") == "a b"
    assert sanitize_title("。。") == ""


def test_chat_tools_only_read_current_chat() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    other = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "hello"})["run_id"]
    token = poll(h)[0]["run"]["run_token"]

    def tool(name, args):
        return h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                             headers=h.default_node["headers"])

    r = tool("chat_history", {})
    assert r.status_code == 200, r.text
    assert [m["content"] for m in r.json()["result"]["messages"]] == ["hello"]
    assert tool("chat_thread", {}).json()["result"]["chat_id"] == chat["id"]
    assert tool("chat_thread", {"id": other["id"]}).status_code == 403
    # 对话里 attachment_upload 的文件挂到这次回复上
    r = tool("attachment_upload", {"content": "report", "filename": "r.txt"})
    assert r.status_code == 200, r.text
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/complete", {"output": "see file"})
    reply = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"][-1]
    assert reply["role"] == "assistant" and [a["filename"] for a in reply["attachments"]] == ["r.txt"]


def test_space_runs_include_only_own_chat_runs_when_asked() -> None:
    h = TeamHarness()
    x = setup(h)
    mine = new_chat(h, x, title="排查测试")
    my_run = api(h, "POST", f"/v1/chats/{mine['id']}/messages", x.alice, {"content": "q"})["run_id"]
    theirs = new_chat(h, x, x.bob)
    their_run = api(h, "POST", f"/v1/chats/{theirs['id']}/messages", x.bob, {"content": "q"})["run_id"]
    base = f"/v1/spaces/tsp/runs?employee_id={x.emp}"
    # 默认不列私聊运行（任务页等旧调用方不变）
    assert api(h, "GET", base, x.alice) == []
    rows = api(h, "GET", f"{base}&include_chats=true", x.alice)
    assert [(r["id"], r["kind"], r["chat_title"]) for r in rows] == [(my_run, "chat", "排查测试")]
    assert [r["id"] for r in api(h, "GET", f"{base}&include_chats=true", x.bob)] == [their_run]
    # 管理员也看不到别人的私聊运行
    assert api(h, "GET", f"{base}&include_chats=true", x.carol) == []
