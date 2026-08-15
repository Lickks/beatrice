from __future__ import annotations

import io
import os
import re
import shutil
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


# Runtime dir under personal_root. Daemon/PTY 可写，用户文件 API / 个人目录不可见。
OPERATOR_RUNTIME_DIR_NAME = "state"


def operator_state_dir(personal_root: Path | str) -> Path:
    return Path(personal_root).expanduser().resolve() / OPERATOR_RUNTIME_DIR_NAME


def is_under_operator_state(target: Path | str, personal_root: Path | str) -> bool:
    """True when target is personal_root/state or anything inside it."""
    try:
        Path(target).resolve().relative_to(operator_state_dir(personal_root))
        return True
    except (OSError, ValueError):
        return False


def assert_not_operator_state(target: Path | str, personal_root: Path | str) -> None:
    if is_under_operator_state(target, personal_root):
        raise FsError("runtime state is not accessible", "fs_path_forbidden")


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


def resolve_under(
    root: Path,
    rel: str,
    *,
    personal_root: Path | str | None = None,
) -> Path:
    """Resolve rel under root; raise FsError on escape.

    Follows symlinks (so a symlink pointing outside the workspace resolves to a
    path outside root and is rejected by ``relative_to``). The resolved path is
    returned — callers operate on the *real* target, never a dangling link.

    ``personal_root`` 若给出，目标不得落在 ``<personal_root>/state``。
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
    if personal_root is not None:
        assert_not_operator_state(target, personal_root)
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


def _default_archive_max_bytes() -> int:
    """Admin-configurable upload cap; falls back to 500MB when settings are unavailable."""
    try:
        from . import platform_settings as platset

        return platset.upload_max_bytes()
    except Exception:  # noqa: BLE001 - settings not configured yet (tests/bootstrap)
        return DEFAULT_ARCHIVE_MAX_BYTES


DEFAULT_ARCHIVE_MAX_BYTES = 500 * 1024 * 1024


def fs_extract_archive(
    root: Path,
    rel: str,
    *,
    dest_prefix: str = "",
    delete_archive: bool = False,
    max_bytes: int | None = None,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    """Safely extract a zip archive into the workspace.

    Guards against zip-slip, absolute paths and symlink entries escaping the
    workspace root. Returns per-entry write results.

    ``dest_prefix`` optionally nests every archive entry under a workspace-relative
    directory (used by folder upload: zip entries are relative to the folder root,
    while the browser destination may be ``docs/MyProject``).
    """
    if max_bytes is None:
        max_bytes = _default_archive_max_bytes()
    target = resolve_under(root, rel, personal_root=personal_root)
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
        resolve_under(root, prefix, personal_root=personal_root)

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


def fs_list(
    root: Path,
    rel: str = "",
    *,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel or "")
    if personal_root is not None:
        assert_not_operator_state(target, personal_root)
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
            if personal_root is not None:
                try:
                    child = Path(ent.path).resolve()
                except OSError:
                    child = Path(ent.path)
                if is_under_operator_state(child, personal_root):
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
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    """One-shot BFS listing for desktop @ / RSB (avoids N× fs_list RTT).

    Returns flattened ``items`` with ``type`` ``file``|``dir`` and posix
    ``relPath``. Dot dirs/files are skipped except ``.claude``.
    """
    start = resolve_under(root, rel or "")
    if personal_root is not None:
        assert_not_operator_state(start, personal_root)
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
            if personal_root is not None:
                try:
                    child_abs_check = Path(ent.path).resolve()
                except OSError:
                    child_abs_check = Path(ent.path)
                if is_under_operator_state(child_abs_check, personal_root):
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
        ".claude/plugins",
        ".agents",
        ".agents/skills",
    ):
        p = home / rel
        if not p.exists():
            p.mkdir(parents=True, exist_ok=True)
            created.append(str(p.as_posix()))
        chown_path_to_operator(p, uid=owner_uid, gid=owner_gid, mode=0o755)
    return {"home": str(home.as_posix()), "created": created}


_PACKAGE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,199}$")
_MAX_PACKAGE_BYTES = 20 * 1024 * 1024
_MAX_PACKAGE_UNCOMPRESSED = 80 * 1024 * 1024
_MAX_PACKAGE_ENTRIES = 2_000
_PLUGIN_SKIP_DIRS = frozenset({"cache", "marketplaces", "known_marketplaces"})


def parse_plugin_manifest(text: str) -> dict[str, str]:
    """Validate Claude plugin.json: object + non-empty name/description."""
    import json

    try:
        data = json.loads(text)
    except ValueError as e:
        raise FsError(f"plugin.json 不是合法 JSON：{e}", "plugin_manifest_invalid") from e
    if not isinstance(data, dict):
        raise FsError("plugin.json 必须是对象", "plugin_manifest_invalid")
    name = str(data.get("name") or "").strip()
    description = str(data.get("description") or "").strip()
    if not name or not description:
        raise FsError(
            "plugin.json 必须包含非空的 name 与 description",
            "plugin_manifest_invalid",
        )
    name = _validate_package_name(name, kind="plugin")
    return {"name": name, "description": description[:500]}


def _plugin_manifest_from_zip(blob: bytes) -> dict[str, str]:
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        names = [n.replace("\\", "/") for n in zf.namelist()]
        candidates = [
            n
            for n in names
            if n.rstrip("/").split("/")[-1].lower() == "plugin.json"
        ]
        if not candidates:
            raise FsError("package missing plugin.json", "package_manifest_missing")

        def rank(path: str) -> tuple[int, int]:
            parts = [p for p in path.split("/") if p]
            prefer = 0 if len(parts) >= 2 and parts[-2] == ".claude-plugin" else 1
            return (prefer, len(parts))

        candidates.sort(key=rank)
        chosen = candidates[0]
        try:
            text = zf.read(chosen).decode("utf-8")
        except UnicodeDecodeError as e:
            raise FsError("plugin.json 必须是 UTF-8", "plugin_manifest_invalid") from e
        parsed = parse_plugin_manifest(text)
        parts = [p for p in chosen.split("/") if p]
        if len(parts) >= 2 and parts[-2] == ".claude-plugin":
            folder = parts[-3] if len(parts) >= 3 else ""
        else:
            folder = parts[-2] if len(parts) >= 2 else ""
        if folder and folder.lower() != parsed["name"].lower():
            raise FsError(
                f"plugin.json name {parsed['name']!r} 与目录名 {folder!r} 不一致",
                "plugin_name_mismatch",
            )
        return parsed


def _validate_package_name(name: str, *, kind: str) -> str:
    n = (name or "").strip().lower()
    if not _PACKAGE_NAME_RE.match(n):
        raise FsError(
            f"{kind} name must match ^[a-z0-9][a-z0-9._-]{{0,199}}$",
            f"{kind}_name_invalid",
        )
    return n


def _decode_archive_bytes(archive: bytes | str) -> bytes:
    if isinstance(archive, (bytes, bytearray)):
        blob = bytes(archive)
    elif isinstance(archive, str):
        import base64

        raw = archive.strip()
        if raw.startswith("data:") and "," in raw:
            raw = raw.split(",", 1)[1]
        try:
            blob = base64.b64decode(raw, validate=False)
        except Exception as e:
            raise FsError("invalid archive_base64", "package_archive_invalid") from e
    else:
        raise FsError("archive required", "package_archive_required")
    if not blob:
        raise FsError("archive empty", "package_archive_empty")
    if len(blob) > _MAX_PACKAGE_BYTES:
        raise FsError(
            f"archive too large ({len(blob)} > {_MAX_PACKAGE_BYTES})",
            "package_too_large",
        )
    return blob


def _zip_package_root(names: list[str], marker_files: tuple[str, ...]) -> str:
    """Return the common directory prefix that contains a marker file, or ''."""
    markers_lower = {m.lower() for m in marker_files}
    hits: list[str] = []
    for raw in names:
        name = raw.replace("\\", "/").strip("/")
        if not name or name.endswith("/"):
            continue
        base = name.rsplit("/", 1)[-1].lower()
        if base not in markers_lower:
            continue
        parent = name[: -len(base)].rstrip("/")
        # plugin.json 常在 <pkg>/.claude-plugin/ 下；包根是上一级。
        parts = [p for p in parent.split("/") if p]
        if parts and parts[-1] in (".claude-plugin", ".claude"):
            parts = parts[:-1]
        hits.append("/".join(parts))
    if not hits:
        raise FsError("package missing required manifest", "package_manifest_missing")
    # Prefer the shallowest marker.
    hits.sort(key=lambda p: (p.count("/"), len(p)))
    return hits[0]


def _extract_zip_package(
    blob: bytes,
    dest_dir: Path,
    *,
    marker_files: tuple[str, ...],
    owner_uid: int | None,
    owner_gid: int | None,
) -> list[str]:
    dest_dir = dest_dir.resolve()
    dest_dir.mkdir(parents=True, exist_ok=True)
    written: list[str] = []
    uncompressed = 0
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            infos = zf.infolist()
            if len(infos) > _MAX_PACKAGE_ENTRIES:
                raise FsError("archive has too many entries", "package_too_many_entries")
            names = [i.filename for i in infos]
            root_prefix = _zip_package_root(names, marker_files)
            root_prefix = root_prefix.strip("/")
            for info in infos:
                raw_name = info.filename.replace("\\", "/")
                if not raw_name or raw_name == "/":
                    continue
                if raw_name.startswith("/") or ":" in raw_name.split("/")[0]:
                    raise FsError("archive contains absolute path", "fs_archive_traversal")
                is_dir = info.is_dir() or raw_name.endswith("/")
                name = raw_name.strip("/")
                if not name:
                    continue
                if root_prefix:
                    if name == root_prefix:
                        continue
                    prefix = root_prefix + "/"
                    if not name.startswith(prefix):
                        continue
                    name = name[len(prefix) :]
                if not name:
                    continue
                parts = PurePosixPath(name).parts
                if any(p in ("..", "") for p in parts):
                    raise FsError("archive contains traversal path", "fs_archive_traversal")
                if stat.S_ISLNK(info.external_attr >> 16):
                    raise FsError("archive symlinks are not allowed", "fs_archive_symlink")
                out_path = (dest_dir / name).resolve()
                try:
                    out_path.relative_to(dest_dir)
                except ValueError as e:
                    raise FsError("archive entry escapes dest", "fs_archive_traversal") from e
                if is_dir:
                    out_path.mkdir(parents=True, exist_ok=True)
                    chown_path_to_operator(out_path, uid=owner_uid, gid=owner_gid, mode=0o755)
                    continue
                uncompressed += max(int(info.file_size), 0)
                if uncompressed > _MAX_PACKAGE_UNCOMPRESSED:
                    raise FsError("uncompressed archive too large", "package_too_large")
                out_path.parent.mkdir(parents=True, exist_ok=True)
                chown_path_to_operator(out_path.parent, uid=owner_uid, gid=owner_gid, mode=0o755)
                with zf.open(info) as src, open(out_path, "wb") as dst:
                    while True:
                        chunk = src.read(1024 * 1024)
                        if not chunk:
                            break
                        dst.write(chunk)
                chown_path_to_operator(out_path, uid=owner_uid, gid=owner_gid, mode=0o644)
                written.append(name)
    except zipfile.BadZipFile as e:
        raise FsError("invalid zip archive", "fs_archive_invalid") from e
    if not written:
        raise FsError("archive produced no files", "package_empty")
    return written


def _replace_dir(dest_dir: Path, *, overwrite: bool) -> None:
    if dest_dir.exists():
        if not overwrite:
            raise FsError(f"already exists: {dest_dir.name}", "package_exists")
        if dest_dir.is_dir():
            shutil.rmtree(dest_dir)
        else:
            dest_dir.unlink()


def install_claude_skill_package(
    *,
    archive: bytes | str,
    name: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    overwrite: bool = False,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Install a zip skill package into operator personal ``~/.claude/skills/<name>/``."""
    blob = _decode_archive_bytes(archive)
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    ensure_claude_skill_dirs(
        personal_root=personal_root,
        home_dir=home,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    # Peek SKILL.md for name when caller omitted it.
    skill_name = (name or "").strip()
    if not skill_name:
        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            root = _zip_package_root(zf.namelist(), ("SKILL.md", "skill.md"))
            md_rel = f"{root}/SKILL.md" if root else "SKILL.md"
            alt = f"{root}/skill.md" if root else "skill.md"
            md_name = md_rel if md_rel in zf.namelist() else alt
            try:
                text = zf.read(md_name).decode("utf-8", errors="replace")
            except KeyError as e:
                raise FsError("SKILL.md not found in archive", "package_manifest_missing") from e
            skill_name = _parse_skill_frontmatter_name(text) or (root.rsplit("/", 1)[-1] if root else "")
    skill_name = _validate_skill_name(skill_name)
    dest = home / ".claude" / "skills" / skill_name
    _replace_dir(dest, overwrite=overwrite)
    files = _extract_zip_package(
        blob,
        dest,
        marker_files=("SKILL.md", "skill.md"),
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    # Keep list_claude_skills dual-layout in sync.
    agents_dest = home / ".agents" / "skills" / skill_name
    try:
        if agents_dest.exists() or agents_dest.is_symlink():
            if agents_dest.is_symlink() or agents_dest.is_file():
                agents_dest.unlink()
            elif agents_dest.is_dir() and overwrite:
                shutil.rmtree(agents_dest)
        if not agents_dest.exists():
            agents_dest.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(dest, agents_dest, target_is_directory=True)
            chown_path_to_operator(agents_dest, uid=owner_uid, gid=owner_gid)
    except OSError:
        pass
    return {
        "name": skill_name,
        "scope": "user",
        "kind": "skill",
        "path": str((dest / "SKILL.md").as_posix()),
        "files": files,
        "installed": True,
        "overwrite": bool(overwrite),
    }


def uninstall_claude_skill(
    *,
    name: str,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
) -> dict[str, Any]:
    skill_name = _validate_skill_name(name)
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    dests = [
        home / ".claude" / "skills" / skill_name,
        home / ".agents" / "skills" / skill_name,
    ]
    removed: list[str] = []
    for dest in dests:
        if not dest.exists() and not dest.is_symlink():
            continue
        if dest.is_symlink() or dest.is_file():
            dest.unlink()
        else:
            shutil.rmtree(dest)
        removed.append(str(dest.as_posix()))
    if not removed:
        raise FsError(f"skill not found: {skill_name}", "skill_not_found")
    return {"name": skill_name, "removed": removed, "uninstalled": True}


def list_claude_plugins(
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
) -> dict[str, Any]:
    """List Claude-native plugins under operator ``$HOME/.claude/plugins``.

    Official ``claude plugin install`` writes ``installed_plugins.json`` + cache
    dirs (not a top-level folder). Manual zip install still lands as a sibling
    directory. Merge both.
    """
    import json

    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        return {"plugins": []}
    root = home / ".claude" / "plugins"
    if not root.is_dir():
        return {"plugins": []}
    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    ledger = root / "installed_plugins.json"
    if ledger.is_file():
        try:
            data = json.loads(ledger.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            data = {}
        plugins = data.get("plugins") if isinstance(data, dict) else None
        if isinstance(plugins, dict):
            for key, recs in plugins.items():
                name = str(key).strip()
                if not name or name in seen:
                    continue
                rec = recs[0] if isinstance(recs, list) and recs else {}
                if not isinstance(rec, dict):
                    rec = {}
                install_path = str(rec.get("installPath") or "").strip()
                description = None
                manifest = None
                if install_path:
                    for candidate in (
                        Path(install_path) / ".claude-plugin" / "plugin.json",
                        Path(install_path) / "plugin.json",
                    ):
                        if candidate.is_file():
                            manifest = candidate
                            try:
                                md = json.loads(candidate.read_text(encoding="utf-8", errors="replace"))
                                if isinstance(md, dict):
                                    description = str(md.get("description") or "")[:300] or None
                            except (OSError, ValueError):
                                pass
                            break
                seen.add(name)
                items.append(
                    {
                        "name": name,
                        "description": description,
                        "scope": str(rec.get("scope") or "user"),
                        "kind": "plugin",
                        "path": install_path or None,
                        "manifest": str(manifest.as_posix()) if manifest else None,
                        "version": str(rec.get("version") or "") or None,
                        "source": "claude-cli",
                    }
                )

    try:
        names = sorted(os.listdir(root), key=lambda n: n.lower())
    except OSError:
        return {"plugins": items, "default_scope": "user"}
    for name in names:
        if name.startswith(".") or name in _PLUGIN_SKIP_DIRS or name in seen:
            continue
        sub = root / name
        if not sub.is_dir():
            continue
        seen.add(name)
        manifest = None
        for candidate in (
            sub / ".claude-plugin" / "plugin.json",
            sub / "plugin.json",
            sub / ".claude-plugin" / "marketplace.json",
        ):
            if candidate.is_file():
                manifest = candidate
                break
        description = None
        if manifest is not None:
            try:
                import json

                data = json.loads(manifest.read_text(encoding="utf-8", errors="replace"))
                if isinstance(data, dict):
                    description = str(data.get("description") or data.get("name") or "")[:300] or None
            except (OSError, ValueError):
                description = None
        items.append(
            {
                "name": name,
                "description": description,
                "scope": "user",
                "kind": "plugin",
                "path": str(sub.as_posix()),
                "manifest": str(manifest.as_posix()) if manifest else None,
            }
        )
    return {"plugins": items, "default_scope": "user"}


def install_claude_plugin_package(
    *,
    archive: bytes | str,
    name: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    overwrite: bool = False,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Install a Claude-native plugin zip into ``$HOME/.claude/plugins/<name>/``."""
    blob = _decode_archive_bytes(archive)
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    ensure_claude_skill_dirs(
        personal_root=personal_root,
        home_dir=home,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    parsed = _plugin_manifest_from_zip(blob)
    plugin_name = parsed["name"]
    override = (name or "").strip()
    if override:
        override = _validate_package_name(override, kind="plugin")
        if override != plugin_name:
            raise FsError(
                f"name 参数 {override!r} 与 plugin.json name {plugin_name!r} 不一致",
                "plugin_name_mismatch",
            )
    dest = home / ".claude" / "plugins" / plugin_name
    _replace_dir(dest, overwrite=overwrite)
    files = _extract_zip_package(
        blob,
        dest,
        marker_files=("plugin.json",),
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    return {
        "name": plugin_name,
        "description": parsed["description"],
        "scope": "user",
        "kind": "plugin",
        "path": str(dest.as_posix()),
        "files": files,
        "installed": True,
        "overwrite": bool(overwrite),
    }


def uninstall_claude_plugin(
    *,
    name: str,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
) -> dict[str, Any]:
    plugin_name = _validate_package_name(name, kind="plugin")
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    dest = home / ".claude" / "plugins" / plugin_name
    if plugin_name in _PLUGIN_SKIP_DIRS:
        raise FsError("refusing to remove reserved plugin dir", "plugin_name_invalid")
    if not dest.exists() and not dest.is_symlink():
        raise FsError(f"plugin not found: {plugin_name}", "plugin_not_found")
    if dest.is_symlink() or dest.is_file():
        dest.unlink()
    else:
        shutil.rmtree(dest)
    return {"name": plugin_name, "removed": [str(dest.as_posix())], "uninstalled": True}


_PERSONAL_SKILL_PREFIXES = (
    ".claude/skills/",
    ".claude/commands/",
    ".agents/skills/",
)


def _resolve_personal_skill_path(
    raw_path: str,
    *,
    personal_root: Path | None,
    home_dir: Path | None,
) -> Path:
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    home_r = home.resolve()
    text = (raw_path or "").replace("\\", "/").strip()
    if not text:
        raise FsError("path required", "fs_path_invalid")
    if text.startswith("/"):
        target = Path(text)
    else:
        target = home / text.lstrip("./")
    try:
        target = target.resolve()
        rel = target.relative_to(home_r).as_posix()
    except (OSError, ValueError) as e:
        raise FsError("path outside operator home", "fs_path_escape") from e
    if rel.startswith("../") or rel == "..":
        raise FsError("path outside operator home", "fs_path_escape")
    allowed = any(rel == p.rstrip("/") or rel.startswith(p) for p in _PERSONAL_SKILL_PREFIXES)
    if not allowed:
        raise FsError("path is not a personal skill/command", "skill_path_denied")
    return target


def read_personal_skill_file(
    raw_path: str,
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    max_bytes: int = 2 * 1024 * 1024,
    strip_frontmatter: bool = False,
) -> dict[str, Any]:
    target = _resolve_personal_skill_path(
        raw_path, personal_root=personal_root, home_dir=home_dir
    )
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    _reject_special_file(target, op="read")
    if not target.is_file():
        raise FsError("not a file", "fs_not_file")
    size = target.stat().st_size
    if size > max_bytes:
        raise FsError(f"file too large ({size} > {max_bytes})", "fs_too_large")
    text = target.read_text(encoding="utf-8", errors="replace")
    if strip_frontmatter:
        raw = text.lstrip("\ufeff")
        if raw.startswith("---"):
            lines = raw.splitlines()
            end_idx = None
            for i in range(1, len(lines)):
                if lines[i].strip() == "---":
                    end_idx = i
                    break
            if end_idx is not None:
                text = "\n".join(lines[end_idx + 1 :]).lstrip("\n")
    return {
        "path": str(target.as_posix()),
        "size": size,
        "content": text,
    }


def list_personal_skill_dir(
    raw_path: str,
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
) -> dict[str, Any]:
    target = _resolve_personal_skill_path(
        raw_path, personal_root=personal_root, home_dir=home_dir
    )
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    if not target.is_dir():
        raise FsError("not a directory", "fs_not_dir")
    entries: list[dict[str, Any]] = []
    try:
        names = sorted(os.listdir(target), key=lambda n: n.lower())
    except OSError as e:
        raise FsError("cannot list directory", "fs_error") from e
    for name in names:
        if name.startswith("."):
            continue
        p = target / name
        kind = "dir" if p.is_dir() else "file"
        entries.append({"name": name, "kind": kind})
    entries.sort(key=lambda e: (0 if e["kind"] == "dir" else 1, str(e["name"]).lower()))
    return {"path": str(target.as_posix()), "entries": entries}


def write_personal_skill_file(
    raw_path: str,
    content: str,
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    target = _resolve_personal_skill_path(
        raw_path, personal_root=personal_root, home_dir=home_dir
    )
    if not target.exists() or not target.is_file():
        raise FsError("can only overwrite an existing skill file", "fs_not_file")
    _reject_special_file(target, op="write")
    data = content.encode("utf-8")
    target.write_bytes(data)
    chown_path_to_operator(target, uid=owner_uid, gid=owner_gid, mode=0o644)
    return {"path": str(target.as_posix()), "size": len(data), "written": True}


def fs_read(
    root: Path,
    rel: str,
    *,
    max_bytes: int = 2 * 1024 * 1024,
    as_text: bool = True,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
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
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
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
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    """Write raw bytes (binary upload path)."""
    target = resolve_under(root, rel, personal_root=personal_root)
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
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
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


def fs_rename(
    root: Path,
    from_rel: str,
    to_rel: str,
    *,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    """Rename or move one workspace entry without overwriting another entry."""
    source = resolve_under(root, from_rel, personal_root=personal_root)
    target = resolve_under(root, to_rel, personal_root=personal_root)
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


def fs_delete(
    root: Path,
    rel: str,
    *,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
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
