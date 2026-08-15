"""Run ``claude plugin`` as the operator (official marketplace install)."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .config import Settings
from .isolation import build_child_env, operator_identity, spawn_as_operator
from .store import Operator


_GITHUB_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_PLUGIN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}$")


class PluginCliError(Exception):
    def __init__(self, message: str, code: str = "plugin_cli_error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def _validate_github_repo(repo: str) -> str:
    raw = (repo or "").strip()
    raw = raw.removeprefix("https://github.com/").removeprefix("http://github.com/")
    raw = raw.removesuffix(".git").strip("/")
    if not _GITHUB_REPO_RE.match(raw):
        raise PluginCliError("marketplace 须为 owner/repo 或 GitHub URL", "plugin_marketplace_invalid")
    return raw


def _validate_plugin_id(plugin_id: str) -> str:
    raw = (plugin_id or "").strip()
    if not _PLUGIN_ID_RE.match(raw):
        raise PluginCliError("plugin id 不合法", "plugin_id_invalid")
    return raw


def run_claude_plugin(
    op: Operator,
    settings: Settings,
    argv: list[str],
    *,
    timeout: int = 180,
) -> dict[str, Any]:
    """Run ``claude plugin <argv>`` as the operator with their HOME. No shell."""
    claude = shutil.which("claude")
    if not claude:
        raise PluginCliError("claude CLI not found on server", "claude_missing")
    ident = operator_identity(op, settings)
    if ident is None:
        raise PluginCliError("operator isolation identity missing", "isolation_missing")
    home = Path(op.home_dir) if op.home_dir else Path(op.personal_root) / "home"
    env = build_child_env(settings, unix_user=ident.unix_user, home_dir=home)
    # Marketplace clone needs git/network; do not hide agent tools (need claude).
    cmd = [claude, "plugin", *argv]
    try:
        proc = spawn_as_operator(
            settings,
            op,
            cmd,
            cwd=home,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            include_agent_tools=True,
        )
    except Exception as e:
        raise PluginCliError(str(e), "plugin_cli_spawn") from e
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired as e:
        proc.kill()
        raise PluginCliError("claude plugin timed out", "plugin_cli_timeout") from e
    out = (stdout or b"").decode("utf-8", errors="replace")
    err = (stderr or b"").decode("utf-8", errors="replace")
    if proc.returncode != 0:
        raise PluginCliError(
            (err or out or f"exit {proc.returncode}").strip()[:2000],
            "plugin_cli_failed",
        )
    return {"ok": True, "stdout": out[-4000:], "stderr": err[-2000:]}


def marketplace_add(op: Operator, settings: Settings, repo: str) -> dict[str, Any]:
    source = _validate_github_repo(repo)
    try:
        return run_claude_plugin(op, settings, ["marketplace", "add", source])
    except PluginCliError as e:
        msg = (e.message or "").lower()
        if "already" in msg or "exists" in msg:
            return {"ok": True, "stdout": e.message, "already": True}
        raise


def plugin_install(op: Operator, settings: Settings, plugin_id: str) -> dict[str, Any]:
    pid = _validate_plugin_id(plugin_id)
    return run_claude_plugin(op, settings, ["install", pid])


def install_from_github(
    op: Operator,
    settings: Settings,
    repo: str,
    plugin_id: str | None = None,
) -> dict[str, Any]:
    source = _validate_github_repo(repo)
    slug = source.rsplit("/", 1)[-1]
    pid = _validate_plugin_id(plugin_id or f"{slug}@{slug}")
    added = marketplace_add(op, settings, source)
    installed = plugin_install(op, settings, pid)
    return {
        "ok": True,
        "marketplace": source,
        "plugin": pid,
        "marketplace_add": added,
        "install": installed,
    }
