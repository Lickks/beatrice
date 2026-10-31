"""Native media extraction contracts; POSIX ownership is exercised only on POSIX."""
from __future__ import annotations

import copy
import json
import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_node.team import media

PNG = b"\x89PNG\r\n\x1a\n" + b"test-image"


def context(tmp_path):
    root = tmp_path / "op"
    cwd = root / "workspaces" / "work"
    cwd.mkdir(parents=True)
    op = SimpleNamespace(personal_root=str(root), unix_uid=os.getuid() if os.name == "posix" else 30003,
                         unix_gid=os.getgid() if os.name == "posix" else 30003)
    return dict(op=op, cwd=str(cwd), chat_id="chat-1", chat_temp_dir=str(root / "tmp/chats/chat-1"))


def claude_result(payload):
    return {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tool-1",
        "content": [{"type": "text", "text": json.dumps(payload)},
                    {"type": "image", "data": "iVBOR-original", "mimeType": "image/png"}]}]}}


def test_existing_beatrice_blob_reused_without_copy_or_upload(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    path = str(Path(ctx["cwd"]) / "generated-images/picture.png")
    event = claude_result({"ok": True, "paths": [path], "attachments": [{"path": path, "blob_id": "blob-123"}]})
    original = copy.deepcopy(event)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("existing attachment must not be copied"))
    assert media.publish_media(event, **ctx) == [
        {"type": "team_media", "source_path": path, "path": "", "mime": "image/png", "blob_id": "blob-123"}]
    assert event == original
    assert not Path(ctx["chat_temp_dir"]).exists()


@pytest.mark.parametrize("result", ["data:image/png;base64,iVBOR", "iVBORw0KGgo=", "/9j/aaaa", "https://example.com/picture.png"])
def test_native_inline_or_remote_image_is_preserved_without_disk(tmp_path, monkeypatch, result):
    ctx = context(tmp_path)
    event = {"method": "item/completed", "params": {"item": {"type": "imageGeneration", "result": result}}}
    original = copy.deepcopy(event)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("inline/URL must not be copied"))
    assert media.publish_media(event, **ctx) == []
    assert event == original
    assert not Path(ctx["chat_temp_dir"]).exists()


def test_inline_tool_or_generation_with_saved_path_does_not_copy(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("SDK already carries image bytes"))
    events = [claude_result({"ok": True, "paths": ["draw.png"]}),
              {"type": "imageGeneration", "savedPath": "draw.png", "result": "iVBORw0KGgo="}]
    for event in events:
        original = copy.deepcopy(event)
        assert media.publish_media(event, **ctx) == []
        assert event == original


@pytest.mark.parametrize("field", ["savedPath", "result"])
def test_codex_generation_path_and_original_event(tmp_path, monkeypatch, field):
    ctx = context(tmp_path)
    event = {"method": "item/completed", "params": {"item": {"type": "imageGeneration", field: "draw.png"}}}
    original = copy.deepcopy(event)
    seen = []
    def fake_copy(source, root, target, uid, gid):
        seen.append((source, root, target, uid, gid))
        return str(target / "safe.png"), "image/png"
    monkeypatch.setattr(media, "_copy", fake_copy)
    result = media.publish_media(event, **ctx)
    assert result[0]["source_path"] == "draw.png"
    assert result[0]["path"] == str(Path(ctx["chat_temp_dir"]) / "safe.png")
    assert seen[0][0] == Path(ctx["cwd"]) / "draw.png"
    assert event == original


