from __future__ import annotations

import os
import re
import stat
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any


class FsError(Exception):
    def __init__(self, message: str, code: str = "fs_error") -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def chown_path_to_operator(
    path: Path,
    *,
    uid: int | None,
    gid: int | None,
    mode: int | None = None,
) -> None:
    """Best-effort chown/chmod so operator Claude (non-root) can write workspace files.

    Server HTTP/RPC runs as root and historically created import uploads as root:root
    644/755 — Claude under isolation then cannot write the workspace cwd and falls
    back to $HOME/docs. Call after mkdir/write when operator uid/gid are known.
    No-op when uid/gid missing or on non-POSIX / permission errors (log not required
    here; callers treat ownership as best-effort hardening).
    """
    if uid is None or gid is None:
        return
    try:
        os.chown(path, int(uid), int(gid))
        if mode is not None:
            path.chmod(mode)
    except (AttributeError, NotImplementedError, OSError, TypeError, ValueError):
        # Windows / unprivileged hosts: skip without failing the write.
        return


def chown_tree_to_operator(
    root: Path,
    *,
    uid: int | None,
    gid: int | None,
) -> int:
    """Recursively chown a workspace tree. Returns number of paths updated."""
    if uid is None or gid is None or not root.exists():
        return 0
    n = 0
    try:
        for dirpath, dirnames, filenames in os.walk(root):
            p = Path(dirpath)
            chown_path_to_operator(p, uid=uid, gid=gid)
            n += 1
            for name in filenames:
                chown_path_to_operator(p / name, uid=uid, gid=gid)
                n += 1
            # keep walk stable if dirnames mutated elsewhere
            _ = dirnames
    except OSError:
        return n
    return n


def _is_relative_safe(rel: str) -> bool:
    if rel is None:
        return False
    # empty = root of workspace — allowed
    if rel == "" or rel == ".":
        return True
    if rel.startswith("/") or rel.startswith("\\"):
        return False
    # drive letter / UNC
    if len(rel) >= 2 and rel[1] == ":":
        return False
    if rel.startswith("\\\\") or rel.startswith("//"):
        return False
    parts = Path(rel.replace("\\", "/")).parts
    for p in parts:
        if p in ("..",):
            return False
        # reject empty weirdness already handled by Path
    return True


def resolve_under(root: Path, rel: str) -> Path:
    """Resolve rel under root; raise FsError on escape.

    Follows symlinks (so a symlink pointing outside the workspace resolves to a
    path outside root and is rejected by ``relative_to``). The resolved path is
    returned — callers operate on the *real* target, never a dangling link.
    """
    root = root.resolve()
    if not _is_relative_safe(rel):
        raise FsError("path must be relative and must not escape root", "fs_path_invalid")
    # normalize separators only — do NOT lstrip("./") which also strips
    # leading dots from hidden filenames (e.g. ".awb-turn-out.txt" → "awb-turn-out.txt").
    clean = rel.replace("\\", "/").strip()
    while clean.startswith("./"):
        clean = clean[2:]
    clean = clean.lstrip("/")
    if clean in ("", "."):
        target = root
    else:
        target = (root / clean).resolve()
    try:
        target.relative_to(root)
    except ValueError as e:
        raise FsError("path escapes personal root", "fs_path_escape") from e
    return target


def _reject_special_file(target: Path, *, op: str = "access") -> None:
    """Reject FIFOs, device nodes and sockets through the FS API.

    Claude working inside a workspace must not be able to read/write special
    files (which can block forever on FIFOs or expose host devices) through the
    AWB file API. Symlinks are resolved by :func:`resolve_under` first.
    """
    try:
        st = target.stat()
    except OSError:
        return
    mode = st.st_mode
    if stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode) or stat.S_ISCHR(mode) or stat.S_ISBLK(mode):
        raise FsError(f"special files are not allowed ({op})", "fs_special_file")


