from __future__ import annotations

import os
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest

from awb_common.node_ops import NodeOpsError
from awb_common.solo_im_prompt import FOLLOWUP_INSTRUCTIONS
from awb_node.team import solo_im_turns
from awb_node.team.engines import TurnResult


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_node_personal_turn_is_scoped_to_operator_and_resumes(monkeypatch, tmp_path, engine):
    user = SimpleNamespace(id="op-a", active=True, unix_uid=os.getuid())
    other = SimpleNamespace(id="op-b", active=True)
    workdir = tmp_path / "docs"
    workdir.mkdir()
    workspace = SimpleNamespace(name="docs", path=workdir)
    report = workdir / "report.txt"
    report.write_bytes(b"OK")
    secret = tmp_path / "outside.txt"
    secret.write_bytes(b"outside")
    (workdir / "shortcut").symlink_to(secret)
    sessions = {}
    created = []
    bindings = []

    def create(op, ws, *, title, engine, session_id):
        assert op is user and ws is workspace
        created.append(session_id)
        sessions[session_id] = {"workspace_path": str(ws.path), "engine": engine, "resume_id": None}
        return dict(sessions[session_id])

    def update(session_id, *, resume_id, operator_id):
        assert operator_id == user.id
        sessions[session_id]["resume_id"] = resume_id

    def bind(op, session_id, native, *, engine):
        assert op is user
        bindings.append((session_id, engine, native))

    store = SimpleNamespace(get_operator_by_name={"alice": user, "bob": other}.get,
                            get_workspace=lambda op, name: workspace if op is user and name == "docs" else None,
                            get_session=lambda op, sid: sessions.get(sid) if op is user else None,
                            create_session=create, update_session=update, bind_usage_session=bind)
    attested = []
    router = SimpleNamespace(quota_status=lambda *_: {"exceeded": False},
                             _workspace_root=lambda *_: workspace.path,
                             team_solo_attach=lambda auth, args: attested.append((auth.operator, args["session_id"])))
    monkeypatch.setattr("awb_common.isolation.ensure_os_tree", lambda *_: None)
    monkeypatch.setattr(solo_im_turns, "node_router", lambda _: router)
    monkeypatch.setattr(solo_im_turns, "list_models", lambda **_: {"models": [{"id": "m"}]})
    requests = []

    def make_turn(selected, *, req, sink, operator, **_):
        assert selected == engine and operator is user
        requests.append(req)

        def run():
            sink.message("tool_use", tool="beatrice_team", call_id="1", input={"hidden": "secret"})
            sink.session("native")
            return TurnResult(output="已派单", session_id="native")

        return SimpleNamespace(run=run)

    monkeypatch.setattr(solo_im_turns, "make_turn", make_turn)
    methods = solo_im_turns.admin_handlers(SimpleNamespace(store=store, ccmgr=None, codex=None, settings=None))
    conversation = str(uuid4())
    assert methods["solo_im_turn_status"]({"user_id": "alice", "delivery_id": str(uuid4())}) == {"lost": True}

    for _ in range(2):
        delivery = str(uuid4())
        args = {"user_id": "alice", "delivery_id": delivery}
        start = {**args, "conversation_id": conversation, "engine": engine, "permission_mode": "ask",
                 "workspace": "docs", "model": "m", "effort": "", "prompt": "派单", "team_token": "test"}
        assert methods["solo_im_turn_start"](start) == {"accepted": True}
        assert methods["solo_im_turn_start"](start) == {"accepted": True}
        with pytest.raises(NodeOpsError):
            methods["solo_im_turn_status"]({**args, "user_id": "bob"})
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            status = methods["solo_im_turn_status"](args)
            if status["result"] is not None:
                break
            time.sleep(.005)
        assert status["result"]["output"] == "已派单"
        assert status["events"] == [{"type": "tool_use", "tool": "beatrice_team", "call_id": "1", "content": ""}]

    assert attested == [(user, conversation), (user, conversation)]
    assert len(created) == 1 and len(bindings) == 2
    assert [request.resume_id for request in requests] == [None, "native"]
    assert all(FOLLOWUP_INSTRUCTIONS in request.brief for request in requests)
    assert all(request.permission_mode == "ask" for request in requests)
    assert all(("pathToClaudeCodeExecutable" in request.extra_options) == (engine == "claude")
               for request in requests)

    get_file = methods["solo_im_turn_read_file"]
    got = get_file({**args, "path": str(report)})
    assert got == {"name": "report.txt", "mime": "text/plain", "size": 2, "base64": "T0s="}
    for path in (secret, workdir / "shortcut"):
        with pytest.raises(NodeOpsError):
            get_file({**args, "path": str(path)})
    with pytest.raises(NodeOpsError):
        get_file({**args, "user_id": "bob", "path": str(report)})