def test_per_run_dedupe_only_records_successful_publications(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    calls = []
    def copy_once(*args):
        calls.append(args)
        if len(calls) == 1:
            raise FileNotFoundError("file not saved yet")
        return str(Path(ctx["chat_temp_dir"]) / "safe.png"), "image/png"
    monkeypatch.setattr(media, "_copy", copy_once)
    event = {"type": "imageGeneration", "savedPath": "draw.png"}
    published = set()
    assert media.publish_media(event, **ctx, published=published) == []
    assert not published
    assert len(media.publish_media(event, **ctx, published=published)) == 1
    assert media.publish_media(event, **ctx, published=published) == []
    assert len(calls) == 2
    assert len(media.publish_media(event, **ctx, published=set())) == 1


def test_tool_images_and_json_paths_are_deduplicated(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    event = claude_result({"ok": True, "paths": ["draw.png", "draw.png"]})
    event["message"]["content"][0]["content"].pop()  # path-only tool output, no SDK inline image
    monkeypatch.setattr(media, "_copy", lambda *a: (str(Path(ctx["chat_temp_dir"]) / "safe.png"), "image/png"))
    assert len(media.publish_media(event, **ctx)) == 1
    codex = {"method": "item/completed", "params": {"item": {"type": "mcpToolCall", "result": {
        "content": [{"type": "image", "path": "draw.png"}]}}}}
    assert media.publish_media(codex, **ctx)[0]["source_path"] == "draw.png"


@pytest.mark.parametrize("event", [
    {"type": "assistant", "content": [{"type": "text", "text": '{"paths":["draw.png"]}'}]},
    {"type": "tool_use", "input": {"path": "draw.png"}},
    {"type": "tool_result", "isError": True, "path": "draw.png"},
    {"type": "imageGeneration", "savedPath": "../secret.png"},
    {"type": "imageGeneration", "savedPath": "/other/operator/image.png"},
    {"type": "imageGeneration", "savedPath": "file:///etc/secret.png"},
])
def test_untrusted_paths_prose_and_inputs_do_not_publish(tmp_path, monkeypatch, event):
    ctx = context(tmp_path)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("unsafe input reached copy"))
    assert media.publish_media(event, **ctx) == []


@pytest.mark.parametrize("field,value", [("chat_id", "../other"), ("chat_temp_dir", "/tmp/shared"), ("cwd", "/other/operator/workspaces/w")])
def test_scope_cannot_expand_to_workspace_or_other_chat(tmp_path, field, value):
    ctx = context(tmp_path)
    ctx[field] = value
    assert media.publish_media({"type": "image", "path": "draw.png"}, **ctx) == []


@pytest.mark.parametrize("data,expected", [(PNG, ("image/png", ".png")), (b"\xff\xd8\xffxx", ("image/jpeg", ".jpg")),
    (b"GIF89axx", ("image/gif", ".gif")), (b"RIFFxxxxWEBPxx", ("image/webp", ".webp")),
    (b"<svg><script/></svg>", None), (b"not-image", None)])
def test_mime_is_sniffed_from_allowed_image_signatures(data, expected):
    assert media._mime(data) == expected


@pytest.mark.skipif(os.name == "posix", reason="Windows-specific fail-closed contract")
def test_windows_does_not_claim_file_copy_success(tmp_path):
    ctx = context(tmp_path)
    (Path(ctx["cwd"]) / "draw.png").write_bytes(PNG)
    assert media.publish_media({"type": "image", "path": "draw.png"}, **ctx) == []
    assert not Path(ctx["chat_temp_dir"]).exists()


@pytest.mark.skipif(os.name != "posix", reason="L2: real POSIX dir_fd, no-follow and ownership required")
def test_posix_copy_has_operator_ownership_and_private_modes(tmp_path):
    ctx = context(tmp_path)
    source = Path(ctx["cwd"]) / "draw.png"
    source.write_bytes(PNG)
    result = media.publish_media({"type": "image", "path": "draw.png"}, **ctx)
    assert len(result) == 1
    copied = Path(result[0]["path"])
    assert copied.read_bytes() == PNG and source.read_bytes() == PNG
    info = copied.stat()
    assert (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (ctx["op"].unix_uid, ctx["op"].unix_gid, 0o600)
    for directory in (copied.parent, copied.parent.parent, copied.parent.parent.parent):
        assert stat.S_IMODE(directory.stat().st_mode) == 0o700


@pytest.mark.skipif(os.name != "posix", reason="L2: real POSIX filesystem restrictions required")
@pytest.mark.parametrize("case", ["leaf_link", "ancestor_link", "target_link", "hardlink", "directory", "fifo", "oversize", "not_image"])
def test_posix_rejects_links_special_files_and_invalid_images(tmp_path, case):
    ctx = context(tmp_path)
    cwd = Path(ctx["cwd"])
    source = cwd / "draw.png"
    if case == "leaf_link":
        real = cwd / "real.png"
        real.write_bytes(PNG)
        source.symlink_to(real)
    elif case == "ancestor_link":
        real = cwd / "real"
        real.mkdir()
        (real / "draw.png").write_bytes(PNG)
        (cwd / "linked").symlink_to(real, target_is_directory=True)
        source = cwd / "linked/draw.png"
    elif case == "directory":
        source.mkdir()
    elif case == "fifo":
        os.mkfifo(source)
    elif case == "hardlink":
        source.write_bytes(PNG)
        os.link(source, cwd / "other.png")
    elif case == "oversize":
        with source.open("wb") as stream:
            stream.truncate(media.MAX_IMAGE_BYTES + 1)
    elif case == "not_image":
        source.write_bytes(b"<svg>secret</svg>")
    else:
        source.write_bytes(PNG)
        outside = tmp_path / "outside"
        outside.mkdir()
        (Path(ctx["op"].personal_root) / "tmp").symlink_to(outside, target_is_directory=True)
    assert media.publish_media({"type": "image", "path": str(source)}, **ctx) == []
    assert not list(tmp_path.rglob("*.webp"))
