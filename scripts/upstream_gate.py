#!/usr/bin/env python3
"""Cindy 上游接入的落点闸门。判据是 docs/guides/上游拒收清单.txt。

  入口(挑之前,对候选上游 commit 分档):
      scripts/upstream_gate.py check <sha> [<sha>...]
      git log --format=%h 764d0b942..upstream/main | xargs scripts/upstream_gate.py check

  出口(接完之后,扫已接入的 diff;命中 reject 退出码 1):
      scripts/upstream_gate.py diff Beatrice..HEAD

check 恒返回 0 —— 它是分档工具,不是门禁。真正的门禁是 diff。
"""

from __future__ import annotations

import fnmatch
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RULES = ROOT / "docs" / "guides" / "上游拒收清单.txt"


def load_rules() -> dict[str, list[str]]:
    sections: dict[str, list[str]] = {"reject": [], "warn": [], "content-warn": []}
    current = None
    for line in RULES.read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            current = line[1:-1]
            if current not in sections:
                sys.exit(f"未知的小节 [{current}]:{RULES}")
            continue
        if current is None:
            sys.exit(f"清单里有不属于任何小节的行:{line}")
        sections[current].append(line)
    return sections


def git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout


def normalize(path: str) -> str:
    """本仓路径脱掉 client/ 前缀,与上游相对路径对齐。"""
    return path[len("client/"):] if path.startswith("client/") else path


def diff_args(sha: str) -> list[str]:
    """merge commit 上 git show 默认不出 diff(手册坑),显式对 ^1 取差。"""
    parents = git("rev-list", "--parents", "-n", "1", sha).split()[1:]
    return [f"{sha}^1", sha] if len(parents) > 1 else [f"{sha}^", sha]


def scan(dargs: list[str], rules: dict[str, list[str]]) -> tuple[list, list, int]:
    files = [normalize(f) for f in git("diff", "--name-only", *dargs).splitlines() if f]
    rejects = [
        (f, p) for f in files for p in rules["reject"] if fnmatch.fnmatch(f, p)
    ]
    warns = [(f, p) for f in files for p in rules["warn"] if fnmatch.fnmatch(f, p)]

    if rules["content-warn"]:
        pat = re.compile("|".join(re.escape(s) for s in rules["content-warn"]))
        added = [
            ln[1:]
            for ln in git("diff", "-U0", *dargs).splitlines()
            if ln.startswith("+") and not ln.startswith("+++")
        ]
        for hit in sorted({m.group(0) for ln in added for m in [pat.search(ln)] if m}):
            warns.append(("(新增行)", hit))
    return rejects, warns, len(files)


def show(hits: list[tuple[str, str]], label: str, limit: int = 5) -> None:
    for f, p in hits[:limit]:
        print(f"    {label} {f}  ← {p}")
    if len(hits) > limit:
        print(f"    {label} …… 另有 {len(hits) - limit} 条")


def main(argv: list[str]) -> int:
    if len(argv) < 2 or argv[0] not in ("check", "diff"):
        print(__doc__)
        return 2
    mode, targets, rules = argv[0], argv[1:], load_rules()

    if mode == "diff":
        rejects, warns, total = scan(targets[0].split(".."), rules)
        print(f"==> 扫描 {targets[0]}:{total} 个文件")
        show(warns, "WARN")
        show(rejects, "REJECT", limit=50)
        if rejects:
            print(f"\n拒收落点 {len(rejects)} 处 —— 这批接进了产品模式下不执行的代码。")
            return 1
        print("落点干净。" + ("(有 WARN,按手册人工确认)" if warns else ""))
        return 0

    tally = {"REJECT": 0, "WARN": 0, "REVIEW": 0}
    for sha in targets:
        rejects, warns, total = scan(diff_args(sha), rules)
        subject = git("log", "-1", "--format=%s", sha).strip()
        verdict = "REJECT" if rejects else ("WARN" if warns else "REVIEW")
        tally[verdict] += 1
        print(f"{verdict:7} {sha[:9]}  ({total} 文件)  {subject}")
        show(rejects or warns, "·")
    print(f"\n合计:D 档 {tally['REJECT']} / 待人工确认 {tally['WARN']} / "
          f"需读 diff {tally['REVIEW']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
