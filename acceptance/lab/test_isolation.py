"""跨账号隔离:I-01 ~ I-06;沙箱进程的 OOM 优先级:N-03。"""

from __future__ import annotations

import base64
import time

import pytest
from websockets.sync.client import connect

from lab import Cp, acc_name


@pytest.mark.case("I-01")
def test_cross_account_workspace_file_access_denied(cp: Cp, tmp_account) -> None:
    a = tmp_account().login()
    b_acct = tmp_account()
    b = b_acct.login()

    ws_b = acc_name("ws")
    b.must("workspace_create", {"name": ws_b})
    b.must("fs_write", {"workspace": ws_b, "path": "secret.txt", "content": "B-secret"})

    # 接口入口:A 用自己的 token,拿 B 的工作区名去读/写。
    r_read = a.rpc("fs_read", {"workspace": ws_b, "path": "secret.txt"})
    assert not r_read.ok, f"A 不应读到 B 工作区的文件: {r_read.status} {r_read.body!r:.300}"
    r_write = a.rpc("fs_write", {"workspace": ws_b, "path": "secret.txt", "content": "HACKED"})
    assert not r_write.ok, f"A 不应写入 B 工作区的文件: {r_write.status} {r_write.body!r:.300}"

    # 下载入口:同样用 A 的 token + B 的工作区名。
    r_dl = a.get(f"/fs/download?workspace={ws_b}&path=secret.txt")
    assert r_dl.status != 200, f"A 不应能下载 B 工作区的文件: {r_dl.status}"

    # B 的文件本身不受影响。
    still = b.must("fs_read", {"workspace": ws_b, "path": "secret.txt"})
    assert still["content"] == "B-secret"


@pytest.mark.case("I-02")
def test_token_rejected_on_unassigned_node(me) -> None:
    node_b_url = "http://10.0.9.217:8790"
    from lab import http

    r = http(
        "POST",
        f"{node_b_url}/rpc",
        json_body={"jsonrpc": "2.0", "id": 1, "method": "whoami", "params": {}},
        token=me.token,
    )
    assert r.status in (401, 403), f"A 的 token 不应被不归属的节点接受: {r.status} {r.body!r:.300}"


@pytest.mark.case("I-03")
def test_path_escape_denied(me, workspace: str) -> None:
    me.must("fs_write", {"workspace": workspace, "path": "inside.txt", "content": "ok"})

    for evil in ("../../../../etc/passwd", "/etc/passwd", "../inside.txt"):
        r = me.rpc("fs_read", {"workspace": workspace, "path": evil})
        assert not r.ok, f"路径穿越应被拒绝({evil!r}),实际: {r.status} {r.body!r:.300}"
        rw = me.rpc("fs_write", {"workspace": workspace, "path": evil, "content": "pwned"})
        assert not rw.ok, f"路径穿越写入应被拒绝({evil!r}),实际: {rw.status} {rw.body!r:.300}"

    # 工作区内的正常文件没受影响。
    still = me.must("fs_list", {"workspace": workspace, "path": ""})
    names = {e["name"] for e in still["entries"]}
    assert names == {"inside.txt"}


def _open_term(node, workspace: str):
    ws_url = node.ws_url(f"/term?workspace={workspace}")
    sock = connect(ws_url, additional_headers={"Authorization": f"Bearer {node.token}"})
    ready = sock.recv(timeout=10)
    return sock, ready


def _run_shell(sock, cmd: str, *, wait_s: float = 1.5) -> str:
    sock.send(cmd + "\n")
    out = []
    deadline = time.monotonic() + wait_s
    while time.monotonic() < deadline:
        try:
            chunk = sock.recv(timeout=deadline - time.monotonic())
        except TimeoutError:
            break
        if isinstance(chunk, bytes):
            out.append(chunk.decode("utf-8", "replace"))
        else:
            out.append(chunk)
    return "".join(out)


@pytest.mark.case("I-04")
def test_terminal_whoami_is_own_user_and_cannot_read_other_home(cp: Cp, tmp_account) -> None:
    a_acct = tmp_account()
    b_acct = tmp_account()
    a = a_acct.login()
    b = b_acct.login()

    b_who = b.must("whoami")
    b_home = f"{b_who['personal_root']}/home"

    ws_a = acc_name("ws")
    a.must("workspace_create", {"name": ws_a})
    sock, ready = _open_term(a, ws_a)
    try:
        assert "pid" in ready or (isinstance(ready, str) and "pid" in ready)
        out = _run_shell(sock, "whoami")
        assert "root" not in out.lower(), f"term 里的 whoami 不应是 root: {out!r:.300}"

        leak = _run_shell(sock, f"cat {b_home}/.bashrc 2>&1; echo END_$?")
        assert "END_0" not in leak, f"A 不应能读到 B 的 HOME: {leak!r:.500}"
    finally:
        sock.close()


@pytest.mark.case("N-03")
def test_sandbox_processes_are_killed_before_node_on_oom(me, workspace: str) -> None:
    sock, _ready = _open_term(me, workspace)
    try:
        out = _run_shell(sock, "echo ADJ_$(cat /proc/self/oom_score_adj)_END")
    finally:
        sock.close()
    assert "ADJ_800_END" in out, f"沙箱进程的 oom_score_adj 应为 800: {out!r:.300}"


@pytest.mark.case("I-05")
def test_own_view_only_workspaces_sessions_usage(cp: Cp, tmp_account) -> None:
    a = tmp_account().login()
    b = tmp_account().login()

    ws_a = acc_name("ws")
    ws_b = acc_name("ws")
    a.must("workspace_create", {"name": ws_a})
    b.must("workspace_create", {"name": ws_b})
    sid_b = b.must("session_create", {"workspace": ws_b, "engine": "claude", "title": "b-only"})["id"]

    a_list = a.must("workspace_list", {})
    a_names = {w["name"] for w in a_list["workspaces"]}
    assert ws_a in a_names
    assert ws_b not in a_names, "A 的工作区列表里不应出现 B 的工作区"

    r = a.rpc("session_get", {"session_id": sid_b})
    assert not r.ok, f"A 不应看到 B 的会话: {r.status} {r.body!r:.300}"

    usage = a.must("operator_usage", {"days": 1})
    assert usage is not None


@pytest.mark.case("I-06")
def test_cannot_read_or_stop_other_session(cp: Cp, tmp_account) -> None:
    a = tmp_account().login()
    b = tmp_account().login()

    ws_b = acc_name("ws")
    b.must("workspace_create", {"name": ws_b})
    sid_b = b.must("session_create", {"workspace": ws_b, "engine": "claude", "title": "b-only"})["id"]

    r_read = a.rpc("session_get", {"session_id": sid_b})
    assert not r_read.ok, f"A 用 B 的会话 id 读取应被拒: {r_read.status} {r_read.body!r:.300}"

    # 停止会话只有节点管理端点,且要求管理员票,operator 的 bearer 票不认。
    r_stop = a.post(f"/internal/admin/sessions/{sid_b}/stop", json_body={})
    assert r_stop.status in (401, 403), f"A 的操作员票不应能停 B 的会话: {r_stop.status} {r_stop.body!r:.300}"

    # B 的会话没受影响。
    still = b.must("session_get", {"session_id": sid_b})
    assert still["id"] == sid_b
