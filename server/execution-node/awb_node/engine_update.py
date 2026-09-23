from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from threading import Lock
from typing import Any, Callable

log = logging.getLogger("awb.engine-update")

ENGINE_CLAUDE = "claude"
ENGINE_CODEX = "codex"
_VALID_ENGINES = frozenset({ENGINE_CLAUDE, ENGINE_CODEX})
_VERSION_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$")
_CODEX_REPO = "openai/codex"
_CODEX_ASSET = "codex-x86_64-unknown-linux-musl.tar.gz"


class EngineUpdateError(RuntimeError):
    def __init__(self, message: str, code: str = "engine_update_failed") -> None:
        super().__init__(message)
        self.code = code


def _version(value: Any) -> str:
    result = str(value or "").strip()
    if not _VERSION_RE.fullmatch(result):
        raise EngineUpdateError(f"invalid engine version: {result}", "invalid_version")
    return result


def _hash_file(path: Path, algorithm: str = "sha256") -> str:
    digest = hashlib.new(algorithm)
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sha256(path: Path) -> str:
    return _hash_file(path, "sha256")


def _integrity_hash(integrity: str) -> tuple[str, str]:
    raw = str(integrity or "")
    if "-" not in raw:
        raise EngineUpdateError("npm package has no integrity", "integrity_missing")
    algorithm, encoded = raw.split("-", 1)
    if algorithm not in {"sha256", "sha512"}:
        raise EngineUpdateError(f"unsupported npm integrity algorithm: {algorithm}", "integrity_invalid")
    try:
        return algorithm, base64.b64decode(encoded).hex()
    except Exception as error:  # noqa: BLE001
        raise EngineUpdateError("invalid npm integrity", "integrity_invalid") from error


