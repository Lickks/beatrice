#!/usr/bin/env python3
"""Smoke AWB Server in Docker: tmux carrier + real Claude Code turn WRITE.

Requires: docker compose lab up on :8788
Prints: SMOKE_AWB_TMUX_DOCKER_OK
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = os.environ.get("AWB_URL", "http://127.0.0.1:8788").rstrip("/")
ADMIN = os.environ.get("AWB_ADMIN_TOKEN", "admin-docker-token")
COMPOSE = ROOT / "deploy" / "docker" / "docker-compose.yml"


def http_json(method: str, path: str, *, token: str | None = None, body: dict | None = None):
    data = None
    headers = {"Accept": "application/json"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            return e.code, json.loads(raw) if raw else {"error": str(e)}
        except json.JSONDecodeError:
            return e.code, {"error": raw}


def rpc(token: str, method: str, params: dict | None = None):
    status, body = http_json(
        "POST",
        "/rpc",
        token=token,
        body={"method": method, "params": params or {}},
    )
    return status, body


def must_rpc(token: str, method: str, params: dict | None = None):
    status, body = rpc(token, method, params)
    if status != 200 or "error" in body or "result" not in body:
        raise RuntimeError(f"{method} failed: {status} {body}")
    return body["result"]


def wait_health(timeout: float = 90.0) -> None:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            status, body = http_json("GET", "/health")
            if status == 200 and body.get("status") == "ok":
                return
            last = (status, body)
        except Exception as e:
            last = e
        time.sleep(1.5)
    raise RuntimeError(f"health timeout: {last}")


def docker_exec(*args: str, user: str = "awb") -> str:
    # Server runs as non-root `awb`; tmux socket is under /tmp/tmux-<uid>/.
    cmd = ["docker", "exec", "-u", user, "awb-server-tmux", *args]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"docker exec failed: {args} {r.stderr or r.stdout}")
    return r.stdout


def main() -> int:
    # ensure compose is up
    env_file = ROOT / "deploy" / "docker" / ".env.lab"
    compose_cmd = [
        "docker",
        "compose",
        "-f",
        str(COMPOSE),
        "up",
        "--build",
        "-d",
    ]
    if env_file.is_file():
        compose_cmd = [
            "docker",
            "compose",
            "-f",
            str(COMPOSE),
            "--env-file",
            str(env_file),
            "up",
            "--build",
            "-d",
        ]
    print("==> docker compose up --build -d")
    r = subprocess.run(
        compose_cmd,
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        print(r.stdout)
        print(r.stderr, file=sys.stderr)
        print("SMOKE_AWB_TMUX_DOCKER_FAIL: compose up", file=sys.stderr)
        return 1

    print("==> wait health")
    wait_health()

    # get alice token from container volume via docker exec
    print("==> load alice token")
    try:
        profile_raw = docker_exec("cat", "/data/alice-profile.json")
        profile = json.loads(profile_raw)
        token = (profile.get("client_profile") or profile).get("access_token")
        if not token:
            # issue fresh
            out = docker_exec(
                "python",
                "/opt/awb/control/awbctl.py",
                "--data-dir",
                "/data",
                "token",
                "issue",
                "--operator",
                "alice",
                "--profile",
                "--server-url",
                "http://127.0.0.1:8788",
            )
            token = json.loads(out)["access_token"]
    except Exception as e:
        print(f"token bootstrap: {e}", file=sys.stderr)
        # fallback admin create
        status, _ = http_json("GET", "/health")
        raise

    who = must_rpc(token, "whoami")
    assert who.get("name") == "alice", who

    # workspace may already exist from a previous lab run
    st, body = rpc(token, "workspace_create", {"name": "tmux-lab"})
    if st == 200:
        pass
    elif body.get("code") == "workspace_error" and "already" in str(body.get("error", "")).lower():
        pass
    else:
        raise RuntimeError(f"workspace_create failed: {st} {body}")

    sess = must_rpc(token, "session_create", {"workspace": "tmux-lab", "title": "tmux-e2e"})
    sid = sess["id"]

    # ensure tmux carrier
    print("==> session_tmux_ensure")
    tmux_info = must_rpc(token, "session_tmux_ensure", {"session_id": sid})
    assert tmux_info.get("tmux_session", "").startswith("awb-"), tmux_info
    print("    tmux:", tmux_info)

    ls = docker_exec("tmux", "ls")
    assert "awb-" in ls, ls
    print("==> tmux ls\n", ls)

    # turn via claude-tmux + real Claude Code WRITE
    print("==> turn_start WRITE inside tmux")
    started = must_rpc(
        token,
        "turn_start",
        {
            "session_id": sid,
            "message": "WRITE from-tmux.txt <<<\nhello-tmux-claude\n>>>",
        },
    )
    turn_id = started["turn_id"]
    deadline = time.time() + 60
    turn = None
    while time.time() < deadline:
        turn = must_rpc(token, "turn_get", {"turn_id": turn_id})
        if turn["status"] in ("done", "error", "interrupted"):
            break
        time.sleep(0.4)
    assert turn and turn["status"] == "done", turn

    # file via fs_read
    f = must_rpc(token, "fs_read", {"workspace": "tmux-lab", "path": "from-tmux.txt"})
    content = str(f.get("content", "")).strip()
    assert "hello-tmux-claude" in content, f

    # admin list
    st, adm = rpc(ADMIN, "admin_tmux_list", {})
    # admin token is not operator token for rpc auth - use bearer admin
    st, adm = http_json(
        "POST",
        "/rpc",
        token=ADMIN,
        body={"method": "admin_tmux_list", "params": {}},
    )
    assert st == 200, adm
    sessions = (adm.get("result") or {}).get("sessions") or []
    assert any(s.startswith("awb-") for s in sessions), sessions

    print("SMOKE_AWB_TMUX_DOCKER_OK")
    print(json.dumps({"session_id": sid, "tmux": tmux_info, "turn_id": turn_id}, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as e:
        print(f"SMOKE_AWB_TMUX_DOCKER_FAIL: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        raise SystemExit(1)
