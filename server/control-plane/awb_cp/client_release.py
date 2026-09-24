"""Beatrice desktop release storage and public update feed helpers."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import mimetypes
import os
import re
import threading
from datetime import date as calendar_date
from pathlib import Path, PurePosixPath
from typing import Any, Iterator

SETTINGS_KEY = "client.releases"
SUPPORTED_PLATFORMS = frozenset(
    {"win32-x64", "win32-arm64", "darwin-x64", "darwin-arm64"}
)
SEMVER_RE = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)"
    r"(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
CHUNK_SIZE = 1024 * 1024
REQUIRED_NOTICE_LOCALES = ("zh-CN", "en")


class ClientReleaseError(Exception):
    def __init__(self, message: str, code: str = "client_release_error", status: int = 400):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status


TOPIC_CATEGORIES = ("feature", "improvement", "fix")


def _valid_topic(topic: Any) -> bool:
    """Title is the only required field.

    New notices also carry a `category`; `text` / `emoji` are tolerated here
    purely so already-published legacy notices stay re-publishable. A
    present-but-unknown category is rejected.
    """
    if not isinstance(topic, dict):
        return False
    if not isinstance(topic.get("title"), str) or not topic["title"].strip():
        return False
    if "text" in topic and topic["text"] is not None and not isinstance(topic["text"], str):
        return False
    category = topic.get("category")
    return category is None or category in TOPIC_CATEGORIES


def _validate_publish_notice(localized: Any) -> None:
    if not isinstance(localized, dict):
        raise ClientReleaseError("contentByLocale must be an object", "invalid_notice")
    for locale in REQUIRED_NOTICE_LOCALES:
        content = localized.get(locale)
        topics = content.get("topics") if isinstance(content, dict) else None
        if not isinstance(topics, list) or not topics or not all(
            _valid_topic(topic) for topic in topics
        ):
            raise ClientReleaseError(
                f"contentByLocale.{locale} must contain valid topics", "invalid_notice"
            )


def semver_key(value: Any) -> tuple[int, int, int, tuple[tuple[int, Any], ...]]:
    match = SEMVER_RE.fullmatch(str(value or "").strip())
    if not match:
        raise ClientReleaseError("version must be strict SemVer", "invalid_version")
    if match.group(4) is None:
        prerelease: list[tuple[int, Any]] = [(1, "")]
    else:
        prerelease = [(0, "")]
        for part in match.group(4).split("."):
            prerelease.append((0, int(part)) if part.isdigit() else (1, part))
    return int(match.group(1)), int(match.group(2)), int(match.group(3)), tuple(prerelease)


def compare_semver(left: str, right: str) -> int:
    left_key, right_key = semver_key(left), semver_key(right)
    if left_key[:3] != right_key[:3]:
        return 1 if left_key[:3] > right_key[:3] else -1
    left_pre, right_pre = left_key[3], right_key[3]
    if left_pre[0][0] != right_pre[0][0]:
        return 1 if left_pre[0][0] > right_pre[0][0] else -1
    for left_part, right_part in zip(left_pre[1:], right_pre[1:]):
        if left_part == right_part:
            continue
        if left_part[0] != right_part[0]:
            return -1 if left_part[0] == 0 else 1
        return 1 if left_part[1] > right_part[1] else -1
    return (len(left_pre) > len(right_pre)) - (len(left_pre) < len(right_pre))


def validate_platform(value: Any) -> str:
    platform = str(value or "").strip()
    if platform not in SUPPORTED_PLATFORMS:
        raise ClientReleaseError("unsupported platform", "invalid_platform")
    return platform


def file_etag(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(CHUNK_SIZE):
            digest.update(chunk)
    return f'"{digest.hexdigest()}"'


class ClientReleaseService:
    def __init__(self, store: Any, data_dir: Path, max_upload_bytes: int):
        self.store = store
        self.root = Path(data_dir).resolve() / "client-releases"
        self.max_upload_bytes = int(max_upload_bytes)
        self._lock = threading.RLock()
        self.root.mkdir(parents=True, exist_ok=True)

    def _load(self) -> dict[str, Any]:
        raw = self.store.get_platform_setting(SETTINGS_KEY)
        if isinstance(raw, dict) and isinstance(raw.get("value"), dict):
            raw = raw["value"]
        if not isinstance(raw, dict):
            return {"releases": [], "current": None}
        return {
            "releases": copy.deepcopy(raw.get("releases"))
            if isinstance(raw.get("releases"), list)
            else [],
            "current": str(raw.get("current") or "").strip() or None,
        }

    def _persist(self, state: dict[str, Any]) -> None:
        self.store.set_platform_setting(SETTINGS_KEY, state, updated_by="admin")

    @staticmethod
    def _find(state: dict[str, Any], version: str) -> dict[str, Any] | None:
        return next((item for item in state["releases"] if item.get("version") == version), None)

    def list(self) -> dict[str, Any]:
        with self._lock:
            state = self._load()
        return {
            "items": sorted(state["releases"], key=lambda item: semver_key(item["version"]), reverse=True),
            "current_version": state["current"],
        }

    def get(self, version: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        with self._lock:
            release = self._find(self._load(), version)
        if release is None:
            raise ClientReleaseError("release not found", "not_found", 404)
        return copy.deepcopy(release)

    def save(self, payload: dict[str, Any]) -> dict[str, Any]:
        version = str(payload.get("version") or "").strip()
        semver_key(version)
        release_date = str(payload.get("date") or calendar_date.today().isoformat()).strip()
        try:
            calendar_date.fromisoformat(release_date)
        except ValueError as exc:
            raise ClientReleaseError("date must be YYYY-MM-DD", "invalid_date") from exc
        localized = payload.get("contentByLocale", {})
        if not isinstance(localized, dict):
            raise ClientReleaseError("contentByLocale must be an object", "invalid_notice")
        with self._lock:
            state = self._load()
            release = self._find(state, version)
            if release is not None and release.get("status") == "published":
                raise ClientReleaseError("published release cannot be edited", "release_published", 409)
            if release is None:
                release = {"version": version, "status": "draft", "assets": {}}
                state["releases"].append(release)
            release.update(
                date=release_date,
                contentByLocale=copy.deepcopy(localized),
                status="draft",
            )
            if "topics" in payload:
                if not isinstance(payload["topics"], list):
                    raise ClientReleaseError("topics must be an array", "invalid_notice")
                release["topics"] = copy.deepcopy(payload["topics"])
            if "assets" in payload:
                if not isinstance(payload["assets"], dict):
                    raise ClientReleaseError("assets must be an object", "invalid_asset")
                release["assets"] = {
                    validate_platform(platform): self._validate_asset(asset, version, platform)
                    for platform, asset in payload["assets"].items()
                }
            self._persist(state)
            return copy.deepcopy(release)

    def _validate_asset(self, raw: Any, version: str, platform: Any) -> dict[str, Any]:
        platform = validate_platform(platform)
        if not isinstance(raw, dict):
            raise ClientReleaseError("asset must be an object", "invalid_asset")
        relative = str(raw.get("file") or "").replace("\\", "/").lstrip("/")
        if not relative.startswith(f"files/{platform}/{version}/") or ".." in PurePosixPath(relative).parts:
            raise ClientReleaseError("asset path does not match release", "invalid_asset")
        target = self.resolve_file(relative.removeprefix("files/"))
        sha256 = str(raw.get("sha256") or "").lower()
        size = target.stat().st_size
        if (
            not re.fullmatch(r"[0-9a-f]{64}", sha256)
            or int(raw.get("size") or -1) != size
            or file_etag(target) != f'"{sha256}"'
        ):
            raise ClientReleaseError("asset digest or size mismatch", "invalid_asset")
        return {"file": relative, "sha256": sha256, "size": size}

    def publish(self, version: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        with self._lock:
            state = self._load()
            release = self._find(state, version)
            if release is None:
                raise ClientReleaseError("release not found", "not_found", 404)
            assets = release.get("assets")
            if not isinstance(assets, dict) or not assets:
                raise ClientReleaseError("at least one asset is required", "asset_required")
            localized = release.get("contentByLocale")
            _validate_publish_notice(localized)
            for platform, asset in assets.items():
                self._validate_asset(asset, version, platform)
            current = state["current"]
            if current and current != version and compare_semver(version, current) <= 0:
                raise ClientReleaseError(
                    f"publish would downgrade stable from {current}", "release_downgrade", 409
                )
            release["status"] = "published"
            state["current"] = version
            self._persist(state)
            return copy.deepcopy(release)

    def withdraw(self, version: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        with self._lock:
            state = self._load()
            release = self._find(state, version)
            if release is None:
                raise ClientReleaseError("release not found", "not_found", 404)
            release["status"] = "withdrawn"
            if state["current"] == version:
                candidates = [
                    item["version"]
                    for item in state["releases"]
                    if item.get("status") == "published" and item.get("version") != version
                ]
                state["current"] = max(candidates, key=semver_key) if candidates else None
            self._persist(state)
            return copy.deepcopy(release)

    async def upload(self, version: Any, platform: Any, filename: Any, stream: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        platform = validate_platform(platform)
        filename = Path(str(filename or "")).name
        if not filename.lower().endswith(".zip") or not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9._-]{0,199}", filename
        ):
            raise ClientReleaseError("release asset must be a ZIP", "invalid_file")
        directory = self.root / "files" / platform / version
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / filename
        temporary = directory / f".{filename}.{os.getpid()}.{threading.get_ident()}.tmp"
        upload_loop = asyncio.get_running_loop()
        try:
            asset = await asyncio.to_thread(
                self._write_upload_stream, temporary, stream, upload_loop
            )
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
        return {
            "platform": platform,
            "file": f"files/{platform}/{version}/{filename}",
            "sha256": asset["sha256"],
            "size": asset["size"],
        }

    def _write_upload_stream(
        self, temporary: Path, stream: Any, upload_loop: asyncio.AbstractEventLoop
    ) -> dict[str, Any]:
        """把上传流顺序落盘到 ``temporary``，在有界 worker 线程里跑（B1b-CP）。

        写盘与 fsync 是同步阻塞操作，搬进 ``asyncio.to_thread`` 的默认线程池
        （CP 场景并发上传只有管理员手动触发，天然有界）之后，慢盘不再卡事件
        循环。``stream.read`` 必须在事件循环里 await（multipart backpressure
        不能丢），所以 worker 每读完一块就通过 ``_read_stream_chunk`` 的
        future 向事件循环要下一块——节奏与旧实现 ``await stream.read(CHUNK_SIZE)``
        一致，只是 write/fsync 不再占着事件循环。size 上限、sha256、失败清理
        语义与旧实现一致。
        """
        digest, size = hashlib.sha256(), 0
        with temporary.open("xb") as output:
            while True:
                chunk = self._read_stream_chunk(stream, upload_loop)
                if not chunk:
                    break
                size += len(chunk)
                if size > self.max_upload_bytes:
                    raise ClientReleaseError("file exceeds upload size limit", "file_too_large", 413)
                digest.update(chunk)
                output.write(chunk)
            output.flush()
            os.fsync(output.fileno())
        if not size:
            raise ClientReleaseError("empty asset", "invalid_file")
        return {"sha256": digest.hexdigest(), "size": size}

    @staticmethod
    def _read_stream_chunk(
        stream: Any, upload_loop: asyncio.AbstractEventLoop
    ) -> bytes:
        """跨线程要下一块：事件循环 await ``stream.read``，worker 同步等结果。

        ``stream.read`` 是 async 的，只能在事件循环里跑；事件循环在此期间是
        空闲的（ticker 能持续推进），backpressure 语义保持：worker 写完一块
        才会要下一块。
        """
        read_future = asyncio.run_coroutine_threadsafe(
            stream.read(CHUNK_SIZE), upload_loop
        )
        return read_future.result()

    def manifest(self, platform: Any) -> dict[str, Any]:
        platform = validate_platform(platform)
        with self._lock:
            state = self._load()
            release = self._find(state, state["current"]) if state["current"] else None
        asset = (release or {}).get("assets", {}).get(platform)
        if not release or release.get("status") != "published" or not asset:
            raise ClientReleaseError("release manifest not found", "not_found", 404)
        return {
            "app": {
                "version": release["version"],
                "hotfix": copy.deepcopy(asset),
                "installer": copy.deepcopy(asset),
                "releaseNotes": f"notice/{platform}/{release['version']}.json",
            }
        }

    def notice(self, platform: Any, version: Any) -> dict[str, Any]:
        platform = validate_platform(platform)
        release = self.get(version)
        if release.get("status") != "published" or platform not in release.get("assets", {}):
            raise ClientReleaseError("release notice not found", "not_found", 404)
        result = {
            "version": release["version"],
            "date": release["date"],
            "contentByLocale": copy.deepcopy(release.get("contentByLocale", {})),
        }
        if "topics" in release:
            result["topics"] = copy.deepcopy(release["topics"])
        return result

    def notice_index(self, platform: Any) -> list[str]:
        platform = validate_platform(platform)
        with self._lock:
            releases = self._load()["releases"]
        return sorted(
            {
                item["version"]
                for item in releases
                if item.get("status") == "published" and platform in item.get("assets", {})
            },
            key=semver_key,
        )

    def resolve_file(self, relative: str) -> Path:
        parts = PurePosixPath(str(relative or "").replace("\\", "/")).parts
        if not parts or any(part in {"", ".", ".."} for part in parts):
            raise ClientReleaseError("file not found", "not_found", 404)
        files_root = (self.root / "files").resolve()
        target = (files_root / Path(*parts)).resolve()
        try:
            target.relative_to(files_root)
        except ValueError as exc:
            raise ClientReleaseError("file not found", "not_found", 404) from exc
        if not target.is_file():
            raise ClientReleaseError("file not found", "not_found", 404)
        return target

    def asset_for_download(self, relative: str) -> tuple[dict[str, Any], Path]:
        """下载端点专用：返回「注册资产元数据 + 本地路径」（C2）。

        发布元数据是唯一 ETag 权威：sha256 与 size 在上传/登记时已算好入库，
        下载路径零读盘算哈希。未登记（路径不对应任何 release 资产）、未发布
        或已撤回的资源一律 404；文件缺失或大小与元数据不符同样 404 拒绝发送，
        绝不现场 hash 兜底。
        """
        parts = PurePosixPath(str(relative or "").replace("\\", "/")).parts
        if len(parts) != 3:
            raise ClientReleaseError("file not found", "not_found", 404)
        platform, version, filename = parts
        expected_file = f"files/{platform}/{version}/{filename}"
        with self._lock:
            state = self._load()
            release = self._find(state, version)
        if release is None or release.get("status") != "published":
            raise ClientReleaseError("file not found", "not_found", 404)
        asset = (release.get("assets") or {}).get(platform)
        if not isinstance(asset, dict) or asset.get("file") != expected_file:
            raise ClientReleaseError("file not found", "not_found", 404)
        # resolve_file 的入参是去掉 ``files/`` 前缀的相对路径。
        target = self.resolve_file(str(asset.get("file") or "").removeprefix("files/"))
        if target.stat().st_size != int(asset.get("size") or -1):
            raise ClientReleaseError("file not found", "not_found", 404)
        return asset, target


def parse_single_range(value: str, size: int) -> tuple[int, int]:
    if not value.startswith("bytes=") or "," in value or "-" not in value[6:]:
        raise ClientReleaseError("range not satisfiable", "range_not_satisfiable", 416)
    start_text, end_text = value[6:].strip().split("-", 1)
    try:
        if not start_text:
            suffix = int(end_text)
            if suffix <= 0:
                raise ValueError
            start, end = max(0, size - suffix), size - 1
        else:
            start = int(start_text)
            end = int(end_text) if end_text else size - 1
            if start < 0 or start >= size or end < start:
                raise ValueError
            end = min(end, size - 1)
    except ValueError as exc:
        raise ClientReleaseError("range not satisfiable", "range_not_satisfiable", 416) from exc
    return start, end


def iter_file(path: Path, start: int = 0, end: int | None = None) -> Iterator[bytes]:
    with path.open("rb") as stream:
        stream.seek(start)
        remaining = None if end is None else end - start + 1
        while remaining is None or remaining > 0:
            chunk = stream.read(CHUNK_SIZE if remaining is None else min(CHUNK_SIZE, remaining))
            if not chunk:
                break
            yield chunk
            if remaining is not None:
                remaining -= len(chunk)


def content_type(path: Path) -> str:
    return mimetypes.guess_type(path.name)[0] or "application/octet-stream"


def json_etag(payload: Any) -> str:
    data = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return f'"{hashlib.sha256(data).hexdigest()}"'
