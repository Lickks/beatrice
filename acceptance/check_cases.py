#!/usr/bin/env python3
"""用例清单里的每个编号都要在代码里有用例，代码里的编号也都要在清单里。"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).parent
ID = r"[A-Z]-\d{2}"


def listed() -> set[str]:
    text = (ROOT / "用例清单.md").read_text(encoding="utf-8")
    return set(re.findall(rf"^\| ({ID}) \|", text, flags=re.M))


def coded() -> set[str]:
    found: set[str] = set()
    for path in ROOT.rglob("*"):
        if path.suffix in {".py", ".ts", ".mjs"} and "node_modules" not in path.parts:
            found |= set(re.findall(rf"""case\(\s*["']({ID})["']""", path.read_text(encoding="utf-8")))
    return found


def main() -> int:
    want, have = listed(), coded()
    missing, extra = sorted(want - have), sorted(have - want)
    for i in missing:
        print(f"清单里有、代码里没有: {i}")
    for i in extra:
        print(f"代码里有、清单里没有: {i}")
    print(f"清单 {len(want)} 条，已实现 {len(want & have)} 条")
    return 1 if missing or extra else 0


if __name__ == "__main__":
    sys.exit(main())
