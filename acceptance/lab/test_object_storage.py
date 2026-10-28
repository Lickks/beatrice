"""对象存储：B-01、B-02、B-04。

附件和客户端安装包的内容存在对象存储里，这里只经控制面对外接口验证「传进去、取出来」逐字节一致：
大文件要跨过分段上传的边界，文件名含中文要还原，Range 和 ETag 协商要对。
"""

from __future__ import annotations

import hashlib
import io
import json
import random
import secrets
import time
import urllib.parse
import uuid
import zipfile

import pytest

from lab import ADMIN_TOKEN, CP_URL, USER, Cp, Node, http
from test_admin import NOTICE, _beijing_today, _header, _raw, _upload_release_asset
from test_team_spaces import new_space

MIB = 1024 * 1024


@pytest.mark.case("B-01")
def test_large_attachment_roundtrip_and_removed_with_space(me: Node) -> None:
    content = secrets.token_bytes(20 * MIB)
    filename = "acc 验收 附件.bin"
    with new_space(me) as space:
        sid = space["id"]
        uploaded = http(
            "POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=content, token=me.token, timeout=300,
            headers={"X-Filename": urllib.parse.quote(filename), "Content-Type": "application/octet-stream"},
        )
        assert uploaded.ok, f"{uploaded.status} {uploaded.body!r:.300}"
        blob = uploaded.result
        assert blob["size_bytes"] == len(content) and blob["sha256"] == hashlib.sha256(content).hexdigest()

        got = http("GET", f"{CP_URL}/team/v1/blobs/{blob['id']}", token=me.token, timeout=300)
        assert got.status == 200 and got.body == content
        assert _header(got, "Content-Length") == str(len(content))
        disposition = _header(got, "Content-Disposition")
        assert urllib.parse.unquote(disposition.split("filename*=utf-8''", 1)[1]) == filename, disposition
        blob_id = blob["id"]
    gone = http("GET", f"{CP_URL}/team/v1/blobs/{blob_id}", token=me.token)
    assert gone.status == 404, f"删除团队空间后附件应打不开: {gone.status} {gone.body!r:.200}"


@pytest.mark.case("B-02")
def test_client_installer_download_range_and_etag(cp: Cp) -> None:
    version = f"999.0.0-acc.{uuid.uuid4().hex[:8]}"
    platform = "win32-x64"
    content = secrets.token_bytes(3 * MIB)
    published = False
    try:
        asset = _upload_release_asset(version, platform, content)
        assert asset.ok, asset.body
        info = asset.result
        assert info["sha256"] == hashlib.sha256(content).hexdigest() and info["size"] == len(content)
        cp.must("admin_client_release_save", {
            "version": version, "contentByLocale": NOTICE,
            "assets": {platform: {"file": info["file"], "sha256": info["sha256"], "size": info["size"]}},
        })
        cp.must("admin_client_release_publish", {"version": version})
        published = True

        manifest = http("GET", f"{CP_URL}/client-updates/manifest-{platform}.json")
        assert manifest.status == 200 and manifest.body["app"]["version"] == version
        url = f"{CP_URL}/client-updates/{manifest.body['app']['installer']['file']}"
        etag = f'"{info["sha256"]}"'

        full = http("GET", url, timeout=300)
        assert full.status == 200 and full.body == content
        assert _header(full, "ETag") == etag and _header(full, "Accept-Ranges") == "bytes"

        part = http("GET", url, headers={"Range": "bytes=1000-1999"})
        assert part.status == 206 and part.body == content[1000:2000]
        assert _header(part, "Content-Range") == f"bytes 1000-1999/{len(content)}"

        tail = http("GET", url, headers={"Range": "bytes=-100"})
        assert tail.status == 206 and tail.body == content[-100:]

        assert http("GET", url, headers={"If-None-Match": etag}).status == 304
    finally:
        if published:
            cp.must("admin_client_release_withdraw", {"version": version})


@pytest.mark.case("B-04")
def test_client_log_upload_is_listed_downloaded_and_exported(cp: Cp, me: Node) -> None:
    alphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ"
    code = "-".join("".join(random.choices(alphabet, k=4)) for _ in range(2))
    marker = f"acc-b04-{uuid.uuid4().hex[:8]}"

    def batch(*messages: str) -> dict:
        return {
            "meta": {"uploadCode": code, "appVersion": marker, "platform": "win32", "reason": "manual"},
            "logs": [{"ts": "2026-10-28T10:00:00+08:00", "level": "info", "src": "main", "scope": "acc", "msg": m} for m in messages],
        }

    first = me.rpc("client_log_upload", batch(f"{marker}-one", f"{marker}-two"))
    assert first.ok, first.body
    assert first.result["uploadCode"] == code and first.result["records"] == 2
    assert me.rpc("client_log_upload", batch(f"{marker}-three")).ok

    bad = me.rpc("client_log_upload", {"meta": {"uploadCode": "../evil"}, "logs": batch("x")["logs"]})
    assert not bad.ok and bad.code == "client_log_invalid", bad.body

    rows = cp.must("admin_client_log_list", {"code": code.replace("-", "").lower()})["uploads"]
    assert [r["uploadCode"] for r in rows] == [code] and rows[0]["appVersion"] == marker

    today = _beijing_today()
    scope = f"operator:{USER}"
    files = cp.must("admin_log_day_list", {"date": today, "scope": scope})["files"]
    row = next((f for f in files if f["kind"] == "client" and f"client-{code}" in f["name"]), None)
    assert row, f"账号 {USER} 当天的清单里没有上报 {code}：{[f['name'] for f in files]}"
    assert row["name"] == f"{USER}-client-{code}-{today}.jsonl"

    query = f"date={today}&rel={row['rel']}&node_id={row['node_id']}&scope={urllib.parse.quote(scope)}"
    body = _raw(http("GET", f"{CP_URL}/admin/logs/file?{query}", token=ADMIN_TOKEN, timeout=120)).decode()
    assert [json.loads(line)["msg"] for line in body.strip().split("\n")] == [f"{marker}-one", f"{marker}-two", f"{marker}-three"]

    other = cp.must("admin_log_day_list", {"date": today, "scope": "service"})["files"]
    assert not [f for f in other if f["kind"] == "client"], "只看服务日志时不该带出客户端上报"

    export = http("GET", f"{CP_URL}/admin/logs/export?date={today}&scope={urllib.parse.quote(scope)}", token=ADMIN_TOKEN, timeout=300)
    archive = zipfile.ZipFile(io.BytesIO(_raw(export)))
    entry = next((n for n in archive.namelist() if n.endswith(row["name"])), None)
    assert entry and f"{marker}-three".encode() in archive.read(entry)
