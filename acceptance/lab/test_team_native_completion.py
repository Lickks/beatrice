"""W-1007/W-1008：真实引擎、公共 HTTP 原始事件和节点工位票；不导入产品代码。"""
from __future__ import annotations

import base64
import json
from contextlib import contextmanager
import posixpath
import time
from typing import Any
from urllib.parse import urlencode

import pytest

from lab import Cp, Node, acc_name
from test_team_chat import new_chat, send
from test_team_native_conversation import (anchor_from, assistant_text, chat_project, eventually, page, replay,
                                          wait_finished)
from test_team_employees import lab_model
from test_team_tools import ENGINES, must, team


@contextmanager
def team_space(cp: Cp, owner: Node, engine: str):
    name = acc_name("completion")
    space = must(team("POST", "/spaces", owner, {"name": name, "slug": name}), "建空间")
    employee = None
    try:
        employee = must(team("POST", f"/spaces/{space['id']}/employees", owner, {
            "name": acc_name("employee"), "engine": engine, "access": "space",
            "model": lab_model(owner, space["id"], engine)}), "建数字员工")
        yield space["id"], employee
    finally:
        actions = [lambda: must(team("DELETE", f"/spaces/{space['id']}", owner), "删除空间")]
        if employee is not None:
            actions.extend([
                lambda: must(cp.admin("admin_operator_node_data_cleanup", {
                    "name": employee["username"], "scopes": ["runtime", "sessions", "workspaces", "isolation"]},
                    timeout=120), "清理员工节点数据"),
                lambda: must(cp.admin("admin_operator_delete", {"name": employee["username"]}), "删除员工账号"),
            ])
        errors = []
        for action in actions:
            try:
                action()
            except Exception as error:
                errors.append(error)
        assert not errors, f"验收清理失败: {errors!r}"


def workspace_file(me: Node, employee: dict[str, Any], run_id: str, path: str) -> bytes:
    access = must(team("POST", f"/employees/{employee['id']}/workspace-access", me,
                       {"run_id": run_id}), "申请运行工位票")
    focus = access["focus"]
    assert focus and focus["workspace"] and isinstance(focus["path"], str), access
    query = urlencode({"workspace": focus["workspace"], "path": posixpath.join(focus["path"], path)})
    downloaded = Node(access["node"]["url"], access["token"]).get("/fs/download?" + query)
    assert downloaded.status == 200 and isinstance(downloaded.body, bytes), downloaded.body
    return downloaded.body


def command(me: Node, cid: str, body: dict[str, Any], *, succeeds: bool = True) -> dict[str, Any]:
    accepted = must(team("POST", f"/chats/{cid}/commands", me, body), "提交原生命令")
    duplicate = must(team("POST", f"/chats/{cid}/commands", me, body), "幂等重送原生命令")
    assert duplicate["command_id"] == accepted["command_id"]
    ack = eventually(lambda: must(team("GET", f"/chats/{cid}/commands/{accepted['command_id']}", me), "读命令ACK"),
                     lambda result: result["status"] in {"completed", "failed"}, "原生命令未ACK")
    assert ack["status"] == ("completed" if succeeds else "failed"), ack
    assert must(team("GET", f"/chats/{cid}/commands/{accepted['command_id']}", Node(me.url, me.token)),
                "冷读命令ACK") == ack
    return ack


def change_states(me: Node, cid: str, run_id: str | None = None) -> list[dict[str, Any]]:
    rows, _ = replay(me, cid)
    return [r for r in rows if r["event"].get("type") == "team_turn_change_state"
            and (run_id is None or r["run_id"] == run_id)]


def turn_change(me: Node, cid: str, state: dict[str, Any], action: str, expected: str,
                *, succeeds: bool = True) -> dict[str, Any]:
    return command(me, cid, {"request_id": acc_name(action), "type": "turn_change",
        "expected_revision": page(me, cid)["revision"],
        "change_set": {"run_id": state["run_id"], "native_turn_id": state["event"]["native_turn_id"]},
        "action": action, "expected_state": expected}, succeeds=succeeds)