def fs_extract_archive(
    root: Path,
    rel: str,
    *,
    dest_prefix: str = "",
    delete_archive: bool = False,
    max_bytes: int = 100 * 1024 * 1024,
) -> dict[str, Any]:
    """Safely extract a zip archive into the workspace.

    Guards against zip-slip, absolute paths and symlink entries escaping the
    workspace root. Returns per-entry write results.

    ``dest_prefix`` optionally nests every archive entry under a workspace-relative
    directory (used by folder upload: zip entries are relative to the folder root,
    while the browser destination may be ``docs/MyProject``).
    """
    target = resolve_under(root, rel)
    if not target.is_file():
        raise FsError("archive not found", "fs_not_found")
    if not rel.lower().endswith(".zip"):
        raise FsError("only .zip archives are supported", "fs_archive_type")
    size = target.stat().st_size
    if size > max_bytes:
        raise FsError(f"archive too large ({size} > {max_bytes})", "fs_too_large")

    prefix = (dest_prefix or "").replace("\\", "/").strip().strip("/")
    if prefix:
        # Validate prefix itself cannot escape.
        resolve_under(root, prefix)

    dest_root = root.resolve()
    written: list[dict[str, Any]] = []
    try:
        with zipfile.ZipFile(target) as zf:
            for info in zf.infolist():
                # Normalize and reject traversal / absolute entries.
                # Absolute check must happen before stripping leading slashes.
                raw_name = info.filename.replace("\\", "/")
                if not raw_name or raw_name == "/":
                    continue
                if raw_name.startswith("/") or ":" in raw_name.split("/")[0]:
                    raise FsError("archive contains absolute path", "fs_archive_traversal")
                # Directory markers often end with '/'; keep path without trailing slash
                # for join, but remember kind via is_dir().
                is_dir_entry = info.is_dir() or raw_name.endswith("/")
                name = raw_name.strip("/")
                if not name:
                    continue
                parts = PurePosixPath(name).parts
                if any(p in ("..", "") for p in parts):
                    raise FsError("archive contains traversal path", "fs_archive_traversal")
                out_rel = f"{prefix}/{name}" if prefix else name
                out_path = (dest_root / out_rel).resolve()
                try:
                    out_path.relative_to(dest_root)
                except ValueError as e:
                    raise FsError("archive entry escapes workspace", "fs_archive_traversal") from e
                if is_dir_entry:
                    out_path.mkdir(parents=True, exist_ok=True)
                    written.append({"path": out_rel, "kind": "dir"})
                    continue
                if stat.S_ISLNK(info.external_attr >> 16):
                    raise FsError("archive symlinks are not allowed", "fs_archive_symlink")
                out_path.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info) as src, open(out_path, "wb") as dst:
                    while True:
                        chunk = src.read(1024 * 1024)
                        if not chunk:
                            break
                        dst.write(chunk)
                written.append({"path": out_rel, "kind": "file", "size": info.file_size})
    except zipfile.BadZipFile as e:
        raise FsError("invalid zip archive", "fs_archive_invalid") from e

    if delete_archive:
        try:
            target.unlink(missing_ok=True)
        except OSError:
            # Extraction already succeeded; leftover temp zip is non-fatal.
            pass

    return {
        "archive": rel,
        "dest_prefix": prefix,
        "extracted": len(written),
        "entries": written,
        "deleted_archive": bool(delete_archive),
    }


def fs_list(root: Path, rel: str = "") -> dict[str, Any]:
    target = resolve_under(root, rel or "")
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    if not target.is_dir():
        raise FsError("not a directory", "fs_not_dir")
    entries = []
    with os.scandir(target) as it:
        for ent in sorted(it, key=lambda e: e.name.lower()):
            try:
                st = ent.stat(follow_symlinks=False)
                is_dir = ent.is_dir(follow_symlinks=False)
                is_link = ent.is_symlink()
            except OSError:
                continue
            entries.append(
                {
                    "name": ent.name,
                    "type": "dir" if is_dir else ("link" if is_link else "file"),
                    "size": 0 if is_dir else int(st.st_size),
                    "mtime": int(st.st_mtime),
                }
            )
    return {"path": rel or "", "entries": entries}


# Match desktop AWB @ scanner ignore set (fsBridge AWB_SCAN_IGNORE_DIRS).
FS_TREE_IGNORE_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        ".venv",
        "venv",
        "target",
        "build",
        "dist",
        "out",
        ".next",
        ".turbo",
        ".vite",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".tox",
        ".cache",
        "coverage",
    }
)

FS_TREE_MAX_ITEMS = 2000
FS_TREE_MAX_DEPTH = 12


