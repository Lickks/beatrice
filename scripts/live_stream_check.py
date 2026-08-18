#!/usr/bin/env python3
"""Live multi-delta check against local Docker AWB (port 8788)."""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8788"


def login() -> str:
    password = os.environ.get("AWB_ALICE_PASSWORD", "")
    if not password:
        raise RuntimeError("AWB_ALICE_PASSWORD is required")
    req = urllib.request.Request(
        BASE + "/auth/login",
        data=json.dumps({"operator": "alice", "password": password}).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            body = json.loads(response.read().decode())
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"login HTTP {exc.code}: {exc.read().decode()}") from exc
    token = body.get("node_access_token") or body.get("node_token") or body.get("access_token")
    if not token:
        raise RuntimeError("login response did not include a Node token")
    return token


def rpc(tok: str, method: str, params: dict | None = None):
    req = urllib.request.Request(
        BASE + "/rpc",
        data=json.dumps({"method": method, "params": params or {}}).encode(),
        headers={
            "Authorization": f"Bearer {tok}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"rpc {method} HTTP {e.code}: {e.read().decode()}") from e
    if "error" in body:
        raise RuntimeError(body)
    return body["result"]


def main() -> int:
    tok = login()
    print("token_len", len(tok), "prefix", tok[:10])
    print("whoami", rpc(tok, "whoami")["name"])
    try:
        rpc(tok, "workspace_create", {"name": "stream-live"})
    except Exception as e:
        print("workspace note", e)

    sess = rpc(tok, "session_create", {"workspace": "stream-live", "title": "multi-delta"})
    sid = sess["id"]
    texts: list[str] = []
    times: list[float] = []
    done = None
    err = None
    t0 = time.time()

    def reader() -> None:
        nonlocal done, err
        req = urllib.request.Request(
            f"{BASE}/stream?session_id={sid}",
            headers={
                "Authorization": f"Bearer {tok}",
                "Accept": "text/event-stream",
            },
        )
        with urllib.request.urlopen(req, timeout=180) as resp:
            buf = b""
            while True:
                chunk = resp.read(1)
                if not chunk:
                    break
                buf += chunk
                while b"\n\n" in buf:
                    block, buf = buf.split(b"\n\n", 1)
                    for line in block.split(b"\n"):
                        if not line.startswith(b"data: "):
                            continue
                        raw = line[6:].decode("utf-8", "replace").strip()
                        if not raw or raw == "{}":
                            continue
                        try:
                            ev = json.loads(raw)
                        except Exception:
                            continue
                        t = ev.get("type")
                        data = ev.get("data") or {}
                        if t == "text":
                            texts.append(str(data.get("text") or ""))
                            times.append(round(time.time() - t0, 3))
                            print(f"+{times[-1]:6.3f}s TEXT[{len(texts)}] {texts[-1]!r}")
                        elif t == "done":
                            done = data
                            print(f"+{time.time() - t0:6.3f}s DONE")
                            return
                        elif t == "error":
                            err = data
                            print("ERROR", data)
                            return
                        elif t in ("turn_started", "tool"):
                            print(t)

    th = threading.Thread(target=reader, daemon=True)
    th.start()
    time.sleep(0.5)
    msg = "请用中文写大约 80 字，解释什么是流式输出。不要列表。"
    started = rpc(tok, "turn_start", {"session_id": sid, "message": msg})
    print("turn", started["turn_id"])
    tid = started["turn_id"]
    deadline = time.time() + 150
    while time.time() < deadline and done is None and err is None:
        st = rpc(tok, "turn_get", {"turn_id": tid})
        if st["status"] in ("done", "error", "interrupted"):
            time.sleep(0.8)
            break
        time.sleep(0.3)
    th.join(timeout=2)

    joined = "".join(texts)
    summary = {
        "text_events": len(texts),
        "first_delta_s": times[0] if times else None,
        "span_s": (times[-1] - times[0]) if len(times) > 1 else 0,
        "joined": joined[:240],
        "done_out": str((done or {}).get("output") or "")[:240],
        "err": err,
    }
    print("SUMMARY", summary)
    if err:
        raise SystemExit(f"LIVE_MULTI_DELTA_FAIL err={err}")
    if len(texts) < 3:
        raise SystemExit(f"LIVE_MULTI_DELTA_FAIL deltas={len(texts)} texts={texts!r}")
    if not done:
        raise SystemExit("LIVE_MULTI_DELTA_FAIL no done")
    s2 = rpc(tok, "session_create", {"workspace": "stream-live", "title": "peer"})
    print("sessions_distinct", sid != s2["id"], sid, s2["id"])
    print("LIVE_MULTI_DELTA_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
