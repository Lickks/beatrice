"""Skills explicitly selected in the current member-authored Markdown."""

from __future__ import annotations

import re

from awb_cp.team.mentions import code_spans

SLASH_SKILL_RE = re.compile(r"\[/((?:[^\]\\\r\n]|\\[^\r\n])+)\]\(slash://skill/([\w-]{1,64})\)", re.ASCII)


def explicit_skill_ids(content: str) -> list[str]:
    """Ignore examples in code, quoted replies, escaped links and images."""
    if "slash://skill/" not in content:
        return []
    excluded = code_spans(content)
    offset, quoted = 0, False
    for line in content.splitlines(keepends=True):
        stripped = line.strip()
        if not stripped:
            quoted = False
        elif stripped.startswith(">"):
            quoted = True
        if quoted or line.startswith(("    ", "\t")):
            excluded.append((offset, offset + len(line)))
        offset += len(line)
    selected = {}
    for match in SLASH_SKILL_RE.finditer(content):
        start = match.start()
        if any(left < match.end() and start < right for left, right in excluded):
            continue
        prefix = content[:start]
        if prefix.endswith("!") or (len(prefix) - len(prefix.rstrip("\\"))) % 2:
            continue
        selected[match[2]] = None
    return list(selected)
