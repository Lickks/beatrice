"""Unit tests for workspace Claude skill/command listing."""

from __future__ import annotations

from pathlib import Path

from awb_server.fs import list_claude_skills


def test_list_claude_skills_project_scope(tmp_path: Path) -> None:
    skills = tmp_path / ".claude" / "skills" / "demo-skill"
    skills.mkdir(parents=True)
    (skills / "SKILL.md").write_text(
        "---\ndescription: Demo skill for tests\n---\n\n# Demo\n",
        encoding="utf-8",
    )
    commands = tmp_path / ".claude" / "commands"
    commands.mkdir(parents=True)
    (commands / "hello.md").write_text(
        "---\ndescription: Hello command\n---\n\nSay hi\n",
        encoding="utf-8",
    )
    # noise
    (tmp_path / ".claude" / "skills" / "empty").mkdir(parents=True)
    (tmp_path / "README.md").write_text("x", encoding="utf-8")

    res = list_claude_skills(tmp_path)
    names = {s["name"]: s for s in res["skills"]}
    assert "demo-skill" in names
    assert names["demo-skill"]["source"] == "skill"
    assert names["demo-skill"]["scope"] == "project"
    assert "Demo skill" in (names["demo-skill"].get("description") or "")
    assert "hello" in names
    assert names["hello"]["source"] == "user"
    assert names["hello"]["kind"] == "command"


def test_list_claude_skills_empty_workspace(tmp_path: Path) -> None:
    res = list_claude_skills(tmp_path)
    assert res["skills"] == []
    assert res["commands"] == []
