"""B1：CP 迁移归档上传必须流式发送，峰值缓冲与文件大小无关。

审计问题 B1（perf-20260920）：``awb_cp.app`` 的 ``_HttpMigrationTransport
.upload_archive`` 旧实现用 ``local_path.read_bytes()`` 把 GB 级归档整读进内存再
当 urllib body，2GB 归档 = CP 峰值 2GB+ RSS。目标行为：文件流式发送 + 显式
Content-Length，发送多 chunk、峰值单块缓冲与文件大小无关。

机械判据落在**发送侧**：``http.client.HTTPConnection.send`` 的每次调用长度就是
实现的真实发送缓冲。旧实现 body 是完整 bytes（走 buffer API 路径）→ 整个文件
一次 send；流式实现 → 多次 ≤1MB 的 send。服务端只负责验 body 完整性与
Content-Length（服务端 recv 块长受 TCP 分段影响，不作为判据）。
"""

from __future__ import annotations

import http.client
import io
import json
import socket
import threading
from pathlib import Path
from unittest.mock import patch

import pytest


CHUNK_LIMIT = 1024 * 1024


class _RecordingServer:
    """最小假节点：收完整个定长 body，验 Content-Length 与完整字节数。"""

    def __init__(self) -> None:
        self.header_block = b""
        self.body = bytearray()
        self.content_length: int | None = None
        self.authorization = b""
        self.content_type = b""
        self.request_line = b""
        self._sock = socket.socket()
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(1)
        self.port = self._sock.getsockname()[1]
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        conn, _ = self._sock.accept()
        try:
            buf = b""
            while b"\r\n\r\n" not in buf:
                part = conn.recv(65536)
                if not part:
                    return
                buf += part
            head, _, rest = buf.partition(b"\r\n\r\n")
            self.header_block = head
            self.request_line = head.split(b"\r\n", 1)[0]
            for line in head.split(b"\r\n"):
                lowered = line.lower()
                if lowered.startswith(b"content-length:"):
                    self.content_length = int(line.split(b":", 1)[1])
                elif lowered.startswith(b"authorization:"):
                    self.authorization = line.split(b":", 1)[1].strip()
                elif lowered.startswith(b"content-type:"):
                    self.content_type = line.split(b":", 1)[1].strip()
            cl = self.content_length or 0
            body = bytearray(rest)
            while len(body) < cl:
                chunk = conn.recv(1 << 16)
                if not chunk:
                    break
                body.extend(chunk)
            self.body = bytes(body)
            payload = json.dumps({"result": {"ok": True, "rows": {"workspaces": 0}}}).encode()
            conn.sendall(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                b"Connection: close\r\nContent-Length: "
                + str(len(payload)).encode()
                + b"\r\n\r\n"
                + payload
            )
        finally:
            conn.close()
            self._sock.close()

    def join(self) -> None:
        self._thread.join(timeout=30)


class _SendRecorder:
    """记录 ``HTTPConnection.send`` 的每次调用长度（发送侧真实缓冲）。"""

    def __init__(self) -> None:
        self.sizes: list[int] = []
        self._orig = http.client.HTTPConnection.send

    def __enter__(self) -> "_SendRecorder":
        def _spy(conn_self, data):
            self.sizes.append(len(data))
            return self._orig(conn_self, data)

        http.client.HTTPConnection.send = _spy
        return self

    def __exit__(self, *_exc) -> None:
        http.client.HTTPConnection.send = self._orig

    @property
    def body_sizes(self) -> list[int]:
        """第一次 send 是请求头块，其后是 body 块。"""
        return self.sizes[1:]


def _sqlite_control_store():
    from sqlalchemy import create_engine
    from sqlalchemy.pool import StaticPool

    from awb_cp.control_store import ControlStore

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    return ControlStore(engine=engine)


def _control_plane_app(tmp_path: Path):
    from awb_common.config import Settings
    from awb_cp.app import create_control_plane_app
    from awb_cp.control_store import ControlStore

    settings = Settings(
        role="control-plane",
        data_dir=tmp_path,
        admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
        node_admin_token_ttl_sec=3600,
    )
    store = _sqlite_control_store()
    with patch("awb_cp.control_store.ControlStore", return_value=store):
        app = create_control_plane_app(settings)
    app.state.control_store = store
    return app


def _register_node(app, *, name: str, port: int) -> str:
    store = app.state.control_store
    node, _ = store.create_node(name=name, public_url=f"http://127.0.0.1:{port}")
    store.update_node(node["id"], status="online", config_sync_status="applied")
    return node["id"]


def _make_archive(tmp_path: Path, size: int) -> Path:
    archive = tmp_path / "archive.tar.gz"
    with archive.open("wb") as handle:
        handle.write(bytes(size))
    return archive


