from __future__ import annotations

import subprocess
from pathlib import Path
import os

import pytest

from awb_node.engine_update import EngineRuntimeManager, EngineUpdateError, _version


def test_version_rejects_shell_path() -> None:
    with pytest.raises(EngineUpdateError, match="invalid engine version"):
        _version("../../bin/sh")


def test_status_starts_empty(tmp_path: Path) -> None:
    status = EngineRuntimeManager(tmp_path).status()
    assert status["engines"]["claude"].get("current_version") is None
    assert status["engines"]["codex"].get("current_version") is None


def test_codex_release_requires_digest(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    manager = EngineRuntimeManager(tmp_path)
    monkeypatch.setattr(manager, "_urlopen", lambda *args, **kwargs: _Response({"assets": [{"name": "codex-x86_64-unknown-linux-musl.tar.gz", "browser_download_url": "https://example.invalid/codex"}]}))
    with pytest.raises(EngineUpdateError, match="trusted SHA256"):
        manager._codex_release("0.1.0")


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_apply_idempotent_without_network(tmp_path: Path) -> None:
    manager = EngineRuntimeManager(tmp_path)

    def fake_install(version: str, staging: Path) -> str:
        binary = staging / "release" / "node_modules" / ".bin" / "claude"
        binary.parent.mkdir(parents=True)
        binary.touch()
        return "a" * 64

    manager._install_claude = fake_install  # type: ignore[method-assign]
    result = manager.apply("claude", "2.1.280")
    assert result["state"] == "applied"
    assert manager.status()["engines"]["claude"]["current_version"] == "2.1.280"
    again = manager.apply("claude", "2.1.280")
    assert again["idempotent"] is True


class _Response:
    def __init__(self, value: dict) -> None:
        self.value = value

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self) -> bytes:
        import json
        return json.dumps(self.value).encode()
