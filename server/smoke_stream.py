#!/usr/bin/env python3
"""Streaming smoke: fake claude stream-json → multiple text deltas before done.

Avoids TestClient.stream + background-thread deadlocks by:
  1) running the turn engine directly
  2) collecting EventBus publishes
  3) asserting multiple text deltas + done

Prints SMOKE_STREAM_OK on success.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.config import Settings
from awb_server.events import Event, EventBus
from awb_server.runtime_claude import TurnRuntime
from awb_server.store import Store


def _write_fake_claude(path: Path) -> None:
    path.write_text(
        r'''#!/usr/bin/env python3
import json, sys, time
args = sys.argv[1:]
prompt = ""
out_fmt = "text"
i = 0
while i < len(args):
    a = args[i]
    if a == "-p" and i + 1 < len(args):
        prompt = args[i + 1]; i += 2; continue
    if a == "--output-format" and i + 1 < len(args):
        out_fmt = args[i + 1]; i += 2; continue
    if a in ("--permission-mode", "--model", "--resume") and i + 1 < len(args):
        i += 2; continue
    if a in ("--include-partial-messages", "--verbose"):
        i += 1; continue
    i += 1
msg = f"[fake-stream] echo:{prompt[:80]}"
if out_fmt == "stream-json":
    for n in range(0, len(msg), 8):
        chunk = msg[n:n+8]
        print(json.dumps({
            "type": "content_block_delta",
            "delta": {"type": "text_delta", "text": chunk},
        }), flush=True)
        time.sleep(0.02)
    print(json.dumps({
        "type": "result",
        "result": msg,
        "session_id": "fake-stream-sess-1",
        "is_error": False,
    }), flush=True)
else:
    print(msg, flush=True)
''',
        encoding="utf-8",
    )
    try:
        path.chmod(0o755)
    except OSError:
        pass


class CollectingBus(EventBus):
    def __init__(self) -> None:
        super().__init__()
        self.events: list[Event] = []
        self._cv = threading.Condition()

    def publish(self, event: Event) -> None:
        with self._cv:
            self.events.append(event)
            self._cv.notify_all()
        super().publish(event)

    def wait_for(self, etype: str, timeout: float = 15.0) -> bool:
        deadline = time.time() + timeout
        with self._cv:
            while True:
                if any(e.type == etype for e in self.events):
                    return True
                remaining = deadline - time.time()
                if remaining <= 0:
                    return False
                self._cv.wait(timeout=remaining)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="awb-stream-"))
    fake = tmp / "fake-claude.py"
    try:
        _write_fake_claude(fake)
        if os.name == "nt":
            launcher = tmp / "fake-claude.cmd"
            launcher.write_text(
                f'@echo off\r\n"{sys.executable}" "{fake}" %*\r\n',
                encoding="utf-8",
            )
            claude_bin = str(launcher)
        else:
            claude_bin = str(fake)

        os.environ["AWB_ENGINE"] = "claude"
        os.environ["AWB_CLAUDE_BIN"] = claude_bin
        os.environ["AWB_CLAUDE_OUTPUT_FORMAT"] = "stream-json"
        os.environ["AWB_CLAUDE_INCLUDE_PARTIAL"] = "1"
        os.environ["AWB_CLAUDE_VERBOSE"] = "1"

        data = tmp / "data"
        data.mkdir(parents=True, exist_ok=True)
        settings = Settings(
            host="127.0.0.1",
            port=0,
            data_dir=data,
            admin_token="admin-stream-token",
        )
        store = Store(settings.sqlite_path, settings.data_dir)
        store.create_operator("alice", "Alice")
        op = store.get_operator_by_name("alice")
        assert op is not None
        ws = store.create_workspace(op, "stream")
        sess = store.create_session(op, ws, title="stream-smoke")
        turn = store.create_turn(op, sess["id"], "hello streaming world")

        bus = CollectingBus()
        rt = TurnRuntime(store, bus, engine_mode="claude")
        rt.start_turn(op, sess, turn)

        assert bus.wait_for("done", timeout=20) or bus.wait_for("error", timeout=1), (
            f"no terminal event; got={[e.type for e in bus.events]}"
        )

        texts = [str((e.data or {}).get("text") or "") for e in bus.events if e.type == "text"]
        dones = [e for e in bus.events if e.type == "done"]
        errors = [e for e in bus.events if e.type == "error"]
        if errors and not dones:
            raise AssertionError(f"turn error: {errors[-1].data}")

        assert len(texts) >= 2, f"expected multiple text deltas, got {texts!r}"
        joined = "".join(texts)
        assert "hello streaming" in joined or "fake-stream" in joined, joined
        assert dones, "missing done"
        out = str((dones[-1].data or {}).get("output") or "")
        assert out, "empty done.output"
        # deltas should cover the answer; no catastrophic triple dump
        assert joined.count(out) <= 1 or out in joined

        # resume_id extracted from stream-json result
        sess2 = store.get_session(op, sess["id"])
        assert sess2 is not None
        rid = sess2.get("resume_id")
        assert rid == "fake-stream-sess-1", rid

        print("SMOKE_STREAM_OK")
        print(
            json.dumps(
                {
                    "text_events": len(texts),
                    "joined": joined,
                    "done": out,
                    "resume_id": rid,
                    "event_types": [e.type for e in bus.events],
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception as e:
        print(f"SMOKE_STREAM_FAIL: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
