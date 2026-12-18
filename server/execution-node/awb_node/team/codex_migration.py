"""Repair the absolute rollout paths in a relocated Codex home."""
from __future__ import annotations

import re
import sqlite3
from contextlib import closing
from pathlib import Path

from awb_common.fs_identity import as_operator
from awb_common.store.transfer import TransferError
from awb_node.session.codex_host import codex_home_dir


def relocate_rollout_index(operator, source_root: str | None, target_root: Path) -> None:
    if not source_root or not Path(source_root).is_absolute():
        raise TransferError("invalid source Team runtime root", "transfer_bad_manifest")
    scopes = list(target_root.iterdir())
    with as_operator(operator.unix_uid, operator.unix_gid):
        for scope in scopes:
            home = codex_home_dir(scope)
            if not home.is_dir() or home.resolve() != home:
                continue
            previous = codex_home_dir(Path(source_root) / scope.name)
            for database in home.glob("state_*.sqlite"):
                if re.fullmatch(r"state_\d+\.sqlite", database.name) is None or database.is_symlink():
                    continue
                with closing(sqlite3.connect(database)) as db, db:
                    db.execute("PRAGMA trusted_schema=OFF")
                    if not db.execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'threads'").fetchone():
                        continue
                    for directory in ("sessions", "archived_sessions"):
                        prefix = str(previous / directory) + "/"
                        replacement = str(home / directory) + "/"
                        db.execute(
                            "UPDATE threads SET rollout_path = ? || substr(rollout_path, ?) "
                            "WHERE substr(rollout_path, 1, ?) = ?",
                            (replacement, len(prefix) + 1, len(prefix), prefix),
                        )