@pytest.mark.case("W-1007")
@pytest.mark.weekly
@pytest.mark.slow(1200)
@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("project_kind", ["awb", "ssh"])
def test_text_media_mapping_exact_utf8_and_active_content_stays_source(cp: Cp, me: Node, engine: str,
                                                                      project_kind: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        project = chat_project(me, sid, emp, project_kind)
        cid = new_chat(me, sid, emp, project_id=project)["id"]
        prefix = acc_name("media")
        text = "中文与 emoji 🐈\n" + acc_name("utf8") + "\n"
        # Write / apply_patch 都输入带终止 LF 的完整文本；发布与源文件仍逐字节比较。
        html = '<html><script>globalThis.accUnsafe=true</script><body>acc-source</body></html>\n'
        svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="globalThis.accUnsafe=true"/>\n'
        valid = {prefix + ".txt": text, prefix + ".html": html, prefix + ".svg": svg}
        png = prefix + ".png"
        png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
        png_bytes = base64.b64decode(png_base64)
        instruction = (
            f"只在 Server 当前工作目录操作（不要写 SSH 靶机）。必须用原生{'Write' if engine == 'claude' else 'apply_patch'}创建这些UTF8文件，内容必须完全一致：{json.dumps(valid, ensure_ascii=False)}。"
            f"创建 {png}，base64为{png_base64}。"
            f"必须逐一调用原生 {'Read' if engine == 'claude' else 'view_image读取PNG；文本必须由apply_patch真实创建并产生fileChange完成事件'}读取上述文件。"
            "不要把路径只放在最终文字里，不使用外部URL或用户附件。完成只回复 acc-media-done。")
        rid = send(me, cid, instruction)["run_id"]
        wait_finished(me, cid, rid)
        rows, _ = replay(me, cid)
        media = [r["event"] for r in rows if r["run_id"] == rid and r["event"].get("type") == "team_media"]
        for name, content in valid.items():
            matches = [m for m in media if posixpath.basename(m["source_path"]) == name]
            assert len(matches) == 1, (name, media)
            item = matches[0]
            assert item["mime"] == "text/plain", item
            access = must(team("POST", f"/chats/{cid}/file-access", me, {"path": item["path"]}), "申请发布文本票")
            assert access["root"].endswith("/tmp/chats/" + cid)
            assert access["path"].startswith(access["root"] + "/")
            downloaded = Node(access["node"]["url"], access["token"]).get("/fs/download?" + urlencode({"path": access["path"]}))
            assert downloaded.status == 200 and downloaded.body == content.encode("utf-8"), downloaded.body
            assert workspace_file(me, emp, rid, name) == content.encode("utf-8")
            assert team("POST", f"/chats/{cid}/file-access", me, {"path": "../" + name}).status == 403
        # 无法稳定从原生工具产生结构化输出的恶意字节，按清单由定向边界测试覆盖。
        if engine == "claude":
            reads = {block["id"] for row in rows if row["run_id"] == rid and row["direction"] == "inbound"
                     and row["event"].get("type") == "assistant"
                     for block in (row["event"].get("message") or {}).get("content", [])
                     if block.get("type") == "tool_use" and block.get("name") == "Read"
                     and posixpath.basename((block.get("input") or {}).get("file_path", "")) == png}
            images = [image for row in rows if row["run_id"] == rid and row["direction"] == "inbound"
                      and row["event"].get("type") == "user"
                      for result in (row["event"].get("message") or {}).get("content", [])
                      if result.get("type") == "tool_result" and result.get("tool_use_id") in reads
                      and not result.get("is_error") and isinstance(result.get("content"), list)
                      for image in result["content"] if image.get("type") == "image"]
            assert any(image.get("source", {}).get("type") == "base64"
                       and image["source"].get("media_type") == "image/png"
                       and base64.b64decode(image["source"]["data"], validate=True) == png_bytes
                       for image in images), "Read成功结果缺少实际PNG字节"
        else:
            viewed = [row["event"]["params"]["item"] for row in rows if row["run_id"] == rid
                      and row["direction"] == "inbound" and row["event"].get("method") == "item/completed"
                      and row["event"].get("params", {}).get("item", {}).get("type") == "imageView"]
            assert any(posixpath.basename(item.get("path", "")) == png for item in viewed), "缺少真实imageView完成结果"
            published = [item for item in media if posixpath.basename(item["source_path"]) == png]
            assert len(published) == 1 and published[0]["mime"] == "image/png", published
            access = must(team("POST", f"/chats/{cid}/file-access", me,
                               {"path": published[0]["path"]}), "申请发布图片票")
            downloaded = Node(access["node"]["url"], access["token"]).get(
                "/fs/download?" + urlencode({"path": access["path"]}))
            assert downloaded.status == 200 and downloaded.body == png_bytes, "发布图片字节不符"
        assert workspace_file(me, emp, rid, png) == png_bytes
        cold, _ = replay(Node(me.url, me.token), cid, limit=2)
        assert cold == rows, "冷回放修改或丢失媒体映射"


@pytest.mark.case("W-1008")
@pytest.mark.weekly
@pytest.mark.slow(1800)
@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("project_kind", ["awb", "ssh"])
@pytest.mark.parametrize("git", [True, False], ids=["git", "non-git"])
def test_turn_change_ack_bytes_state_conflicts_and_fork_isolation(cp: Cp, me: Node, engine: str,
                                                                 project_kind: str, git: bool) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        project = chat_project(me, sid, emp, project_kind)
        cid = new_chat(me, sid, emp, project_id=project)["id"]
        name = acc_name("change") + ".txt"
        before, after, conflict = (acc_name(label) + "\n" for label in ("before", "after", "conflict"))
        git_instruction = (f"当前目录无Git就git init；仅git add {name}，用git -c user.name=acc -c user.email=acc@example.com commit -m acc-base提交该基线。"
                           if git else "当前目录必须没有Git；执行git rev-parse --show-toplevel确认失败；若存在Git就报告失败，不能删它或声称非Git。")
        baseline = send(me, cid, f"只在Server当前工作目录创建 {name}，UTF8内容严格为 {json.dumps(before)}。{git_instruction}不要写SSH靶机，只回复acc-base-ready。")["run_id"]
        wait_finished(me, cid, baseline)
        baseline_access = must(team("POST", f"/employees/{emp['id']}/workspace-access", me,
                                    {"run_id": baseline}), "确认基线真实cwd")
        focus = baseline_access["focus"]
        assert focus
        entries = Node(baseline_access["node"]["url"], baseline_access["token"]).must(
            "fs_list", {"workspace": focus["workspace"], "path": focus["path"]})["entries"]
        assert any(entry["name"] == ".git" for entry in entries) is git, "实际cwd的Git状态与参数不符"
        modified = send(me, cid, f"仅用原生{'Edit' if engine == 'claude' else 'apply_patch'}修改 {name}，UTF8完整内容替换为 {json.dumps(after)}，不提交Git，只回复acc-changed。")["run_id"]
        wait_finished(me, cid, modified)
        assert workspace_file(me, emp, modified, name) == after.encode()
        states = change_states(me, cid, modified)
        assert states, "真实修改没有可持久化的改动状态"
        state = states[-1]
        event = state["event"]
        assert event["workspace_state"] == "applied" and event["is_reversible"] is True, event
        assert event["record_id"] and event["digest"]
        for action, expected, result, content in (("undo", "applied", "undone", before), ("reapply", "undone", "applied", after)):
            ack = turn_change(me, cid, state, action, expected)
            assert ack["result"]["workspace_state"] == result, ack
            assert workspace_file(me, emp, modified, name) == content.encode()
            persisted = change_states(Node(me.url, me.token), cid, modified)[-1]["event"]
            assert persisted["workspace_state"] == result and persisted["record_id"] == event["record_id"]
            assert persisted["digest"] == event["digest"] and persisted["is_reversible"] is True
            stale = team("POST", f"/chats/{cid}/commands", me, {"request_id": acc_name("stale-state"), "type": "turn_change",
                "expected_revision": page(me, cid)["revision"], "change_set": {"run_id": modified, "native_turn_id": event["native_turn_id"]},
                "action": action, "expected_state": expected})
            assert stale.status == 409, stale.body
        history, snapshot = replay(me, cid)
        target = acc_name("fork")
        command(me, cid, {"request_id": acc_name("fork-command"), "expected_revision": snapshot["revision"], "type": "fork",
            "target_chat_id": target, "anchor": anchor_from(history, engine, "assistant")})
        target_states = change_states(me, target)
        assert target_states, "分支没有继承改动状态"
        inherited = next(s for s in reversed(target_states) if s["event"]["native_turn_id"] == event["native_turn_id"])
        target_run = inherited["run_id"]
        assert target_run != modified, "分支仍引用源运行"
        source_focus = must(team("POST", f"/employees/{emp['id']}/workspace-access", me, {"run_id": modified}), "读源工位")["focus"]
        target_focus = must(team("POST", f"/employees/{emp['id']}/workspace-access", me, {"run_id": target_run}), "读分支工位")["focus"]
        assert source_focus and target_focus and target_focus != source_focus, "fork没有独立cwd"
        assert workspace_file(me, emp, target_run, name) == after.encode()
        assert inherited["event"]["is_reversible"] is True, "安全文本的继承改动被静默降为不可逆"
        turn_change(me, target, inherited, "undo", "applied")
        assert workspace_file(me, emp, target_run, name) == before.encode()
        assert workspace_file(me, emp, modified, name) == after.encode(), "分支撤销污染源cwd"
        assert replay(me, cid)[0] == history, "分支撤销修改源历史"
        stale_revision = team("POST", f"/chats/{target}/commands", me, {"request_id": acc_name("stale-revision"), "type": "turn_change",
            "expected_revision": page(me, target)["revision"] + 1,
            "change_set": {"run_id": target_run, "native_turn_id": event["native_turn_id"]}, "action": "reapply", "expected_state": "undone"})
        assert stale_revision.status == 409, stale_revision.body
        # 用工位公共写入口制造外部编辑，不能靠新引擎轮次掩盖旧卡的字节冲突。
        access = must(team("POST", f"/employees/{emp['id']}/workspace-access", me, {"run_id": modified}), "取得源工位")
        focus = access["focus"]
        Node(access["node"]["url"], access["token"]).must("fs_write", {
            "workspace": focus["workspace"], "path": posixpath.join(focus["path"], name), "content": conflict})
        turn_change(me, cid, state, "undo", "applied", succeeds=False)
        assert workspace_file(me, emp, modified, name) == conflict.encode(), "失败的撤销覆盖外部修改"
        assert change_states(me, cid, modified)[-1]["event"]["workspace_state"] == "applied"
        if not git:
            opaque_name = acc_name("opaque") + ".txt"
            opaque = send(me, cid, f"只用命令行在Server当前目录创建 {opaque_name}，内容acc-opaque。不要Edit/apply_patch，不要git init，完成只回复acc-opaque-done。")["run_id"]
            wait_finished(me, cid, opaque)
            unsupported = change_states(me, cid, opaque)
            assert unsupported and unsupported[-1]["event"]["is_reversible"] is False
            rejected = team("POST", f"/chats/{cid}/commands", me, {
                "request_id": acc_name("unsupported"), "type": "turn_change", "expected_revision": page(me, cid)["revision"],
                "change_set": {"run_id": opaque, "native_turn_id": unsupported[-1]["event"]["native_turn_id"]},
                "action": "undo", "expected_state": "applied"})
            assert (rejected.status, rejected.code) == (409, "team_turn_change_unsupported"), rejected.body


@pytest.mark.case("W-1134")
@pytest.mark.weekly
@pytest.mark.slow(1200)
@pytest.mark.parametrize("engine", ENGINES)
def test_history_stays_identical_after_background_merge_and_rollback_still_works(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        for text in ("用三段话介绍一下你自己，不要调用工具。", "只回复 acc-merge-second，不要调用工具。"):
            wait_finished(me, cid, send(me, cid, text)["run_id"])
        rows, before = replay(me, cid, limit=200)
        # 控制面每分钟合并一批已结束轮次的事件批次；外部看不到合并本身，等过两轮后核对历史逐条不变
        time.sleep(130)
        merged, after = replay(me, cid, limit=200)
        assert merged == rows and after["high_watermark"] == before["high_watermark"]
        assert [r["seq"] for r in page(me, cid, after=5, limit=7)["events"]] == [r["seq"] for r in rows[5:12]]
        command(me, cid, {"request_id": acc_name("rollback"), "type": "rollback",
                          "expected_revision": after["revision"], "anchor": anchor_from(rows, engine, "assistant")})
        follow = send(me, cid, "只回复 acc-merge-continued，不要调用工具。")["run_id"]
        wait_finished(me, cid, follow)
        continued, _ = replay(me, cid, limit=200)
        assert "acc-merge-continued" in assistant_text(continued, follow, engine)
