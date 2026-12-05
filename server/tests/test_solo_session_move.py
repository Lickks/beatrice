from pathlib import Path

from awb_common.store.types import AuthContext
from awb_node.rpc import RpcError, RpcRouter
import pytest

from test_usage_session_binding import sqlite_node_store


@pytest.mark.parametrize("engine", ["claude", "codex"])
@pytest.mark.parametrize("target_name", ["target", "default"])
def test_move_preserves_solo_binding_and_is_idempotent(tmp_path, monkeypatch, engine, target_name):
    store = sqlite_node_store(tmp_path)
    operator = store.create_operator("alice", "Alice")
    source = store.create_workspace(operator, "source")
    target = store.create_workspace(operator, target_name)
    session = store.create_session(operator, source, title="desktop-id", engine=engine)
    native_id = "11111111-2222-3333-4444-555555555555"
    store.update_session(session["id"], resume_id=native_id, operator_id=operator.id)
    router = RpcRouter(store)
    monkeypatch.setattr(router, "_workspace_root", lambda ctx, params: Path(operator.personal_root) / "workspaces" / params["workspace"])
    prepared = []
    monkeypatch.setattr(
        "awb_node.session.solo_move.prepare_native_history",
        lambda *args: prepared.append(args),
    )
    context = AuthContext(kind="operator", operator=operator)
    request = {"session_id": session["id"], "source": source.name, "target": target.name, "observe_only": False, "expected_resume_id": native_id}

    assert router.session_move_workspace(context, {**request, "observe_only": True})["workspace_name"] == source.name
    assert not prepared
    with pytest.raises(RpcError, match="resume identity changed"):
        router.session_move_workspace(context, {**request, "expected_resume_id": "replaced-native-id"})
    assert not prepared
    assert router.session_move_workspace(context, request)["workspace_name"] == target.name
    assert router.session_move_workspace(context, request)["workspace_name"] == target.name
    assert router.session_move_workspace(context, {**request, "observe_only": True})["workspace_name"] == target.name
    assert len(prepared) == 1
    assert store.get_session(operator, session["id"])["resume_id"] == native_id
    assert len(store.list_sessions(operator)) == 1



@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_legacy_binding_is_exact_and_scoped(tmp_path, engine):
    store = sqlite_node_store(tmp_path)
    alice = store.create_operator("alice", "Alice")
    bob = store.create_operator("bob", "Bob")
    workspace = store.create_workspace(alice, "source")
    other_workspace = store.create_workspace(alice, "other")
    bob_workspace = store.create_workspace(bob, "source")
    router = RpcRouter(store)
    ctx = AuthContext(kind="operator", operator=alice)
    request = dict(desktop_id="desktop-task", source=workspace.name, engine=engine, resume_id="native-id")

    def create(owner, project):
        session = store.create_session(owner, project, title=request["desktop_id"], engine=engine)
        store.update_session(session["id"], resume_id=request["resume_id"], operator_id=owner.id)
        return session["id"]

    create(bob, bob_workspace)
    create(alice, other_workspace)
    assert router.session_move_find_binding(ctx, request) == {"binding": None}
    sid = create(alice, workspace)
    assert router.session_move_find_binding(ctx, request) == {"binding": {"id": sid, "idle": True}}
    assert router.session_move_find_binding(ctx, {**request, "resume_id": "other-id"}) == {"binding": None}
    with pytest.raises(RpcError, match="requires the Solo account"):
        router.session_move_find_binding(AuthContext(kind="operator", operator=alice, actor_id=bob.id), request)
    store.update_session(sid, status="running", operator_id=alice.id)
    assert router.session_move_find_binding(ctx, request) == {"binding": {"id": sid, "idle": False}}
    create(alice, workspace)
    assert router.session_move_find_binding(ctx, request) == {"binding": None}

def test_move_rejects_another_operators_session(tmp_path):
    store = sqlite_node_store(tmp_path)
    alice = store.create_operator("alice", "Alice")
    bob = store.create_operator("bob", "Bob")
    source = store.create_workspace(alice, "source")
    session = store.create_session(alice, source, engine="codex")
    router = RpcRouter(store)

    with pytest.raises(RpcError, match="session not found"):
        router.session_move_workspace(
            AuthContext(kind="operator", operator=bob),
            {"session_id": session["id"], "source": "source", "target": "target", "observe_only": True, "expected_resume_id": None},
        )


def test_claude_move_back_preserves_new_history_and_operator_ownership(tmp_path):
    import json
    import os
    import stat
    from types import SimpleNamespace

    from awb_node.session.solo_move import MoveUnavailable, _copy_claude_history

    operator = SimpleNamespace(home_dir=tmp_path, unix_uid=os.getuid(), unix_gid=os.getgid())
    source = Path("/workspaces/source")
    target = Path("/workspaces/target")
    native_id = "11111111-2222-3333-4444-555555555555"
    projects = tmp_path / ".xdt-server" / "v1" / "claude-home" / "projects"
    first = projects / "-workspaces-source" / f"{native_id}.jsonl"
    second = projects / "-workspaces-target" / f"{native_id}.jsonl"
    first.parent.mkdir(parents=True)
    one = json.dumps({"sessionId": native_id, "cwd": str(source), "type": "user"}) + "\n"
    two = json.dumps({"sessionId": native_id, "cwd": str(target), "type": "assistant"}) + "\n"
    first.write_text(one)
    _copy_claude_history(operator, native_id, source, target)
    assert second.read_text() == one
    assert (second.stat().st_uid, second.stat().st_gid, stat.S_IMODE(second.stat().st_mode)) == (
        operator.unix_uid, operator.unix_gid, 0o600,
    )

    second.write_text(one + two)
    _copy_claude_history(operator, native_id, target, source)
    assert first.read_text() == one + two
    second.write_text(two)
    with pytest.raises(MoveUnavailable, match="diverged"):
        _copy_claude_history(operator, native_id, source, target)
    assert second.read_text() == two


def test_codex_move_finds_archived_rollout_beyond_active_listing_cap(tmp_path):
    from awb_node.session.codex_host import find_unique_rollout_path

    active = tmp_path / "sessions" / "2026" / "12" / "01"
    archived = tmp_path / "archived_sessions"
    active.mkdir(parents=True)
    archived.mkdir()
    for i in range(2001):
        (active / f"rollout-hidden-{i}.jsonl").touch()
    thread = "11111111-2222-3333-4444-555555555555"
    exact = archived / f"rollout-2026-12-01-{thread}.jsonl"
    exact.touch()
    assert find_unique_rollout_path(tmp_path, thread) == exact
    (active / exact.name).touch()
    assert find_unique_rollout_path(tmp_path, thread) is None
