"""Node 镜像升级：管理端上传签名镜像、排升级任务，执行器（node-upgrader）领任务跑 Ansible。

CP 不持有任何能登录 Node 宿主的凭据，只存镜像和任务；SSH 私钥只在执行器容器里。
镜像必须带发版私钥的签名，CP 收包时验一次（早报错），执行器执行前再独立验一次（真正的闸）。
"""

from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import os
import re
import secrets
import threading
from pathlib import Path
from typing import Any, AsyncIterator

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_pem_public_key

from awb_cp.client_release import semver_key
from awb_cp.control_store import iso_utc

SETTINGS_KEY = "node.upgrade"
IMAGE_REPO = "beatrice-execution-node"
DEFAULT_PUBLIC_KEY = "/opt/awb/release-signing.pub"
MAX_IMAGE_BYTES = 8 * 1024 * 1024 * 1024
KEEP_JOBS = 20
ACTIVE = ("queued", "running")
_NODE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
_WRITE_BATCH = 4 * 1024 * 1024


class NodeUpgradeError(Exception):
    def __init__(self, message: str, code: str = "node_upgrade_error", status: int = 400):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status


def signed_message(version: str, sha256: str) -> bytes:
    """签名覆盖的内容：镜像名 + 版本 + 整个 tar 的 sha256。打包脚本按同一格式签。"""
    return f"{IMAGE_REPO}:{version}\n{sha256}\n".encode()


def load_public_key(path: str | Path | None = None) -> Ed25519PublicKey:
    path = Path(path or os.environ.get("AWB_RELEASE_SIGNING_PUBLIC_KEY") or DEFAULT_PUBLIC_KEY)
    key = load_pem_public_key(path.read_bytes())
    if not isinstance(key, Ed25519PublicKey):
        raise NodeUpgradeError("release signing key is not Ed25519", "signing_key_invalid", 500)
    return key


def verify_signature(key: Ed25519PublicKey, version: str, sha256: str, signature_b64: str) -> None:
    try:
        key.verify(base64.b64decode(signature_b64.strip(), validate=True), signed_message(version, sha256))
    except (InvalidSignature, ValueError) as exc:
        raise NodeUpgradeError("镜像签名校验失败：不是本平台发版私钥签出的包", "signature_invalid") from exc


def _version(value: Any) -> str:
    version = str(value or "").strip()
    try:
        semver_key(version)
    except Exception as exc:  # noqa: BLE001 — ClientReleaseError，这里统一成本模块的错误
        raise NodeUpgradeError("version must be strict SemVer", "invalid_version") from exc
    if "+" in version:  # docker tag 不允许 +
        raise NodeUpgradeError("version must not contain build metadata", "invalid_version")
    return version