def fs_tree(
    root: Path,
    *,
    rel: str = "",
    cap: int = FS_TREE_MAX_ITEMS,
    max_depth: int = FS_TREE_MAX_DEPTH,
) -> dict[str, Any]:
    """One-shot BFS listing for desktop @ / RSB (avoids N× fs_list RTT).

    Returns flattened ``items`` with ``type`` ``file``|``dir`` and posix
    ``relPath``. Dot dirs/files are skipped except ``.claude``.
    """
    start = resolve_under(root, rel or "")
    if not start.exists():
        raise FsError("path not found", "fs_not_found")
    if not start.is_dir():
        raise FsError("not a directory", "fs_not_dir")

    max_items = max(0, min(int(cap or FS_TREE_MAX_ITEMS), FS_TREE_MAX_ITEMS))
    depth_limit = max(0, min(int(max_depth or FS_TREE_MAX_DEPTH), FS_TREE_MAX_DEPTH))
    if max_items == 0:
        return {"path": rel or "", "items": [], "truncated": True}

    base = start.resolve()
    items: list[dict[str, str]] = []
    truncated = False
    # queue: (abs_dir, rel_posix, depth)
    start_rel = (rel or "").replace("\\", "/").strip("/")
    queue: list[tuple[Path, str, int]] = [(base, start_rel, 0)]

    while queue and len(items) < max_items:
        cur_abs, cur_rel, depth = queue.pop(0)
        try:
            entries = sorted(os.scandir(cur_abs), key=lambda e: e.name.lower())
        except OSError:
            continue
        for ent in entries:
            if len(items) >= max_items:
                truncated = True
                break
            name = ent.name
            if name.startswith(".") and name != ".claude":
                continue
            child_rel = f"{cur_rel}/{name}" if cur_rel else name
            try:
                is_dir = ent.is_dir(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                if name in FS_TREE_IGNORE_DIRS:
                    continue
                items.append({"type": "dir", "name": name, "relPath": child_rel})
                if depth < depth_limit:
                    try:
                        child_abs = Path(ent.path).resolve()
                        child_abs.relative_to(base)
                    except (OSError, ValueError):
                        continue
                    queue.append((child_abs, child_rel, depth + 1))
                else:
                    truncated = True
            else:
                try:
                    if ent.is_symlink():
                        continue
                except OSError:
                    continue
                items.append({"type": "file", "name": name, "relPath": child_rel})

    if len(items) >= max_items and queue:
        truncated = True
    return {"path": rel or "", "items": items, "truncated": truncated}


def _read_frontmatter_description(text: str, max_len: int = 200) -> str | None:
    """Best-effort YAML frontmatter / first-line description for skill/command md."""
    if not text:
        return None
    raw = text.lstrip("\ufeff")
    if raw.startswith("---"):
        lines = raw.splitlines()
        if lines and lines[0].strip() == "---":
            end_idx = None
            for i in range(1, len(lines)):
                if lines[i].strip() == "---":
                    end_idx = i
                    break
            if end_idx is not None:
                for line in lines[1:end_idx]:
                    if ":" not in line:
                        continue
                    key, _, value = line.partition(":")
                    if key.strip().lower() != "description":
                        continue
                    desc = value.strip().strip("\"'")
                    if desc in ("|", ">", ">-", "|-", ">+", "|+"):
                        # block scalar: take next non-empty indented lines
                        block: list[str] = []
                        # find this line index in fm slice
                        # simpler: collect remaining fm lines that look like content
                        continue
                    if desc:
                        return desc[:max_len]
                # body first non-empty after frontmatter
                for line in lines[end_idx + 1 :]:
                    s = line.strip()
                    if s and not s.startswith("#"):
                        return s[:max_len]
                return None
    for line in raw.splitlines():
        s = line.strip()
        if s and not s.startswith("#"):
            return s[:max_len]
    return None


def _scan_command_files(commands_dir: Path, scope: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not commands_dir.is_dir():
        return out
    try:
        names = sorted(os.listdir(commands_dir), key=lambda n: n.lower())
    except OSError:
        return out
    for name in names:
        if not name.endswith(".md") or name.startswith("."):
            continue
        path = commands_dir / name
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        out.append(
            {
                "name": name[: -len(".md")],
                "description": _read_frontmatter_description(text),
                "source": "user",
                "scope": scope,
                "path": str(path.as_posix()),
                "kind": "command",
            }
        )
    return out


def _scan_skill_dirs(skills_dir: Path, scope: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not skills_dir.is_dir():
        return out
    try:
        names = sorted(os.listdir(skills_dir), key=lambda n: n.lower())
    except OSError:
        return out
    for name in names:
        if name.startswith("."):
            continue
        sub = skills_dir / name
        if not sub.is_dir():
            continue
        skill_file = None
        for candidate in ("SKILL.md", "skill.md"):
            p = sub / candidate
            if p.is_file():
                skill_file = p
                break
        if skill_file is None:
            continue
        try:
            text = skill_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        out.append(
            {
                "name": name,
                "description": _read_frontmatter_description(text),
                "source": "skill",
                "scope": scope,
                "path": str(skill_file.as_posix()),
                "kind": "skill",
            }
        )
    return out


def _operator_home_dir(personal_root: Path | None, home_dir: Path | None = None) -> Path | None:
    """Resolve operator HOME used for personal Claude skills (not host $HOME)."""
    if home_dir is not None:
        try:
            return Path(home_dir).expanduser().resolve()
        except OSError:
            return Path(home_dir).expanduser()
    if personal_root is None:
        return None
    try:
        return (Path(personal_root).resolve() / "home")
    except OSError:
        return Path(personal_root) / "home"


def _normalize_skill_scopes(scopes: list[str] | tuple[str, ...] | None) -> list[str]:
    """Default: personal (user) first. Optional project when workspace is provided."""
    if not scopes:
        return ["user"]
    out: list[str] = []
    for raw in scopes:
        s = str(raw or "").strip().lower()
        if s in ("user", "global", "personal", "home"):
            token = "user"
        elif s in ("project", "workspace"):
            token = "project"
        else:
            continue
        if token not in out:
            out.append(token)
    return out or ["user"]


def list_claude_skills(
    workspace_root: Path | None = None,
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    scopes: list[str] | tuple[str, ...] | None = None,
) -> dict[str, Any]:
    """
    List Claude Code skills/commands for an AWB operator.

    Default install/list surface is **personal** (operator HOME)::

        <personal_root>/home/.claude/{skills,commands}

    Optional project scope (workspace)::

        <workspace>/.claude/{skills,commands}

    Scope values in results:
      - ``user``   — operator personal (maps to Claude/desktop palette ``global``)
      - ``project``— workspace

    Merge order (later wins, matches local palette-scanner): user first, then
    project overwrites same name. Within one scope, skills overwrite commands.
    """
    wanted = _normalize_skill_scopes(scopes)
    # If caller only asked for project but forgot workspace, still try user so
    # AWB sessions are never left with an empty personal catalog by accident.
    if "project" in wanted and workspace_root is None and "user" not in wanted:
        wanted = ["user", "project"]

    home = _operator_home_dir(personal_root, home_dir)
    discovered: list[dict[str, Any]] = []

    if "user" in wanted and home is not None:
        claude_home = home / ".claude"
        # Personal skills: scan both Claude layout and shared agents layout.
        discovered.extend(_scan_command_files(claude_home / "commands", "user"))
        discovered.extend(_scan_skill_dirs(claude_home / "skills", "user"))
        discovered.extend(_scan_skill_dirs(home / ".agents" / "skills", "user"))

    if "project" in wanted and workspace_root is not None:
        root = Path(workspace_root).resolve()
        claude_ws = root / ".claude"
        discovered.extend(_scan_command_files(claude_ws / "commands", "project"))
        discovered.extend(_scan_skill_dirs(claude_ws / "skills", "project"))
        discovered.extend(_scan_skill_dirs(root / ".agents" / "skills", "project"))

    # Later entries win (project over user; skill over command within push order).
    merged: dict[str, dict[str, Any]] = {}
    for item in discovered:
        merged[str(item["name"])] = item
    items = sorted(merged.values(), key=lambda x: str(x["name"]).lower())
    return {
        "skills": items,
        "commands": [c for c in items if c.get("kind") == "command"],
        "default_scope": "user",
        "scopes": wanted,
    }


_SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,199}$")


def _validate_skill_name(name: str) -> str:
    n = (name or "").strip().lower()
    if not _SKILL_NAME_RE.match(n):
        raise FsError(
            "skill name must match ^[a-z0-9][a-z0-9-]{0,199}$",
            "skill_name_invalid",
        )
    return n


def _parse_skill_frontmatter_name(text: str) -> str | None:
    raw = (text or "").lstrip("\ufeff")
    if not raw.startswith("---"):
        return None
    lines = raw.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    end_idx = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx is None:
        return None
    for line in lines[1:end_idx]:
        if ":" not in line:
            continue
        key, _, value = line.partition(":")
        if key.strip().lower() != "name":
            continue
        name = value.strip().strip("\"'")
        return name or None
    return None


def install_claude_skill(
    *,
    name: str | None = None,
    skill_md: str,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    workspace_root: Path | None = None,
    scope: str = "user",
    overwrite: bool = False,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """
    Install a skill package (SKILL.md body) into operator personal HOME by default.

    Default scope ``user`` → ``$HOME/.claude/skills/<name>/SKILL.md``
    Optional scope ``project`` → ``<workspace>/.claude/skills/<name>/SKILL.md``
    """
    scope_norm = str(scope or "user").strip().lower()
    if scope_norm in ("global", "personal", "home"):
        scope_norm = "user"
    if scope_norm not in ("user", "project"):
        raise FsError("scope must be user or project", "skill_scope_invalid")

    body = skill_md if isinstance(skill_md, str) else str(skill_md or "")
    if not body.strip():
        raise FsError("skill_md required", "skill_md_required")

    fm_name = _parse_skill_frontmatter_name(body)
    raw_name = (name or fm_name or "").strip()
    if not raw_name:
        raise FsError("skill name required (param or frontmatter)", "skill_name_required")
    skill_name = _validate_skill_name(raw_name)

    if scope_norm == "user":
        home = _operator_home_dir(personal_root, home_dir)
        if home is None:
            raise FsError("operator home not available", "skill_home_missing")
        base = home / ".claude" / "skills"
        scope_out = "user"
    else:
        if workspace_root is None:
            raise FsError("workspace required for project scope", "skill_workspace_required")
        base = Path(workspace_root).resolve() / ".claude" / "skills"
        scope_out = "project"

    dest_dir = base / skill_name
    dest_file = dest_dir / "SKILL.md"
    if dest_dir.exists() and not overwrite:
        raise FsError(f"skill already exists: {skill_name}", "skill_exists")

    dest_dir.mkdir(parents=True, exist_ok=True)
    # Ensure parents under .claude are operator-owned when uid known.
    for p in (base.parent, base, dest_dir):
        chown_path_to_operator(p, uid=owner_uid, gid=owner_gid, mode=0o755)
    dest_file.write_text(body, encoding="utf-8")
    chown_path_to_operator(dest_file, uid=owner_uid, gid=owner_gid, mode=0o644)

    return {
        "name": skill_name,
        "scope": scope_out,
        "path": str(dest_file.as_posix()),
        "installed": True,
        "overwrite": bool(overwrite),
    }


def ensure_claude_skill_dirs(
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Pre-create personal Claude skill/command dirs under operator HOME."""
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    created: list[str] = []
    for rel in (
        ".claude",
        ".claude/skills",
        ".claude/commands",
        ".agents",
        ".agents/skills",
    ):
        p = home / rel
        if not p.exists():
            p.mkdir(parents=True, exist_ok=True)
            created.append(str(p.as_posix()))
        chown_path_to_operator(p, uid=owner_uid, gid=owner_gid, mode=0o755)
    return {"home": str(home.as_posix()), "created": created}


def fs_read(
    root: Path,
    rel: str,
    *,
    max_bytes: int = 2 * 1024 * 1024,
    as_text: bool = True,
) -> dict[str, Any]:
    target = resolve_under(root, rel)
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    _reject_special_file(target, op="read")
    if not target.is_file():
        raise FsError("not a file", "fs_not_file")
    size = target.stat().st_size
    if size > max_bytes:
        raise FsError(f"file too large ({size} > {max_bytes})", "fs_too_large")
    data = target.read_bytes()
    if as_text:
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise FsError("binary file rejected (utf-8 only in MVP)", "fs_binary") from e
        return {"path": rel, "size": size, "encoding": "utf-8", "content": text}
    import base64

    return {
        "path": rel,
        "size": size,
        "encoding": "base64",
        "content": base64.b64encode(data).decode("ascii"),
    }


def fs_write(
    root: Path,
    rel: str,
    content: str,
    *,
    encoding: str = "utf-8",
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel)
    if not rel or rel in (".", "/"):
        raise FsError("cannot write workspace root", "fs_path_invalid")
    if target.exists():
        _reject_special_file(target, op="write")
    target.parent.mkdir(parents=True, exist_ok=True)
    # Parent dirs created as root must still be writable by the operator Claude uid.
    chown_path_to_operator(target.parent, uid=owner_uid, gid=owner_gid)
    data = content.encode(encoding) if isinstance(content, str) else content
    target.write_bytes(data)
    chown_path_to_operator(target, uid=owner_uid, gid=owner_gid, mode=0o644)
    return {"path": rel, "size": len(data), "written": True}


def fs_write_bytes(
    root: Path,
    rel: str,
    data: bytes,
    *,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Write raw bytes (binary upload path)."""
    target = resolve_under(root, rel)
    if not rel or rel in (".", "/"):
        raise FsError("cannot write workspace root", "fs_path_invalid")
    if not isinstance(data, (bytes, bytearray)):
        raise FsError("content must be bytes", "fs_bad_content")
    if target.exists():
        _reject_special_file(target, op="write")
    target.parent.mkdir(parents=True, exist_ok=True)
    chown_path_to_operator(target.parent, uid=owner_uid, gid=owner_gid)
    blob = bytes(data)
    target.write_bytes(blob)
    chown_path_to_operator(target, uid=owner_uid, gid=owner_gid, mode=0o644)
    return {"path": rel, "size": len(blob), "written": True}


def fs_mkdir(
    root: Path,
    rel: str,
    *,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel)
    if not rel or rel in (".",):
        raise FsError("invalid mkdir path", "fs_path_invalid")
    target.mkdir(parents=True, exist_ok=True)
    # Walk newly created parents under root and chown them.
    try:
        cur = target
        root_r = root.resolve()
        while True:
            chown_path_to_operator(cur, uid=owner_uid, gid=owner_gid, mode=0o755)
            if cur.resolve() == root_r or cur.parent == cur:
                break
            try:
                cur.resolve().relative_to(root_r)
            except ValueError:
                break
            if cur == root_r:
                break
            cur = cur.parent
    except OSError:
        pass
    return {"path": rel, "created": True}


def fs_rename(root: Path, from_rel: str, to_rel: str) -> dict[str, Any]:
    """Rename or move one workspace entry without overwriting another entry."""
    source = resolve_under(root, from_rel)
    target = resolve_under(root, to_rel)
    resolved_root = root.resolve()
    if source == resolved_root or target == resolved_root:
        raise FsError("cannot rename workspace root", "fs_path_invalid")
    if not source.exists():
        raise FsError("source path not found", "fs_not_found")
    if target.exists():
        raise FsError("target path already exists", "fs_target_exists")
    if not target.parent.exists():
        raise FsError("target parent not found", "fs_not_found")
    if not target.parent.is_dir():
        raise FsError("target parent is not a directory", "fs_not_dir")
    if source.exists():
        _reject_special_file(source, op="rename")
    try:
        source.rename(target)
    except OSError as e:
        raise FsError("failed to rename path", "fs_rename_failed") from e
    stat = target.stat()
    is_dir = target.is_dir()
    return {
        "path": to_rel,
        "type": "dir" if is_dir else "file",
        "size": 0 if is_dir else int(stat.st_size),
        "mtime": int(stat.st_mtime),
        "renamed": True,
    }


def fs_delete(root: Path, rel: str) -> dict[str, Any]:
    target = resolve_under(root, rel)
    if target == root.resolve():
        raise FsError("cannot delete workspace root", "fs_path_invalid")
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    _reject_special_file(target, op="delete")
    if target.is_dir():
        # only empty dirs in MVP
        try:
            target.rmdir()
        except OSError as e:
            raise FsError("directory not empty", "fs_not_empty") from e
    else:
        target.unlink()
    return {"path": rel, "deleted": True}
