"""第 7 项：awb-team-mcp.py（stdio MCP）对着一个假的节点回环跑。"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

SCRIPT = Path(__file__).resolve().parents[1] / "shared" / "awb_common" / "libexec" / "awb-team-mcp.py"
TOKEN = "trt_secret-token-value"


class FakeNode:
    """``/internal/team/tool`` 与 ``/internal/team/tools/list``：记下请求，按工具名回固定结果。"""

    def __init__(self) -> None:
        self.requests: list[tuple[str, dict]] = []
        self.resume_download = threading.Event()
        node = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                size = int(self.headers["Content-Length"])
                streamed_tools = {
                    "/attachments": ("attachment_upload", "X-Team-Attachment"),
                    "/project-files": ("project_file_upload", "X-Team-Project-File"),
                    "/skill-archives": ("skill_import", "X-Team-Skill-Archive"),
                }
                route = self.path.rsplit("/", 1)[-1]
                if f"/{route}" in streamed_tools:
                    digest = hashlib.sha256()
                    remaining = size
                    while remaining:
                        chunk = self.rfile.read(min(remaining, 64 * 1024))
                        if not chunk:
                            return
                        digest.update(chunk)
                        remaining -= len(chunk)
                    name, header = streamed_tools[f"/{route}"]
                    args = json.loads(self.headers[header])
                    if name == "attachment_upload":
                        args["content_type"] = self.headers["Content-Type"]
                    body = {"token": self.headers["X-Team-Token"], "name": name, "args": args,
                            "size_bytes": size, "sha256": digest.hexdigest()}
                else:
                    body = json.loads(self.rfile.read(size))
                node.requests.append((self.path, body))
                args = body.get("args") or {}
                if body.get("token") == TOKEN and body.get("name") == "project_file_download":
                    data = b"shared file"
                    digest = hashlib.sha256(data).hexdigest() if args["path"] != "corrupt" else "0" * 64
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("X-Team-Project-File",
                                     json.dumps({"filename": "shared.txt", "size_bytes": len(data), "sha256": digest}))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                if body.get("token") == TOKEN and body.get("name") == "attachment_download":
                    data = b"file body"
                    size = len(data) + (1 if args.get("attachment_id") == "truncated" else 0)
                    filename = "a" * 252 + ".zip" if args.get("attachment_id") == "long-name" else "../evil/report.txt"
                    meta = {"filename": filename, "blob_id": "b1", "size_bytes": size}
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", str(size))
                    self.send_header("X-Team-Attachment", json.dumps(meta))
                    self.end_headers()
                    if args.get("attachment_id") == "slow":
                        node.resume_download.wait(10)
                        return
                    self.wfile.write(data)
                    return
                status, payload = node.answer(self.path, body)
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_PUT = do_POST

            def log_message(self, *_: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/internal/team"

    def answer(self, path: str, body: dict) -> tuple[int, dict]:
        if body.get("token") != TOKEN:
            return 403, {"error": "run token is not valid", "code": "team_run_token_invalid"}
        if path.endswith("/tools/list"):
            if body.get("category") == "chat":
                return 200, {"result": {"category": "chat", "tools": [{"name": "chat_thread"}]}}
            if body.get("category") == "attachment":
                return 200, {"result": {"category": "attachment", "tools": [{"name": "attachment_upload"}]}}
            if body.get("category") == "workflow":
                return 200, {"result": {"category": "workflow", "tools": [{"name": "issue_status_list"}]}}
            if body.get("category"):
                return 200, {"result": {"category": body["category"], "tools": [{"name": "issue_get"}]}}
            return 200, {"result": {"categories": [{"name": "issue", "tool_count": 3}]}}
        name, args = body["name"], body["args"]
        if name == "nope":
            return 404, {"error": "unknown tool: nope", "code": "UNKNOWN_TOOL", "data": {"available": ["issue_get"]}}
        if name == "issue_create" and "title" not in args:
            return 400, {"error": "invalid arguments", "code": "INVALID_ARGS", "data": {"schema": {"type": "object"}}}
        if name == "repo_checkout":
            return 200, {"result": {"url": args["url"], "checkout": {"url": args["url"], "ref": args.get("ref", "")}}}
        return 200, {"result": {"echo": name, "args": args}}


def run_session(messages: list[dict], env: dict[str, str], cwd: Path, *args: str) -> tuple[dict[Any, dict], str, str]:
    proc = subprocess.run([sys.executable, str(SCRIPT), *args], input="".join(json.dumps(m) + "\n" for m in messages),
                          capture_output=True, text=True, env={**os.environ, **env}, cwd=cwd, timeout=60)
    by_id = {}
    for line in proc.stdout.splitlines():
        msg = json.loads(line)
        by_id[msg.get("id")] = msg
    return by_id, proc.stdout, proc.stderr


def call(i: int, name: str, args: Any) -> dict:
    return {"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": "call_tool",
                                                                          "arguments": {"name": name, "args": args}}}


def payload(msg: dict) -> dict:
    return json.loads(msg["result"]["content"][0]["text"])


def test_browser_relay_keeps_image_and_saves_attachable_file_outside_worktree(tmp_path: Path) -> None:
    image = b"\x89PNG\r\n\x1a\n"
    block = {"type": "image", "data": base64.b64encode(image).decode(), "mimeType": "image/png"}

    class BrowserNode(FakeNode):
        def answer(self, path: str, body: dict) -> tuple[int, dict]:
            assert path.endswith("/desktop-host") and body["tool"] == "browser" and body["token"] == TOKEN
            return 200, {"result": {"content": [block]}}

    node = BrowserNode()
    workdir = tmp_path / "repo"
    workdir.mkdir()
    try:
        out, _, _ = run_session([call(1, "browser", '{"action":"screenshot"}')],
                                {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN,
                                 "TMPDIR": str(tmp_path)}, workdir, "--desktop-browser")
        screenshot, file = out[1]["result"]["content"]
        assert screenshot == block
        path = Path(file["text"].removeprefix("截图文件："))
        assert path.parent == tmp_path and path.read_bytes() == image
        assert not list(workdir.iterdir())
    finally:
        node.server.shutdown()
        node.server.server_close()


def test_mcp_protocol_and_tool_forwarding(tmp_path: Path) -> None:
    node = FakeNode()
    (tmp_path / "shot.png").write_bytes(b"\x89PNG")
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_tools", "arguments": {}}},
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
         "params": {"name": "list_tools", "arguments": {"category": "issue"}}},
        call(5, "issue_get", {"issue_id": "S-1"}),
        call(6, "issue_get", json.dumps({"issue_id": "S-2"})),  # 被客户端 stringify 的 args
        call(7, "issue_create", {}),
        call(8, "nope", None),
        call(9, "attachment_upload", {"path": "shot.png"}),
        call(10, "attachment_download", {"attachment_id": "a1", "output_dir": "dl"}),
        {"jsonrpc": "2.0", "id": 11, "method": "ping"},
        {"jsonrpc": "2.0", "id": 12, "method": "resources/list"},
        call(13, "employee_avatar", {"employee_id": "e1", "path": "shot.png"}),
        call(14, "skill_import", {"path": "shot.png", "on_conflict": "rename"}),
    ]
    out, stdout, stderr = run_session(messages, {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}, tmp_path)
    init = out[1]["result"]
    assert init["protocolVersion"] == "2025-03-26" and init["serverInfo"]["name"] == "beatrice_team"
    assert [t["name"] for t in out[2]["result"]["tools"]] == ["list_tools", "call_tool"]
    assert payload(out[3])["categories"] == [{"name": "issue", "tool_count": 3}]
    assert payload(out[4])["tools"] == [{"name": "issue_get"}] and "hint" in payload(out[4])
    assert payload(out[5]) == {"echo": "issue_get", "args": {"issue_id": "S-1"}}
    assert payload(out[6])["args"] == {"issue_id": "S-2"}
    err = payload(out[7])
    assert out[7]["result"]["isError"] and err["code"] == "INVALID_ARGS" and err["data"]["schema"]
    assert payload(out[8])["code"] == "UNKNOWN_TOOL" and payload(out[8])["data"]["available"] == ["issue_get"]
    upload_args = payload(out[9])["args"]
    assert "path" not in upload_args and upload_args["filename"] == "shot.png"
    assert "content_base64" not in upload_args
    path, streamed = next(entry for entry in node.requests if entry[1].get("name") == "attachment_upload")
    assert path.endswith("/attachments")
    assert streamed["sha256"] == hashlib.sha256(b"\x89PNG").hexdigest()
    saved = payload(out[10])
    assert "content_base64" not in saved and saved["path"] == str(tmp_path / "dl" / "report.txt")
    assert (tmp_path / "dl" / "report.txt").read_bytes() == b"file body"
    assert out[11]["result"] == {} and out[12]["error"]["code"] == -32601
    avatar_args = payload(out[13])["args"]  # 头像也由桥读文件，且不带文件名
    assert avatar_args == {"employee_id": "e1", "content_base64": base64.b64encode(b"\x89PNG").decode()}
    assert payload(out[14])["args"] == {"on_conflict": "rename", "filename": "shot.png"}
    path, skill = next(entry for entry in node.requests if entry[1].get("name") == "skill_import")
    assert path.endswith("/skill-archives") and skill["sha256"] == hashlib.sha256(b"\x89PNG").hexdigest()
    assert None not in out  # 通知不回
    assert TOKEN not in stdout and TOKEN not in stderr
    sent = [b for _, b in node.requests]
    assert all(b["token"] == TOKEN for b in sent)



def test_attachment_mcp_streams_a_report_above_the_json_cap(tmp_path: Path) -> None:
    node = FakeNode()
    try:
        report = tmp_path / "完整报告.html"
        data = b"<html>" + b" " * (31 * 1024 * 1024) + b"</html>"
        report.write_bytes(data)
        large = tmp_path / "oversize.bin"
        with large.open("wb") as file:
            file.truncate(100 * 1024 * 1024 + 1)
        out, _, _ = run_session([
            call(1, "attachment_upload", {"path": report.name, "issue_id": "S-12"}),
            call(2, "attachment_upload", {"path": large.name}),
        ], {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}, tmp_path)
        assert payload(out[2])["code"] == "TOO_LARGE"
        assert payload(out[1])["args"] == {"filename": report.name, "issue_id": "S-12", "content_type": "text/html"}
        path, uploaded = node.requests[0]
        assert path.endswith("/attachments") and len(node.requests) == 1
        assert uploaded["size_bytes"] == len(data)
        assert uploaded["sha256"] == hashlib.sha256(data).hexdigest()
    finally:
        node.server.shutdown()



def test_project_file_mcp_streams_upload_and_verifies_download(tmp_path: Path) -> None:
    node = FakeNode()
    try:
        document = tmp_path / "report.html"
        document.write_bytes(b"x" * (31 * 1024 * 1024))
        env = {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}
        out, _, _ = run_session([
            call(1, "project_file_upload", {"local_path": document.name, "resource_id": "project1", "path": "报告/01.html"}),
            call(2, "project_file_download", {"resource_id": "project1", "path": "report.html"}),
        ], env, tmp_path)
        assert payload(out[1])["args"] == {"resource_id": "project1", "path": "报告/01.html"}
        url, uploaded = next(row for row in node.requests if row[1]["name"] == "project_file_upload")
        assert url.endswith("/project-files") and uploaded["size_bytes"] == document.stat().st_size
        saved = tmp_path / "shared.txt"
        assert payload(out[2])["path"] == str(saved) and saved.read_bytes() == b"shared file"
        saved.write_bytes(b"previous valid copy")
        out, _, _ = run_session([call(1, "project_file_download", {"resource_id": "project1", "path": "corrupt"})],
                                env, tmp_path)
        assert payload(out[1])["code"] == "DOWNLOAD_FAILED"
        assert saved.read_bytes() == b"previous valid copy"
        assert list(tmp_path.glob(".attachment-*")) == []
    finally:
        node.server.shutdown()


def test_truncated_attachment_keeps_previous_download(tmp_path: Path) -> None:
    node = FakeNode()
    try:
        target = tmp_path / "report.txt"
        target.write_bytes(b"existing")
        out, _, _ = run_session(
            [call(1, "attachment_download", {"attachment_id": "truncated"})],
            {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN},
            tmp_path,
        )
        assert out[1]["result"]["isError"]
        assert payload(out[1])["code"] == "DOWNLOAD_FAILED"
        assert target.read_bytes() == b"existing"
        assert list(tmp_path.iterdir()) == [target]
    finally:
        node.server.shutdown()
        node.server.server_close()


def test_long_attachment_name_is_saved_under_a_valid_local_name(tmp_path: Path) -> None:
    node = FakeNode()
    try:
        out, _, _ = run_session([call(1, "attachment_download", {"attachment_id": "long-name"})],
                                {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}, tmp_path)
        result = payload(out[1])
        assert result["filename"] == "a" * 252 + ".zip"
        path = Path(result["path"])
        assert path.suffix == ".zip" and path.read_bytes() == b"file body"
    finally:
        node.server.shutdown()
        node.server.server_close()


def test_sigterm_removes_inflight_attachment_parts(tmp_path: Path) -> None:
    if sys.platform == "win32":
        return
    node = FakeNode()
    proc = subprocess.Popen([sys.executable, str(SCRIPT)], stdin=subprocess.PIPE, cwd=tmp_path,
                            env={**os.environ, "BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN})
    try:
        assert proc.stdin is not None
        proc.stdin.write((json.dumps(call(1, "attachment_download", {"attachment_id": "slow"})) + "\n").encode())
        proc.stdin.flush()
        until = time.monotonic() + 5
        while not list(tmp_path.glob(".attachment-*")) and time.monotonic() < until:
            time.sleep(0.02)
        assert list(tmp_path.glob(".attachment-*"))
        proc.terminate()
        assert proc.wait(timeout=5) == 143
        assert not list(tmp_path.iterdir())
    finally:
        node.resume_download.set()
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        if proc.stdin is not None:
            proc.stdin.close()
        node.server.shutdown()
        node.server.server_close()


def test_workflow_tool_list_includes_status_catalog_rules(tmp_path: Path) -> None:
    node = FakeNode()
    messages = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                 "params": {"name": "list_tools", "arguments": {"category": "workflow"}}}]
    out, _, _ = run_session(messages, {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}, tmp_path)
    result = payload(out[1])
    assert result["tools"] == [{"name": "issue_status_list"}]
    rules = result["rules"]["issue-status-catalog"]
    assert all(part in rules for part in ("owner or admin", "empty icon", "named workflows"))


def test_chat_tool_list_explains_quoted_images(tmp_path: Path) -> None:
    node = FakeNode()
    messages = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                 "params": {"name": "list_tools", "arguments": {"category": "chat"}}}]
    out, _, _ = run_session(messages, {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}, tmp_path)
    rules = payload(out[1])["rules"]["chat-attachments"]
    assert "[引用图片]" in rules and "attachment_download" in rules


def test_attachment_tool_list_explains_markdown_references(tmp_path: Path) -> None:
    node = FakeNode()
    messages = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                 "params": {"name": "list_tools", "arguments": {"category": "attachment"}}}]
    out, _, _ = run_session(messages, {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}, tmp_path)
    rules = payload(out[1])["rules"]["attachment-markdown"]
    assert "attachment_upload's markdown" in rules and "![label](attachment://<blob_id>)" in rules


def test_bad_token_and_missing_config(tmp_path: Path) -> None:
    node = FakeNode()
    out, stdout, _ = run_session([call(1, "issue_get", {})],
                                 {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": "trt_wrong"}, tmp_path)
    assert payload(out[1])["code"] == "team_run_token_invalid" and "trt_wrong" not in stdout
    out, _, _ = run_session([call(1, "issue_get", {})], {"BEATRICE_TEAM_URL": "", "BEATRICE_TEAM_TOKEN": ""}, tmp_path)
    assert payload(out[1])["code"] == "UNAVAILABLE"


def test_repo_checkout_clones_into_working_directory(tmp_path: Path) -> None:
    """Solo 会话的 repo_checkout：控制面只回 checkout，clone 在脚本这边做（相对工作目录）。"""
    origin = tmp_path / "origin" / "app"
    origin.mkdir(parents=True)
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@t"]
    subprocess.run([*git, "init", "-q", "-b", "main"], cwd=origin, check=True)
    (origin / "a.txt").write_text("one")
    subprocess.run([*git, "add", "."], cwd=origin, check=True)
    subprocess.run([*git, "commit", "-qm", "one"], cwd=origin, check=True)
    subprocess.run([*git, "tag", "v1"], cwd=origin, check=True)
    work = tmp_path / "work"
    work.mkdir()
    node = FakeNode()
    env = {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}
    out, _, _ = run_session([call(1, "repo_checkout", {"url": str(origin), "ref": "v1"}),
                             call(2, "repo_checkout", {"url": str(origin), "dir": "again"}),
                             call(4, "repo_checkout", {"url": "-oops"}),
                             call(5, "repo_checkout", {"url": str(origin), "dir": "../escape"})], env, work)
    # 调用是并发处理的，已有同名 git 目录的那次要等前面 clone 完再发：fetch 后切 ref
    again, _, _ = run_session([call(3, "repo_checkout", {"url": str(origin), "ref": "v1"})], env, work)
    out[3] = again[3]
    first = payload(out[1])
    assert first.get("path") == str(work / "app") and "checkout" not in first, first
    assert (work / "app" / "a.txt").read_text() == "one"
    assert payload(out[2]).get("path") == str(work / "again"), payload(out[2])
    assert payload(out[3]).get("path") == str(work / "app"), payload(out[3])
    assert payload(out[4])["code"] == "INVALID_ARGS"
    assert payload(out[5])["path"] == str(work / "escape")  # dir 只取最后一段，出不了工作目录
    assert not (tmp_path / "escape").exists()


def test_solo_session_teaches_reference_links(tmp_path: Path) -> None:
    """W-1137：Solo 会话的 call_tool 描述教模型把任务 / 项目 / 目标写成引用链接；数字员工运行的描述里没有。"""
    def call_tool_desc(*flags: str) -> str:
        proc = subprocess.run([sys.executable, str(SCRIPT), *flags],
                              input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\n",
                              capture_output=True, text=True, env={**os.environ, "HOME": str(tmp_path)}, timeout=60)
        tools = json.loads(proc.stdout.splitlines()[0])["result"]["tools"]
        return next(t["description"] for t in tools if t["name"] == "call_tool")

    solo = call_tool_desc("--session", "s1")
    assert all(f"mention://{k}/<{k} id>" in solo for k in ("issue", "project", "goal"))
    assert "do not write the title again" in solo
    assert "mention://" not in call_tool_desc()


class MultiSpaceNode(FakeNode):
    """Solo 用户在多个空间：附件上传不带 space 就不知道放哪个空间（SPACE_REQUIRED）。"""

    def answer(self, path: str, body: dict) -> tuple[int, dict]:
        if path.endswith("/attachments") and body.get("name") == "attachment_upload":
            if not body["args"].get("space"):
                return 400, {"error": "space is required", "code": "SPACE_REQUIRED"}
            return 200, {"result": {"blob_id": "blob-1"}}
        return super().answer(path, body)


def test_body_images_upload_into_the_outer_space_or_fail_loudly(tmp_path: Path) -> None:
    """正文里的本地图跟外层工具同一个空间上传；传不上去就报错，不带着别人打不开的本地路径「成功」保存。"""
    node = MultiSpaceNode()
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "x.png").write_bytes(b"\x89PNG")
    env = {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}
    out, _, _ = run_session([
        call(1, "issue_create", {"space": "A", "title": "t", "description": "看 ![图](out/x.png)"}),
        call(2, "issue_comment_add", {"issue_id": "S-1", "content": "![图](out/x.png)"}),
    ], env, tmp_path)
    created = payload(out[1])["args"]
    assert created["description"] == "看 ![图](attachment://blob-1)"
    uploads = [b["args"] for p, b in node.requests if b.get("name") == "attachment_upload"]
    # MCP tool calls can run concurrently, so the failed upload may arrive first.
    assert sorted(upload.get("space", "") for upload in uploads) == ["", "A"]
    failed = out[2]["result"]
    assert failed["isError"] and payload(out[2])["code"] == "SPACE_REQUIRED"
    assert not [b for _, b in node.requests if b.get("name") == "issue_comment_add"]


def test_six_card_handoff_recovers_before_and_after_commit(tmp_path: Path) -> None:
    from test_team_tools import Env
    from awb_cp.team import models as tm

    env = Env()
    cards = [env.issue()["id"] for _ in range(6)]
    worker = env.employee(env.space, "Tester")
    token, _ = env.token(issue_id=cards[0])
    other_token, _ = env.token(employee=worker)
    attempts: dict[str, int] = {}

    class Proxy(FakeNode):
        def answer(self, path: str, body: dict) -> tuple[int, dict]:
            args = body["args"]
            card = args["issue_id"]
            attempts[card] = attempts.get(card, 0) + 1
            if card == cards[1] and attempts[card] == 1:
                return 503, {}  # 派发前节点不可用
            response = env.call(token, body["name"], args)
            if card == cards[0] and attempts[card] == 1:
                assert response.status_code == 200
                return 502, {}  # 控制面已提交，返回途中丢失
            return response.status_code, response.json()

    node = Proxy()
    try:
        for card in cards[4:]:
            env.ok(token, "issue_wakeup_create", {
                "issue_id": card, "until_status": "in_review", "instruction": "Resume when ready",
            })
        for i, card in enumerate(cards[:4], 1):
            message = call(i, "issue_comment_add", {"issue_id": card,
                           "content": f"[@Tester](mention://employee/{worker}) execute approved checks"})
            # TeamHarness uses a single SQLite connection for every HTTP request.
            out, _, _ = run_session([message], {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": token}, tmp_path)
            result = payload(out[i])
            lookup = {"issue_id": card, "request_id": result["request_id"]}
            receipt = env.ok(token, "issue_comment_receipt", lookup)
            assert receipt["found"] and receipt["comment_id"] == result["id"]
            assert receipt["trigger_outcomes"] == result["trigger_outcomes"]
            assert env.ok(other_token, "issue_comment_receipt", lookup) == {"found": False}
            with env.h.ctx.session() as session:
                run, = session.query(tm.TeamRun).filter_by(issue_id=card, employee_id=worker).all()
                assert receipt["trigger_outcomes"][0]["run_id"] == run.id
        assert [attempts.get(card, 0) for card in cards] == [2, 2, 1, 1, 0, 0]
        with env.h.ctx.session() as session:
            assert session.query(tm.TeamRun).filter(tm.TeamRun.issue_id.in_(cards[4:])).count() == 0
    finally:
        node.server.shutdown()
        node.server.server_close()
        env.h.close()


def test_comment_recovery_exposes_key_and_never_retries_permission_denial(tmp_path: Path) -> None:
    class UnavailableNode(FakeNode):
        def answer(self, path: str, body: dict) -> tuple[int, dict]:
            if body["args"]["issue_id"] == "A":
                return 500, {"error": "service error"}
            return 403, {"code": "forbidden", "error": "access denied"}

    node = UnavailableNode()
    try:
        args = {"issue_id": "A", "request_id": "original-id", "content": "dispatch"}
        out, _, _ = run_session([call(1, "issue_comment_add", args),
                                 call(2, "issue_comment_add", {**args, "issue_id": "B"})],
                                {"BEATRICE_TEAM_URL": node.url, "BEATRICE_TEAM_TOKEN": TOKEN}, tmp_path)
        failure = payload(out[1])
        assert failure["data"]["retry_args"] == args
        assert failure["data"]["receipt_tool"] == "issue_comment_receipt"
        assert payload(out[2])["code"] == "forbidden"
        assert sorted(b["args"]["issue_id"] for _, b in node.requests) == ["A", "A", "B"]
    finally:
        node.server.shutdown()
        node.server.server_close()
