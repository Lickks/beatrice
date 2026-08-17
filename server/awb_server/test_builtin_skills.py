from __future__ import annotations

from pathlib import Path

from awb_server.builtin_skills import FEEDBACK_SKILL_NAME, seed_operator_builtin_skills
from awb_server.store import Operator


def test_seed_feedback_skill(tmp_path: Path) -> None:
    home = tmp_path / "home"
    op = Operator(
        id="op-1",
        name="alice",
        display_name="Alice",
        personal_root=str(tmp_path),
        created_at="2026-01-01T00:00:00Z",
        home_dir=str(home),
    )
    out = seed_operator_builtin_skills(op)
    assert out["ok"] is True
    skill = home / ".claude" / "skills" / FEEDBACK_SKILL_NAME / "SKILL.md"
    assert skill.is_file()
    text = skill.read_text(encoding="utf-8")
    assert "beatrice_helper" in text
    assert "submit_feedback" in text
    assert "cindy_helper" in text
