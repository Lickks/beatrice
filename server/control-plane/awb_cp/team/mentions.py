"""结构化提及（Multica util/mention.go），全模块共用。

格式 ``[@名字](mention://<employee|member|squad|issue|project|all>/<id>)``（任务、项目不带 @）；纯文本 ``@名字`` 不算提及。
任务、项目提及只是链接：不通知、不触发数字员工，评论照常按「回复谁 → 讨论里有谁 → 负责人」路由（照 Multica）。
引用块里的提及由客户端转义成 ``mention&#58;//``，不会被这里匹配。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

MENTION_RE = re.compile(r"\[@?(.+?)\]\(mention://(member|employee|squad|issue|project|all)/([0-9A-Za-z_\-]+)\)")
NOTE_RE = re.compile(r"^\s*/note(\s|$)", re.IGNORECASE)


@dataclass(frozen=True)
class Mention:
    type: str
    id: str
    label: str


def parse_mentions(content: str) -> list[Mention]:
    seen: set[tuple[str, str]] = set()
    out: list[Mention] = []
    for match in MENTION_RE.finditer(content or ""):
        label, kind, ident = match.group(1), match.group(2), match.group(3)
        key = (kind, ident)
        if key in seen:
            continue
        seen.add(key)
        out.append(Mention(kind, ident, label))
    return out


def is_note(content: str) -> bool:
    """以 /note 开头（第一个词，大小写不敏感）不触发任何数字员工。"""
    return bool(NOTE_RE.match(content or ""))


def mention_markdown(kind: str, ident: str, label: str) -> str:
    return f"[@{label}](mention://{kind}/{ident})"