class NodeUpgradeService:
    def __init__(self, store: Any, data_dir: Path, public_key_path: str | Path | None = None):
        self.store = store
        self.root = Path(data_dir).resolve() / "node-images"
        self.logs = self.root / "jobs"
        self.public_key_path = public_key_path
        self._lock = threading.RLock()
        self.upgrader_seen_at: str | None = None
        self.logs.mkdir(parents=True, exist_ok=True)

    # ---- 状态 ----------------------------------------------------------------

    def _load(self) -> dict[str, Any]:
        raw = self.store.get_platform_setting(SETTINGS_KEY)
        if isinstance(raw, dict) and isinstance(raw.get("value"), dict):
            raw = raw["value"]
        raw = raw if isinstance(raw, dict) else {}
        return {
            "images": copy.deepcopy(raw.get("images") or []),
            "jobs": copy.deepcopy(raw.get("jobs") or []),
        }

    def _persist(self, state: dict[str, Any]) -> None:
        self.store.set_platform_setting(SETTINGS_KEY, state, updated_by="admin")

    def image_path(self, version: str) -> Path:
        return self.root / f"{IMAGE_REPO}-{_version(version)}.tar"

    def _log_path(self, job_id: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{16}", job_id):
            raise NodeUpgradeError("job not found", "not_found", 404)
        return self.logs / f"{job_id}.log"

    @staticmethod
    def _job(state: dict[str, Any], job_id: str) -> dict[str, Any]:
        job = next((item for item in state["jobs"] if item.get("id") == job_id), None)
        if job is None:
            raise NodeUpgradeError("job not found", "not_found", 404)
        return job

    def overview(self) -> dict[str, Any]:
        with self._lock:
            state = self._load()
        return {
            "images": sorted(state["images"], key=lambda item: semver_key(item["version"]), reverse=True),
            "jobs": list(reversed(state["jobs"])),
            "upgrader": {
                "configured": bool(os.environ.get("AWB_UPGRADER_TOKEN")),
                "last_seen_at": self.upgrader_seen_at,
            },
        }

    # ---- 镜像 ----------------------------------------------------------------

    async def upload(self, version: Any, signature: str, chunks: AsyncIterator[bytes]) -> dict[str, Any]:
        version = _version(version)
        key = load_public_key(self.public_key_path)
        target = self.image_path(version)
        with self._lock:
            if any(item["version"] == version for item in self._load()["images"]):
                raise NodeUpgradeError("该版本已上传；要重传请先删除", "image_exists", 409)
        temporary = target.with_name(f".{target.name}.{secrets.token_hex(4)}.tmp")
        digest, size, buffer = hashlib.sha256(), 0, bytearray()
        try:
            with temporary.open("xb") as output:
                async for chunk in chunks:
                    size += len(chunk)
                    if size > MAX_IMAGE_BYTES:
                        raise NodeUpgradeError("file exceeds upload size limit", "file_too_large", 413)
                    digest.update(chunk)
                    buffer += chunk
                    if len(buffer) >= _WRITE_BATCH:
                        await asyncio.to_thread(output.write, bytes(buffer))
                        buffer.clear()
                await asyncio.to_thread(output.write, bytes(buffer))
                await asyncio.to_thread(os.fsync, output.fileno())
            if not size:
                raise NodeUpgradeError("empty image", "invalid_file")
            sha256 = digest.hexdigest()
            verify_signature(key, version, sha256, signature)
            image = {
                "version": version,
                "sha256": sha256,
                "size": size,
                "signature": signature.strip(),
                "uploaded_at": iso_utc(),
            }
            with self._lock:
                state = self._load()
                if any(item["version"] == version for item in state["images"]):
                    raise NodeUpgradeError("该版本已上传；要重传请先删除", "image_exists", 409)
                os.replace(temporary, target)
                state["images"].append(image)
                self._persist(state)
            return image
        finally:
            temporary.unlink(missing_ok=True)

    def delete_image(self, version: Any) -> dict[str, Any]:
        version = _version(version)
        with self._lock:
            state = self._load()
            if any(job["version"] == version and job["status"] in ACTIVE for job in state["jobs"]):
                raise NodeUpgradeError("有升级任务正在使用这个版本", "image_in_use", 409)
            state["images"] = [item for item in state["images"] if item["version"] != version]
            self._persist(state)
            self.image_path(version).unlink(missing_ok=True)
        return self.overview()

    # ---- 任务 ----------------------------------------------------------------

    def start(self, version: Any, node_ids: Any) -> dict[str, Any]:
        version = _version(version)
        if not isinstance(node_ids, list) or not node_ids:
            raise NodeUpgradeError("至少选一个节点", "node_ids_required")
        ids = sorted({str(item) for item in node_ids})
        if not all(_NODE_ID_RE.fullmatch(item) for item in ids):
            raise NodeUpgradeError("invalid node id", "invalid_node_id")
        with self._lock:
            state = self._load()
            if not any(item["version"] == version for item in state["images"]):
                raise NodeUpgradeError("这个版本还没上传", "image_not_found", 404)
            if any(job["status"] in ACTIVE for job in state["jobs"]):
                raise NodeUpgradeError("已有升级任务在排队或执行，等它结束再发起", "job_active", 409)
            job = {
                "id": secrets.token_hex(8),
                "version": version,
                "node_ids": ids,
                "status": "queued",
                "created_at": iso_utc(),
                "started_at": None,
                "finished_at": None,
                "error": None,
                "results": {},
            }
            state["jobs"].append(job)
            for old in state["jobs"][:-KEEP_JOBS]:
                self._log_path(old["id"]).unlink(missing_ok=True)
            state["jobs"] = state["jobs"][-KEEP_JOBS:]
            self._persist(state)
            self._log_path(job["id"]).touch()
        return job

    def log(self, job_id: Any, offset: Any = 0) -> dict[str, Any]:
        job_id = str(job_id or "")
        with self._lock:
            job = self._job(self._load(), job_id)
        path = self._log_path(job_id)
        start = max(0, int(offset or 0))
        with path.open("rb") as stream:
            stream.seek(start)
            data = stream.read(512 * 1024)
        return {"job": job, "text": data.decode("utf-8", "replace"), "offset": start + len(data)}

    # ---- 执行器侧 ------------------------------------------------------------

    def claim(self) -> dict[str, Any] | None:
        """执行器一次只跑一个任务：它来领，说明手上没有任务，残留的 running 是它上次崩掉留下的。"""
        self.upgrader_seen_at = iso_utc()
        with self._lock:
            state = self._load()
            changed = False
            for job in state["jobs"]:
                if job["status"] == "running":
                    job.update(status="failed", finished_at=iso_utc(), error="执行器中途重启，任务没有跑完，请到节点上核对状态")
                    changed = True
            job = next((item for item in state["jobs"] if item["status"] == "queued"), None)
            if job is not None:
                job.update(status="running", started_at=iso_utc())
                changed = True
            if changed:
                self._persist(state)
            if job is None:
                return None
            image = next(item for item in state["images"] if item["version"] == job["version"])
            return {**job, "sha256": image["sha256"], "size": image["size"], "signature": image["signature"]}

    def append_log(self, job_id: str, text: str) -> None:
        with self._lock:
            if self._job(self._load(), job_id)["status"] != "running":
                raise NodeUpgradeError("job is not running", "job_not_running", 409)
            with self._log_path(job_id).open("a", encoding="utf-8") as stream:
                stream.write(text)

    def finish(self, job_id: str, status: Any, results: Any, error: Any) -> dict[str, Any]:
        if status not in ("succeeded", "failed"):
            raise NodeUpgradeError("invalid status", "invalid_status")
        with self._lock:
            state = self._load()
            job = self._job(state, job_id)
            if job["status"] != "running":
                raise NodeUpgradeError("job is not running", "job_not_running", 409)
            job.update(
                status=status,
                finished_at=iso_utc(),
                error=str(error)[:2000] if error else None,
                results={str(k): str(v) for k, v in (results or {}).items()} if isinstance(results, dict) else {},
            )
            self._persist(state)
            return job
