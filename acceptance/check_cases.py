#!/usr/bin/env python3
"""用例清单里的每个编号都要在代码里有用例（档位写「—」的是清单里写明了走不了端到端的，不要求），
代码里的编号也都要在清单里；清单里同一个编号不能出现两次。"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).parent
ID = r"[A-Z]-\d{2,}"


def listed() -> list[str]:
    text = (ROOT / "用例清单.md").read_text(encoding="utf-8")
    return re.findall(rf"^\| ({ID}) \|", text, flags=re.M)


def without_e2e() -> set[str]:
    text = (ROOT / "用例清单.md").read_text(encoding="utf-8")
    return set(re.findall(rf"^\| ({ID}) \|.*\| — \|$", text, flags=re.M))


def coded() -> set[str]:
    found: set[str] = set()
    for path in ROOT.rglob("*"):
        if path.suffix in {".py", ".ts", ".mjs"} and "node_modules" not in path.parts:
            found |= set(re.findall(rf"""case\(\s*["']({ID})["']""", path.read_text(encoding="utf-8")))
    return found


def main() -> int:
    rows = listed()
    # 并行会话各自从自己那份清单取「下一个空号」，合回后可能撞号
    dup = sorted({i for i in rows if rows.count(i) > 1})
    for i in dup:
        print(f"清单里编号重复: {i}（rebase 后改成下一个空号）")
    want, have = set(rows), coded()
    missing, extra = sorted(want - have - without_e2e()), sorted(have - want)
    for i in missing:
        print(f"清单里有、代码里没有: {i}")
    for i in extra:
        print(f"代码里有、清单里没有: {i}")
    print(f"清单 {len(want)} 条，已实现 {len(want & have)} 条")
    return 1 if missing or extra or dup else 0


if __name__ == "__main__":
    sys.exit(main())
