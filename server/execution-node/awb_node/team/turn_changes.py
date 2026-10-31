"""Best-effort Claude turn patches; snapshots belong to the runner, not this collector."""

from __future__ import annotations

import difflib
import json
import os
import re
import stat
from pathlib import Path
from typing import Any

from awb_node.git import savepoints
from awb_node.git.review_evidence import is_sensitive_path
from awb_node.team.fork_workspace import _identity, _open_absolute, _owned, _private

MAX_CAPTURED_FILES = 200
MAX_CAPTURE_FILE_BYTES = 10 * 1024 * 1024
MAX_CAPTURE_TOTAL_BYTES = 12 * 1024 * 1024
MAX_CAPTURE_IO_BYTES = 24 * 1024 * 1024
_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_SECRET = re.compile(
    r"(^|/)(secrets?|credentials?)(/|[^/]*\.(json|ya?ml|toml|ini|env)$)|"
    r"(^|/)(\.docker/config\.json|\.config/(gcloud/application_default_credentials\.json|gh/hosts\.ya?ml)|"
    r"\.gem/credentials|\.(config/)?pip/pip\.(conf|ini))$", re.I,
)


class _Incomplete(RuntimeError):
    pass


def _sensitive(path: str) -> bool:
    parts = tuple(path.lower().split("/"))
    return (_private(parts) or is_sensitive_path(path) or bool(_SECRET.search(path)) or
            parts[-1] in {".envrc", ".yarnrc", ".yarnrc.yml", "service-account.json"} or
            parts[-1].endswith((".kdbx", ".keystore")))


def _patch(path: str, before_exists: bool, before: str, after_exists: bool, after: str) -> str:
    # Git quotes unusual names as C strings. JSON's ASCII escapes are not Git's
    # octal UTF-8 escapes, so retain Unicode and quote only when necessary.
    def name(prefix: str) -> str:
        value = prefix + path
        return json.dumps(value, ensure_ascii=False) if any(c.isspace() or c in '"\\' for c in value) else value

    old, new = name("a/"), name("b/")
    mode = ("new file mode 100644\n" if not before_exists else
            "deleted file mode 100644\n" if not after_exists else "")
    def text_lines(text: str) -> list[str]:
        chunks = text.split("\n")
        return [chunk + "\n" for chunk in chunks[:-1]] + ([chunks[-1]] if chunks[-1] else [])

    lines = list(difflib.unified_diff(
        text_lines(before), text_lines(after),
        fromfile=old if before_exists else "/dev/null",
        tofile=new if after_exists else "/dev/null", n=3,
    ))
    # difflib preserves EOF without LF but omits Git's explicit marker.
    body = "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
                   for line in lines)
    return f"diff --git {old} {new}\n{mode}{body}"


