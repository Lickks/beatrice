"""Selectors and file transport constants for Solo access to employee workspaces."""
from __future__ import annotations

from pathlib import PurePosixPath
from typing import Any


EMPLOYEE_FILE_TOOLS = frozenset({
    "employee_file_list", "employee_file_read", "employee_file_download", "employee_file_upload",
})
EMPLOYEE_FILE_HEADER = "X-Team-Employee-File"
EMPLOYEE_FILE_ENDPOINT = "/fs/employee-files"

# These entries are isolated engine paths or platform metadata, rather than public HOME files.
_PRIVATE_HOME_ENTRIES = frozenset({".ssh", ".xdt-server", ".claude", ".codex", ".agents", ".beatrice-home-migration"})


def file_scope(args: dict[str, Any], *, listing: bool = False) -> dict[str, str]:
    area = args.get("area", "workspace")
    path = args.get("path", "")
    workspace = args.get("workspace", "")
    host = args.get("ssh_host", "")
    if area not in ("workspace", "home", "ssh"):
        raise ValueError("area must be workspace, home or ssh")
    if not all(isinstance(value, str) and not any(ord(c) < 32 for c in value)
               for value in (path, workspace, host)):
        raise ValueError("file paths and workspace selectors must be strings without control characters")
    if len(path.encode("utf-8")) > 4096 or len(workspace.encode("utf-8")) > 255 or len(host.encode("utf-8")) > 255:
        raise ValueError("file path or workspace selector is too long")
    if "\\" in path or ".." in PurePosixPath(path).parts:
        raise ValueError("parent traversal and backslashes are not allowed in employee file paths")
    if area == "ssh":
        if not host or workspace or not path.startswith("/"):
            raise ValueError("use ssh_host and an absolute remote path for area=ssh")
    else:
        if host or (bool(workspace) != (area == "workspace")) or path.startswith("/"):
            raise ValueError("use a workspace name for area=workspace and a relative path")
        if area == "home" and PurePosixPath(path).parts[:1] and PurePosixPath(path).parts[0] in _PRIVATE_HOME_ENTRIES:
            raise ValueError("this directory is not part of the employee's shared HOME")
    if not listing and (not path or path in (".", "/") or path.endswith("/")):
        raise ValueError("a file path is required")
    return {"area": area, "workspace": workspace, "ssh_host": host, "path": path}


def public_home_entry(name: str) -> bool:
    return name not in _PRIVATE_HOME_ENTRIES