def test_upload_archive_streams_in_chunks_with_explicit_content_length(
    tmp_path: Path,
) -> None:
    """归档上传：多 chunk 发送、Content-Length 正确、单块有界、契约字段不变。"""
    payload_size = 10 * 1024 * 1024  # 10MB：旧实现一次 send 整个 10MB
    server = _RecordingServer()
    app = _control_plane_app(tmp_path)
    node_id = _register_node(app, name="node-a", port=server.port)

    transport = app.state.control_plane.migration_transport
    assert transport is not None
    archive = _make_archive(tmp_path, payload_size)

    with _SendRecorder() as recorder:
        result = transport.upload_archive(
            node_id,
            archive,
            user_id="user-1",
            sha256="a" * 64,
            source_root="/data/operators/alice",
        )
    server.join()

    assert result == {"ok": True, "rows": {"workspaces": 0}}
    # 定长发送：显式 Content-Length 等于文件大小，body 完整到达。
    assert server.content_length == payload_size, "Content-Length 必须等于文件大小"
    assert server.body == bytes(payload_size), "服务端收到的 body 必须完整"
    assert server.request_line == (
        b"POST /internal/admin/transfer/import?user_id=user-1"
        b"&sha256=" + b"a" * 64 + b"&source_root=%2Fdata%2Foperators%2Falice HTTP/1.1"
    )
    assert server.authorization.startswith(b"Bearer ")
    assert server.content_type == b"application/gzip"

    # 机械判据（发送侧）：多 chunk，且单块缓冲与文件大小无关（≤1MB）。
    body_sizes = recorder.body_sizes
    assert len(body_sizes) > 1, (
        f"body 必须分多次 send（流式），实际一次 send {body_sizes}——这是整读实现"
    )
    assert sum(body_sizes) == payload_size
    assert max(body_sizes) <= CHUNK_LIMIT, (
        f"单块峰值 {max(body_sizes)} 超过 {CHUNK_LIMIT}，峰值缓冲随文件大小增长了"
    )


def test_upload_archive_does_not_read_whole_file_into_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """mutation 判据：旧实现 ``read_bytes()`` 整读；流式实现不得有等价调用。"""
    server = _RecordingServer()
    app = _control_plane_app(tmp_path)
    node_id = _register_node(app, name="node-a", port=server.port)

    transport = app.state.control_plane.migration_transport

    # 哨兵：Path.read_bytes 一旦被调用就爆炸。真流式实现永远不该整读归档。
    def _boom(self):
        raise AssertionError("upload_archive 不得整读文件（read_bytes）")

    monkeypatch.setattr(Path, "read_bytes", _boom)

    archive = _make_archive(tmp_path, 3 * 1024 * 1024)
    result = transport.upload_archive(
        node_id, archive, user_id="user-2", sha256=None, source_root=None
    )
    server.join()

    assert result == {"ok": True, "rows": {"workspaces": 0}}
    assert server.content_length == 3 * 1024 * 1024
    assert server.body == bytes(3 * 1024 * 1024)


def test_upload_archive_url_error_becomes_control_plane_error(tmp_path: Path) -> None:
    """错误分类保持旧契约：URLError 归为「不可达」，文案与旧实现一致。"""
    from awb_cp.service import ControlPlaneError

    app = _control_plane_app(tmp_path)
    node_id = _register_node(app, name="node-a", port=1)  # 端口 1 无监听，必拒
    transport = app.state.control_plane.migration_transport
    archive = _make_archive(tmp_path, 4096)

    with pytest.raises(ControlPlaneError, match="archive import failed"):
        transport.upload_archive(
            node_id, archive, user_id="user-3", sha256=None, source_root=None
        )


def test_upload_archive_http_error_detail_is_surfaced(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """HTTPError（如 413 transfer_too_large）的 error 文案保持可见。"""
    import urllib.error

    from awb_cp.service import ControlPlaneError

    app = _control_plane_app(tmp_path)
    node_id = _register_node(app, name="node-a", port=1)

    transport = app.state.control_plane.migration_transport
    archive = _make_archive(tmp_path, 4096)

    def _raise_http_error(request, timeout=0):
        raise urllib.error.HTTPError(
            request.full_url,
            413,
            "Payload Too Large",
            {},
            io.BytesIO(json.dumps({"error": "uploaded archive too large"}).encode()),
        )

    monkeypatch.setattr(
        "awb_cp.app._NODE_DIRECT_OPENER.open", _raise_http_error
    )
    with pytest.raises(ControlPlaneError) as exc:
        transport.upload_archive(
            node_id, archive, user_id="user-4", sha256=None, source_root=None
        )
    assert "archive import HTTP 413" in str(exc.value)
    assert "uploaded archive too large" in str(exc.value)


def test_upload_archive_response_read_is_bounded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """响应读取有界（B1 判据「有界响应读取」）：回执是 read(n)，n = 1MB 上限。"""
    import awb_cp.app as cp_app

    app = _control_plane_app(tmp_path)
    node_id = _register_node(app, name="node-a", port=1)
    transport = app.state.control_plane.migration_transport
    archive = _make_archive(tmp_path, 4096)

    read_calls: list[int] = []

    class _FakeResponse:
        def read(self, size=-1):
            read_calls.append(size)
            return b"{}"

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    def _fake_urlopen(request, timeout=0):
        return _FakeResponse()

    monkeypatch.setattr(
        "awb_cp.app._NODE_DIRECT_OPENER.open", _fake_urlopen
    )
    result = transport.upload_archive(
        node_id, archive, user_id="user-5", sha256=None, source_root=None
    )
    assert result == {}
    assert read_calls == [cp_app._TRANSFER_RESPONSE_MAX_BYTES], (
        f"响应读取必须带上限 read({_TRANSFER_RESPONSE_MAX_BYTES})，实际 read({read_calls})"
    )