class TurnChanges:
    """Observe daemon capture frames, then compare immutable snapshots or exact text."""

    def __init__(self, op: Any, cwd: str) -> None:
        self.op = op
        self.cwd = Path(cwd)
        self._files: dict[str, tuple[bool, str]] = {}
        self._seen: set[str] = set()
        self._bytes = 0
        self._reasons: set[str] = set()
        self._opaque = False
        self._finished = False

    def _relative(self, raw: Any) -> str:
        if not isinstance(raw, str) or not raw or any(ord(c) < 32 for c in raw) or "\\" in raw:
            raise _Incomplete("outside-workspace")
        candidate = Path(raw)
        if ".." in candidate.parts:
            raise _Incomplete("outside-workspace")
        if not candidate.is_absolute():
            candidate = self.cwd / candidate
        try:
            relative = candidate.relative_to(self.cwd)
            self.cwd.relative_to(Path(self.op.personal_root) / "workspaces")
        except ValueError as error:
            raise _Incomplete("outside-workspace") from error
        if not self.cwd.is_absolute() or not relative.parts or ".." in self.cwd.parts:
            raise _Incomplete("outside-workspace")
        path = relative.as_posix()
        if _sensitive(path):
            raise _Incomplete("sensitive-file")
        return path

    def _open(self, path: str) -> int | None:
        """Pin every ancestor with openat; never resolve a link before checking it."""
        uid, gid = _identity(self.op)  # POSIX boundary: fail closed on Windows.
        base = Path(self.op.personal_root) / "workspaces"
        relative = self.cwd.relative_to(base) / path
        fd = _open_absolute(base)
        try:
            _owned(os.fstat(fd), uid, gid)
            for index, part in enumerate(relative.parts):
                leaf = index == len(relative.parts) - 1
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                if not leaf:
                    flags |= os.O_DIRECTORY
                try:
                    child = os.open(part, flags, dir_fd=fd)
                except FileNotFoundError:
                    return None
                os.close(fd)
                fd = child
                info = os.fstat(fd)
                _owned(info, uid, gid)
                if leaf and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
                    raise _Incomplete("outside-workspace")
            result, fd = fd, -1
            return result
        finally:
            if fd >= 0:
                os.close(fd)

    def _read(self, path: str) -> tuple[bool, str]:
        fd = self._open(path)
        if fd is None:
            return False, ""
        with os.fdopen(fd, "rb") as stream:
            if os.fstat(stream.fileno()).st_size > MAX_CAPTURE_FILE_BYTES:
                raise _Incomplete("file-too-large")
            raw = stream.read(MAX_CAPTURE_FILE_BYTES + 1)
            if len(raw) > MAX_CAPTURE_FILE_BYTES:
                raise _Incomplete("file-too-large")
            if os.fstat(stream.fileno()).st_nlink != 1:
                raise _Incomplete("outside-workspace")
        if b"\0" in raw:
            raise _Incomplete("binary-file")
        return True, raw.decode("utf-8", "strict")

    def observe(self, event: dict) -> None:
        if self._finished or not isinstance(event, dict):
            return
        if event.get("type") == "x-beatrice-opaque-write":
            self._opaque = True
            return
        if event.get("type") != "x-beatrice-file-preimage":
            return
        data = event.get("data")
        if not isinstance(data, dict):
            self._reasons.add("read-failed")
            return
        try:
            path = self._relative(data.get("path"))
            if path in self._seen:
                return
            # Do not fabricate a later baseline after a failed first capture.
            if len(self._seen) >= MAX_CAPTURED_FILES:
                raise _Incomplete("diff-too-large")
            self._seen.add(path)
            fd = self._open(path)
            if fd is not None:
                os.close(fd)
            if data.get("tooLarge"):
                raise _Incomplete("file-too-large")
            if data.get("error") or not isinstance(data.get("exists"), bool) or not isinstance(data.get("text"), str):
                raise _Incomplete("read-failed")
            text = data["text"]
            if not data["exists"] and text:
                raise _Incomplete("read-failed")
            if "\0" in text:
                raise _Incomplete("binary-file")
            size = len(text.encode("utf-8"))
            if size > MAX_CAPTURE_FILE_BYTES:
                raise _Incomplete("file-too-large")
            if self._bytes + size > MAX_CAPTURE_TOTAL_BYTES:
                raise _Incomplete("diff-too-large")
            self._files[path] = data["exists"], text
            self._bytes += size
        except _Incomplete as error:
            self._reasons.add(str(error))
        except (OSError, RuntimeError, ValueError, UnicodeError):
            self._reasons.add("read-failed")

    def _registered(self, before: dict, after: dict) -> tuple[str, str]:
        if (not isinstance(before, dict) or not isinstance(after, dict) or
                not before.get("session_id") or before.get("session_id") != after.get("session_id") or
                not before.get("run_id") or before.get("run_id") != after.get("run_id")):
            raise _Incomplete("read-failed")
        records = savepoints.list_savepoints(self.cwd, self.op, before["session_id"])
        for snapshot, kind in ((before, "turn-start"), (after, "after-edit")):
            oid = snapshot.get("commit")
            if not isinstance(oid, str) or not _OID.fullmatch(oid) or not any(
                row.get("commit") == oid and row.get("kind") == kind and
                row.get("anchor") == (snapshot.get("anchor_id") or snapshot["run_id"]) for row in records
            ):
                raise _Incomplete("read-failed")
        return before["commit"], after["commit"]

    def _git_patch(self, before: dict, after: dict) -> str:
        # The identity check must precede even list_savepoints: _run_ok itself has
        # a non-POSIX test fallback which is inappropriate for credential reads.
        _identity(self.op)
        fd = self._open(".turn-changes-boundary-check")
        if fd is not None:
            os.close(fd)
        start, end = self._registered(before, after)
        common = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--relative"]
        names = savepoints._run_ok(self.cwd, common + ["--name-only", "-z", start, end, "--"], op=self.op)
        patches: list[str] = []
        total = io_bytes = 0
        for index, raw in enumerate(filter(None, names.split(b"\0"))):
            if index >= MAX_CAPTURED_FILES:
                self._reasons.add("diff-too-large")
                break
            try:
                path = self._relative(raw.decode("utf-8", "strict"))
                fd = self._open(path)
                if fd is not None:
                    os.close(fd)
                literal = ":(literal)" + path
                # Inspect both historical blob modes/sizes before requesting a
                # patch. The only parsing here is ls-tree, never unified diff.
                for commit in (start, end):
                    entries = savepoints._run_ok(self.cwd, ["ls-tree", "-lz", commit, "--", literal], op=self.op)
                    for entry in filter(None, entries.split(b"\0")):
                        metadata, _ = entry.split(b"\t", 1)
                        mode, kind, oid, size = metadata.split()
                        if mode not in (b"100644", b"100755") or kind != b"blob":
                            raise _Incomplete("outside-workspace")
                        count = int(size)
                        if count > MAX_CAPTURE_FILE_BYTES:
                            raise _Incomplete("file-too-large")
                        if io_bytes + count > MAX_CAPTURE_IO_BYTES:
                            raise _Incomplete("diff-too-large")
                        blob = savepoints._run_ok(self.cwd, ["cat-file", "blob", oid.decode("ascii")], op=self.op)
                        io_bytes += len(blob)
                        if b"\0" in blob:
                            raise _Incomplete("binary-file")
                        blob.decode("utf-8", "strict")
                patch = savepoints._run_ok(self.cwd, common + ["--no-color", "--src-prefix=a/", "--dst-prefix=b/",
                    "--unified=3", start, end, "--", literal], op=self.op).decode("utf-8", "strict")
                size = len(patch.encode("utf-8"))
                if total + size > MAX_CAPTURE_TOTAL_BYTES:
                    raise _Incomplete("diff-too-large")
                patches.append(patch)
                total += size
            except _Incomplete as error:
                self._reasons.add(str(error))
            except (OSError, RuntimeError, ValueError, UnicodeError):
                self._reasons.add("read-failed")
        return "".join(patches)

    def _text_patch(self) -> str:
        patches: list[str] = []
        total = 0
        io_bytes = self._bytes
        for path, (exists, text) in self._files.items():
            try:
                self._relative(path)
                after_exists, after = self._read(path)
                io_bytes += len(after.encode("utf-8"))
                if io_bytes > MAX_CAPTURE_IO_BYTES:
                    raise _Incomplete("diff-too-large")
                if (exists, text) == (after_exists, after):
                    continue
                patch = _patch(path, exists, text, after_exists, after)
                size = len(patch.encode("utf-8"))
                if total + size > MAX_CAPTURE_TOTAL_BYTES:
                    raise _Incomplete("diff-too-large")
                patches.append(patch)
                total += size
            except _Incomplete as error:
                self._reasons.add(str(error))
            except (OSError, RuntimeError, ValueError, UnicodeError):
                self._reasons.add("read-failed")
        return "".join(patches)

    def complete(self, native_turn_id: str, before_snapshot: dict | None,
                 after_snapshot: dict | None) -> dict | None:
        if self._finished:
            return None
        self._finished = True
        try:
            if before_snapshot is not None or after_snapshot is not None:
                diff = self._git_patch(before_snapshot, after_snapshot)
            else:
                diff = self._text_patch()
                if self._opaque:
                    self._reasons.add("opaque-tool")
        except _Incomplete as error:
            self._reasons.add(str(error))
            diff = ""
        except (OSError, RuntimeError, ValueError, UnicodeError):
            self._reasons.add("read-failed")
            diff = ""
        if not diff and not self._reasons:
            return None
        return {"type": "team_turn_change_set", "native_turn_id": native_turn_id,
                "provider": "claude-code", "cwd": str(self.cwd), "diff": diff,
                "phase": "completed", "isComplete": not self._reasons,
                "hasOpaqueWrite": self._opaque, "incompleteReasons": sorted(self._reasons)}