class EngineRuntimeManager:
    """Install and atomically switch the two managed engine runtimes.

    Explicit AWB_CLAUDE_BIN/AWB_CODEX_BIN overrides remain outside this manager. The
    manager only owns versions under ``data_dir/engine-runtimes`` and never writes
    into the image layer or an operator directory.
    """

    def __init__(
        self,
        data_dir: Path,
        *,
        command_runner: Callable[..., Any] | None = None,
        urlopen: Callable[..., Any] | None = None,
    ) -> None:
        self.root = Path(data_dir) / "engine-runtimes"
        self.root.mkdir(parents=True, exist_ok=True)
        os.chmod(self.root, 0o755)
        self._run = command_runner or subprocess.run
        self._urlopen = urlopen or urllib.request.urlopen
        self._lock = Lock()
        self._update_lock = Lock()
        self._draining: set[str] = set()
        self._state_path = self.root / "state.json"
        self._state = self._load_state()

    def _load_state(self) -> dict[str, Any]:
        try:
            value = json.loads(self._state_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, OSError, ValueError):
            return {"engines": {}}
        return value if isinstance(value, dict) else {"engines": {}}

    def _save_state(self) -> None:
        temp = self._state_path.with_suffix(".tmp")
        temp.write_text(json.dumps(self._state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.chmod(temp, 0o600)
        with temp.open("rb") as handle:
            os.fsync(handle.fileno())
        os.replace(temp, self._state_path)

    def _engine_dir(self, engine: str) -> Path:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        path = self.root / engine / "versions"
        path.mkdir(parents=True, exist_ok=True)
        os.chmod(path.parent, 0o755)
        os.chmod(path, 0o755)
        return path

    def gate(self, engine: str) -> str | None:
        return "engine_updating" if engine in self._draining else None

    def begin_drain(self, engine: str) -> None:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        self._draining.add(engine)

    def end_drain(self, engine: str) -> None:
        self._draining.discard(engine)

    def status(self) -> dict[str, Any]:
        result: dict[str, Any] = {"root": str(self.root), "engines": {}}
        for engine in sorted(_VALID_ENGINES):
            item = dict(self._state.get("engines", {}).get(engine) or {})
            current = self.root / engine / "current"
            item["current_path"] = str(current)
            if current.is_symlink():
                item["current_version"] = current.resolve().name
            result["engines"][engine] = item
        result["draining"] = sorted(self._draining)
        return result

    def binary_path(self, engine: str) -> Path | None:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        current = self.root / engine / "current"
        if not current.is_symlink():
            return None
        if engine == ENGINE_CLAUDE:
            candidate = current / "node_modules" / ".bin" / "claude"
        else:
            candidate = current / "codex"
        return candidate if candidate.exists() else None

    def _download(self, url: str, destination: Path) -> None:
        try:
            with self._urlopen(urllib.request.Request(url, headers={"User-Agent": "beatrice-engine-updater"}), timeout=120) as response:
                with destination.open("wb") as handle:
                    shutil.copyfileobj(response, handle, length=1024 * 1024)
        except (OSError, urllib.error.URLError) as error:
            raise EngineUpdateError(f"download failed: {url}: {error}", "download_failed") from error

    def _npm_metadata(self, version: str) -> dict[str, Any]:
        url = f"https://registry.npmjs.org/@anthropic-ai%2fclaude-code/{version}"
        try:
            with self._urlopen(url, timeout=30) as response:
                value = json.loads(response.read())
        except Exception as error:  # noqa: BLE001
            raise EngineUpdateError(f"Claude package metadata unavailable: {error}", "resolve_failed") from error
        if not isinstance(value, dict) or not isinstance(value.get("dist"), dict):
            raise EngineUpdateError("Claude package metadata is invalid", "resolve_failed")
        return value

    def _install_claude(self, version: str, staging: Path) -> str:
        metadata = self._npm_metadata(version)
        dist = metadata["dist"]
        tarball = str(dist.get("tarball") or "")
        expected_algorithm, expected = _integrity_hash(str(dist.get("integrity") or ""))
        archive = staging / "claude.tgz"
        self._download(tarball, archive)
        actual = _hash_file(archive, expected_algorithm)
        if actual != expected:
            raise EngineUpdateError("Claude package integrity mismatch", "integrity_failed")
        prefix = staging / "release"
        prefix.mkdir(mode=0o755)
        package = staging / "claude-package.tgz"
        shutil.copy2(archive, package)
        completed = self._run(
            ["npm", "install", "--prefix", str(prefix), str(package)],
            check=False,
            capture_output=True,
            text=True,
        )
        if getattr(completed, "returncode", 1) != 0:
            raise EngineUpdateError("Claude package install failed", "install_failed")
        binary = prefix / "node_modules" / ".bin" / "claude"
        if not binary.exists():
            raise EngineUpdateError("Claude binary missing after install", "verify_failed")
        self._verify_binary(binary, version)
        for directory in (prefix, *prefix.rglob("*")):
            if directory.is_dir():
                os.chmod(directory, 0o755)
        return actual

    def _codex_release(self, version: str) -> tuple[str, str]:
        url = f"https://api.github.com/repos/{_CODEX_REPO}/releases/tags/rust-v{version}"
        try:
            request = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "beatrice-engine-updater"})
            with self._urlopen(request, timeout=30) as response:
                value = json.loads(response.read())
        except Exception as error:  # noqa: BLE001
            raise EngineUpdateError(f"Codex release metadata unavailable: {error}", "resolve_failed") from error
        for asset in value.get("assets", []) if isinstance(value, dict) else []:
            if asset.get("name") == _CODEX_ASSET and str(asset.get("digest") or "").startswith("sha256:"):
                return str(asset["browser_download_url"]), str(asset["digest"])[7:]
        raise EngineUpdateError("Codex release has no trusted SHA256 asset digest", "integrity_missing")

    def _install_codex(self, version: str, staging: Path) -> str:
        url, expected = self._codex_release(version)
        archive = staging / "codex.tgz"
        self._download(url, archive)
        actual = _sha256(archive)
        if actual != expected:
            raise EngineUpdateError("Codex package integrity mismatch", "integrity_failed")
        extract = staging / "extract"
        extract.mkdir()
        with tarfile.open(archive, "r:gz") as bundle:
            root = extract.resolve()
            for member in bundle.getmembers():
                target = (extract / member.name).resolve()
                target.relative_to(root)
            bundle.extractall(extract)
        candidates = list(extract.rglob("codex-x86_64-unknown-linux-musl"))
        if len(candidates) != 1:
            raise EngineUpdateError("Codex binary missing after extraction", "verify_failed")
        target = staging / "release"
        target.mkdir(mode=0o755)
        shutil.copy2(candidates[0], target / "codex")
        os.chmod(target / "codex", 0o555)
        self._verify_binary(target / "codex", version)
        return actual

    def _verify_binary(self, binary: Path, version: str) -> None:
        result = self._run([str(binary), "--version"], check=False, capture_output=True, text=True, timeout=30)
        output = f"{getattr(result, 'stdout', '')} {getattr(result, 'stderr', '')}"
        if getattr(result, "returncode", 1) != 0 or version not in output:
            raise EngineUpdateError(f"engine version verification failed for {version}", "verify_failed")

    def apply(
        self, engine: str, version: str, *, task_id: str | None = None,
        takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        version = _version(version)
        with self._update_lock:
            self.begin_drain(engine)
            try:
                return self._apply_drained(engine, version, task_id=task_id, takeover=takeover, activate=activate)
            finally:
                self.end_drain(engine)

    def _apply_drained(
        self, engine: str, version: str, *, task_id: str | None = None,
        takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            current = self.status()["engines"].get(engine, {}).get("current_version")
            if current == version:
                entry = self._state.setdefault("engines", {}).setdefault(engine, {})
                if not entry.get("takeover_complete"):
                    takeover_result = takeover(engine) if takeover is not None else {"stopped_daemons": 0}
                    if not isinstance(takeover_result, dict) or takeover_result.get("ok", True) is False:
                        raise EngineUpdateError("engine takeover failed", "takeover_failed")
                    binary = self.binary_path(engine)
                    if binary is None:
                        raise EngineUpdateError("managed engine binary missing", "activate_failed")
                    if activate is not None:
                        activate(engine, binary)
                    entry.update(state="applied", takeover_complete=True, stopped_daemons=int(takeover_result.get("stopped_daemons") or 0))
                    self._save_state()
                    return {"ok": True, "engine": engine, "version": version, "state": "applied", "stopped_daemons": entry["stopped_daemons"]}
                return {"ok": True, "engine": engine, "version": version, "state": "applied", "idempotent": True}
            staging_root = self.root / "staging"
            staging_root.mkdir(mode=0o700, exist_ok=True)
            staging = Path(tempfile.mkdtemp(prefix=f"{engine}-{version}-", dir=staging_root))
            try:
                digest = self._install_claude(version, staging) if engine == ENGINE_CLAUDE else self._install_codex(version, staging)
                takeover_result = takeover(engine) if takeover is not None else {"stopped_daemons": 0}
                if not isinstance(takeover_result, dict) or takeover_result.get("ok", True) is False:
                    raise EngineUpdateError("engine takeover failed", "takeover_failed")
                version_dir = self._engine_dir(engine) / version
                if version_dir.exists():
                    shutil.rmtree(version_dir)
                os.replace(staging / "release", version_dir)
                current_link = self.root / engine / "current"
                previous_link = self.root / engine / "previous"
                old_target = current_link.resolve() if current_link.is_symlink() else None
                next_link = self.root / engine / f".current-{version}.tmp"
                next_link.unlink(missing_ok=True)
                next_link.symlink_to(version_dir, target_is_directory=True)
                os.replace(next_link, current_link)
                if activate is not None:
                    binary = self.binary_path(engine)
                    if binary is None:
                        raise EngineUpdateError("managed engine binary missing after switch", "activate_failed")
                    try:
                        activate(engine, binary)
                    except Exception:
                        if old_target and old_target.exists():
                            rollback_link = self.root / engine / ".activate-rollback.tmp"
                            rollback_link.unlink(missing_ok=True)
                            rollback_link.symlink_to(old_target, target_is_directory=True)
                            os.replace(rollback_link, current_link)
                        else:
                            current_link.unlink(missing_ok=True)
                        raise
                if old_target and old_target.exists():
                    previous_link.unlink(missing_ok=True)
                    previous_link.symlink_to(old_target, target_is_directory=True)
                self._state.setdefault("engines", {})[engine] = {
                    "current_version": version,
                    "previous_version": old_target.name if old_target else None,
                    "sha256": digest,
                    "task_id": task_id,
                    "state": "applied",
                    "takeover_complete": True,
                    "stopped_daemons": int(takeover_result.get("stopped_daemons") or 0),
                }
                self._save_state()
                return {"ok": True, "engine": engine, "version": version, "state": "applied", "sha256": digest, "stopped_daemons": int(takeover_result.get("stopped_daemons") or 0)}
            except EngineUpdateError:
                raise
            except Exception as error:  # noqa: BLE001
                raise EngineUpdateError(str(error), "activate_failed") from error
            finally:
                shutil.rmtree(staging, ignore_errors=True)

    def rollback(
        self, engine: str, *, takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        with self._update_lock:
            self.begin_drain(engine)
            try:
                return self._rollback_drained(engine, takeover=takeover, activate=activate)
            finally:
                self.end_drain(engine)

    def _rollback_drained(
        self, engine: str, *, takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            previous = self.root / engine / "previous"
            if not previous.is_symlink() or not previous.resolve().exists():
                raise EngineUpdateError("no previous engine version", "no_previous")
            current = self.root / engine / "current"
            old = current.resolve() if current.is_symlink() else None
            takeover_result = takeover(engine) if takeover is not None else {"stopped_daemons": 0}
            if not isinstance(takeover_result, dict) or takeover_result.get("ok", True) is False:
                raise EngineUpdateError("engine takeover failed", "takeover_failed")
            temp = self.root / engine / ".rollback.tmp"
            temp.unlink(missing_ok=True)
            temp.symlink_to(previous.resolve(), target_is_directory=True)
            os.replace(temp, current)
            if activate is not None:
                binary = self.binary_path(engine)
                if binary is None:
                    raise EngineUpdateError("previous engine binary missing", "activate_failed")
                try:
                    activate(engine, binary)
                except Exception:
                    if old and old.exists():
                        restore = self.root / engine / ".restore-current.tmp"
                        restore.unlink(missing_ok=True)
                        restore.symlink_to(old, target_is_directory=True)
                        os.replace(restore, current)
                    raise
            previous.unlink(missing_ok=True)
            if old and old.exists():
                previous.symlink_to(old, target_is_directory=True)
            version = current.resolve().name
            self._state.setdefault("engines", {}).setdefault(engine, {}).update({"current_version": version, "state": "rolled_back", "takeover_complete": True})
            self._save_state()
            return {"ok": True, "engine": engine, "version": version, "state": "rolled_back"}
