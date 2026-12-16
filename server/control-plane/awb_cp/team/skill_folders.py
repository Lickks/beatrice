"""Space-owned folders organize skills independently of their execution and version history."""

from collections.abc import Iterator
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import TeamConflict, TeamError, TeamNotFound, new_id, publish

FOLDER_NAME_MAX = 128


def lock_space(session: Session, space_id: str) -> None:
    # Serialize edits to the tree and skill placements, including empty-folder deletion.
    session.scalar(select(tm.TeamSpace.id).where(tm.TeamSpace.id == space_id).with_for_update())


def folders(session: Session, space_id: str, *, locked: bool = False) -> dict[str, tm.TeamSkillFolder]:
    query = select(tm.TeamSkillFolder).where(tm.TeamSkillFolder.space_id == space_id)
    if locked:
        query = query.with_for_update().execution_options(populate_existing=True)
    return {row.id: row for row in session.scalars(query)}


def view(row: tm.TeamSkillFolder) -> dict[str, Any]:
    return {"id": row.id, "name": row.name, "parent_id": row.parent_id}


def get(tree: dict[str, tm.TeamSkillFolder], folder_id: Any) -> tm.TeamSkillFolder | None:
    if folder_id is None:
        return None
    if not isinstance(folder_id, str) or not 0 < len(folder_id) <= 64:
        raise TeamError("folder_id must be a folder ID or null", "team_skill_folder_invalid")
    if folder_id not in tree:
        raise TeamNotFound("skill folder not found in this space", "team_skill_folder_not_found")
    return tree[folder_id]


def validate_placement(session: Session, space_id: str, folder_id: Any) -> None:
    if folder_id is not None:
        lock_space(session, space_id)
        get(folders(session, space_id, locked=True), folder_id)


def _name(value: Any) -> str:
    name = value.strip() if isinstance(value, str) else ""
    if (not name or len(name) > FOLDER_NAME_MAX or name in {".", ".."} or any(
        char in "/\\" or ord(char) < 32 for char in name
    )):
        raise TeamError(f"folder name must be 1–{FOLDER_NAME_MAX} characters without slashes or control characters",
                        "team_skill_folder_invalid")
    return name


def _sibling(tree: dict[str, tm.TeamSkillFolder], parent_id: str | None, name: str,
             *, exclude: str | None = None) -> tm.TeamSkillFolder | None:
    return next((row for row in tree.values() if row.id != exclude and row.parent_id == parent_id
                 and row.name.casefold() == name.casefold()), None)


def _create(session: Session, tree: dict[str, tm.TeamSkillFolder], space_id: str, parent_id: str | None,
            name: str) -> tm.TeamSkillFolder:
    row = tm.TeamSkillFolder(id=new_id("tsf"), space_id=space_id, parent_id=parent_id, name=name)
    session.add(row)
    tree[row.id] = row
    return row


def _ancestors(tree: dict[str, tm.TeamSkillFolder], folder_id: str | None) -> Iterator[tm.TeamSkillFolder]:
    while folder_id is not None:
        row = tree[folder_id]
        yield row
        folder_id = row.parent_id


def path(tree: dict[str, tm.TeamSkillFolder], folder_id: str | None) -> list[str]:
    return [row.name for row in reversed(list(_ancestors(tree, folder_id)))]


def save(session: Session, tree: dict[str, tm.TeamSkillFolder], space_id: str, *,
         name: Any, parent_id: Any, row: tm.TeamSkillFolder | None = None) -> tm.TeamSkillFolder:
    name = _name(name)
    get(tree, parent_id)
    if row is not None and any(parent.id == row.id for parent in _ancestors(tree, parent_id)):
        raise TeamError("a folder cannot contain itself", "team_skill_folder_cycle")
    if _sibling(tree, parent_id, name, exclude=row.id if row else None):
        raise TeamConflict("a sibling folder already has this name", "team_skill_folder_name_taken")
    if row is None:
        return _create(session, tree, space_id, parent_id, name)
    row.name, row.parent_id = name, parent_id
    return row


def ensure_path(session: Session, tree: dict[str, tm.TeamSkillFolder], space_id: str, names: list[str],
                made: list[str]) -> str | None:
    parent_id = None
    for name in names:
        row = _sibling(tree, parent_id, name)
        if row is None:
            row = _create(session, tree, space_id, parent_id, name)
            made.append(row.id)
        parent_id = row.id
    return parent_id


def remove_empty(session: Session, tree: dict[str, tm.TeamSkillFolder], row: tm.TeamSkillFolder) -> bool:
    if any(child.parent_id == row.id for child in tree.values()):
        return False
    occupied = session.scalar(select(tm.TeamSkill.id).where(tm.TeamSkill.space_id == row.space_id,
                              tm.TeamSkill.folder_id == row.id).limit(1).with_for_update())
    if occupied is not None:
        return False
    session.delete(row)
    del tree[row.id]
    return True


def delete_empty(session: Session, tree: dict[str, tm.TeamSkillFolder], row: tm.TeamSkillFolder) -> None:
    if not remove_empty(session, tree, row):
        raise TeamConflict("move the skills and subfolders out before deleting", "team_skill_folder_not_empty")


def changed(session: Session, space_id: str, actor_type: str, actor_id: str) -> None:
    publish(session, "skill:folders_changed", {}, space_id=space_id, actor_type=actor_type, actor_id=actor_id)
