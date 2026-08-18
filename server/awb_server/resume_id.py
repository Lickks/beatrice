from __future__ import annotations

from typing import Any


def is_real_claude_resume_id(resume: Any) -> bool:
    if not isinstance(resume, str):
        return False
    value = resume.strip()
    if not value:
        return False
    if value.startswith(("resume_", "awb:", "usage:")):
        return False
    return value not in {"<pending>", "pending", "new"}


def normalize_claude_resume_id(resume: Any) -> str | None:
    if not is_real_claude_resume_id(resume):
        return None
    return str(resume).strip()
