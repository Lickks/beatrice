"""C2：下载端点的 ETag 必须来自发布元数据，绝不现场 hash 全文件。

审计问题 C2（perf-20260920）：``client_release.file_etag`` 每个下载请求把几百 MB
安装包全文件读一遍算 SHA-256 当 ETag，而上传时哈希已经算好存库；Range 分 N 段
断点续传就是 N 倍放大。冻结决策：已发布元数据是唯一 ETag 权威（固定 SHA-256
派生）；文件缺失或大小与元数据不符拒绝发送，绝不现场 hash 兜底。

机械判据（mutation）：把 ``file_etag`` 的读文件函数换成抛错的哨兵后，下载
端点仍可用——旧实现直接炸，元数据实现零读盘。另钉住：ETag 与元数据哈希
一致、304 命中、Range 返回 206、未登记 404。
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def release_app(tmp_path: Path):
    """真 CP app + SQLite store：发布一个带 win32-x64 资产的版本。"""
    from unittest.mock import patch

    from sqlalchemy import create_engine
    from sqlalchemy.pool import StaticPool

    from awb_common.config import Settings
    from awb_cp.app import create_control_plane_app
    from awb_cp.client_release import ClientReleaseService
    from awb_cp.control_store import ControlStore

    class MemoryStoreProxy:
        pass

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    class _PayloadStore:
        """ControlStore 的平台设置走真库；upload 用的 MemoryStore 契约在这里不需要。"""

    settings = Settings(
        role="control-plane",
        data_dir=tmp_path,
        admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
        node_admin_token_ttl_sec=3600,
    )
    store = ControlStore(engine=engine)
    with patch("awb_cp.control_store.ControlStore", return_value=store):
        app = create_control_plane_app(settings)
    app.state.control_store = store
    return app, store


def _publish_release(app, store, tmp_path: Path, content: bytes) -> dict:
    """直接用 service.upload + save + publish 走真实链路发布一个版本。"""
    import asyncio

    from awb_cp.client_release import ClientReleaseService

    service: ClientReleaseService = app.state.client_releases

    class AsyncFile:
        def __init__(self, payload: bytes) -> None:
            import io

            self.stream = io.BytesIO(payload)

        async def read(self, size: int) -> bytes:
            return self.stream.read(size)

    asset = asyncio.run(
        service.upload("1.0.0", "win32-x64", "Beatrice.zip", AsyncFile(content))
    )
    release = {
        "version": "1.0.0",
        "date": "2026-09-20",
        "assets": {"win32-x64": asset},
        "contentByLocale": {
            "zh-CN": {"topics": [{"title": "发布", "category": "fix"}]},
            "en": {"topics": [{"title": "Release", "category": "fix"}]},
        },
    }
    service.save(release)
    service.publish("1.0.0")
    return asset


def _download(client: TestClient, path: str, headers: dict | None = None):
    return client.get(f"/client-updates/files/{path}", headers=headers or {})


def test_download_etag_comes_from_metadata_not_ondisk_hash(
    release_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, _store = release_app
    content = b"installer-payload-" * 1024  # ~17KB，够单请求也够 Range
    _publish_release(app, app.state.control_store, tmp_path, content)
    client = TestClient(app)

    # 哨兵：file_etag 一旦被调用（现场 hash）就炸。元数据实现不该碰它。
    import awb_cp.client_release as cr

    def _sentinel(path: Path) -> str:
        raise AssertionError("下载端点不得现场 hash 文件（file_etag 被调用）")

    monkeypatch.setattr(cr, "file_etag", _sentinel)

    first = _download(client, "win32-x64/1.0.0/Beatrice.zip")
    assert first.status_code == 200, first.text
    assert first.content == content
    etag = first.headers["etag"]
    assert etag == f'"{hashlib.sha256(content).hexdigest()}"', (
        "ETag 必须与发布元数据里的 sha256 一致"
    )

    # 304 命中：If-None-Match 用元数据 ETag。
    cached = _download(client, "win32-x64/1.0.0/Beatrice.zip", {"If-None-Match": etag})
    assert cached.status_code == 304
    assert cached.headers["etag"] == etag

    # Range → 206，If-Range 命中元数据 ETag。
    ranged = _download(
        client,
        "win32-x64/1.0.0/Beatrice.zip",
        {"Range": f"bytes=0-{len(content)//2 - 1}"},
    )
    assert ranged.status_code == 206
    assert ranged.headers["content-range"].startswith(f"bytes 0-{len(content)//2 - 1}/{len(content)}")

    if_ranged = _download(
        client,
        "win32-x64/1.0.0/Beatrice.zip",
        {"Range": "bytes=0-1", "If-Range": etag},
    )
    assert if_ranged.status_code == 206
    assert if_ranged.content == content[:2]


def test_download_rejects_when_file_size_mismatches_metadata(
    release_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """文件被外部改坏（大小与元数据不符）→ 拒绝发送，绝不现场 hash 兜底。"""
    app, _store = release_app
    content = b"payload-" * 1024
    _publish_release(app, app.state.control_store, tmp_path, content)
    client = TestClient(app)

    target = (
        app.state.client_releases.root / "files" / "win32-x64" / "1.0.0" / "Beatrice.zip"
    )
    # 外部篡改：换内容、变大小。
    target.write_bytes(b"tampered")

    import awb_cp.client_release as cr

    def _sentinel(path: Path) -> str:
        raise AssertionError("尺寸不符也不得现场 hash 兜底（file_etag 被调用）")

    monkeypatch.setattr(cr, "file_etag", _sentinel)

    response = _download(client, "win32-x64/1.0.0/Beatrice.zip")
    assert response.status_code in (404, 410), response.text
    assert response.json()["code"] in ("not_found", "gone")


def test_download_unregistered_file_is_404(release_app, tmp_path: Path) -> None:
    """没登记的文件（哪怕物理存在）明确 404，不猜 ETag 也不发送。"""
    app, _store = release_app
    content = b"payload-" * 1024
    _publish_release(app, app.state.control_store, tmp_path, content)
    client = TestClient(app)

    # 物理存在但未登记：旧实现（resolve_file 直接发盘上文件）会发 200，
    # 元数据实现必须 404——这是 mutation 能变红的关键。
    stray_dir = app.state.client_releases.root / "files" / "darwin-arm64" / "1.0.0"
    stray_dir.mkdir(parents=True, exist_ok=True)
    (stray_dir / "Beatrice.zip").write_bytes(content)

    # 未登记路径：版本存在但 platform 资产不存在。
    missing = _download(client, "darwin-arm64/1.0.0/Beatrice.zip")
    assert missing.status_code == 404

    # 完全不存在的版本。
    missing_version = _download(client, "win32-x64/9.9.9/Beatrice.zip")
    assert missing_version.status_code == 404


def test_download_withdrawn_release_is_404(release_app, tmp_path: Path) -> None:
    """已撤回的版本即使文件还在盘上、元数据还登记着，也明确 404（C2 冻结决策）。"""
    app, _store = release_app
    content = b"withdrawn-" * 512
    _publish_release(app, app.state.control_store, tmp_path, content)
    app.state.client_releases.withdraw("1.0.0")
    client = TestClient(app)

    response = _download(client, "win32-x64/1.0.0/Beatrice.zip")
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_download_draft_release_is_404(release_app, tmp_path: Path) -> None:
    """只 upload + save、没点发布的草稿版本不能被未鉴权下载端点直接拿到（S01/BF-002）。"""
    import asyncio

    app, _store = release_app
    content = b"draft-payload-" * 512
    service = app.state.client_releases

    class AsyncFile:
        def __init__(self, payload: bytes) -> None:
            import io

            self.stream = io.BytesIO(payload)

        async def read(self, size: int) -> bytes:
            return self.stream.read(size)

    asset = asyncio.run(
        service.upload("2.0.0", "win32-x64", "Beatrice.zip", AsyncFile(content))
    )
    service.save({"version": "2.0.0", "date": "2026-09-24", "assets": {"win32-x64": asset}})
    client = TestClient(app)

    response = _download(client, "win32-x64/2.0.0/Beatrice.zip")
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"
