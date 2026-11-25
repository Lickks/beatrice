import json
import os
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from awb_node.team.native_history import transfer


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_only_authorized_native_history_enters_the_new_home(tmp_path, engine):
    src, dst, cwd = (tmp_path / n for n in ("old", "new", "work"))
    for p in (src, dst, cwd):
        p.mkdir()
    op = SimpleNamespace(unix_uid=os.getuid(), unix_gid=os.getgid())
    sid = str(uuid4())
    engine_home = Path(".xdt-server/v1") / (engine + "-home")
    if engine == "claude":
        import re
        rel = engine_home / "projects" / re.sub("[^a-zA-Z0-9]", "-", str(cwd)) / f"{sid}.jsonl"
        lines = [{"type": "assistant", "uuid": "boundary", "sessionId": sid, "cwd": str(cwd)},
                 {"type": "assistant", "uuid": "later", "sessionId": sid, "cwd": str(cwd)}]
    else:
        rel = engine_home / "sessions/2026/11/25" / f"rollout-2026-11-25T10-11-12-{sid}.jsonl"
        lines = [{"type": "session_meta", "payload": {"id": sid, "cwd": str(cwd)}}]
    history = src / rel
    history.parent.mkdir(parents=True)
    history.write_text("".join(json.dumps(line) + "\n" for line in lines))
    other = history.with_name(history.name.replace(sid, str(uuid4())))
    other.write_text("unrelated fixture")
    assert not transfer(op, engine, sid, src, tmp_path / "elsewhere", dst, cwd, legacy=True)
    assert transfer(op, engine, sid, src, cwd, dst, cwd,
                    through_assistant="boundary" if engine == "claude" else None)
    assert list(dst.rglob("*.jsonl")) == [dst / rel]
    assert json.loads((dst / rel).read_text()) == lines[0]
    (dst / rel).write_text("continued")
    assert transfer(op, engine, sid, src, cwd, dst, cwd)
    assert (dst / rel).read_text() == "continued"
