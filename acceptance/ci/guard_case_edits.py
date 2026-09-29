#!/usr/bin/env python3
"""同一次 push 里既改产品代码、又改动（不是新增）已有用例，就拦下等用户确认。

只新增用例行、新增用例文件或往已有文件里追加内容都放行；删行、改行才算动了已有用例。
用户确认的方式：在 GitLab 上对同一提交手动 Run pipeline，带变量 ACC_CASES_APPROVED=1。
"""

from __future__ import annotations

import os
import subprocess
import sys

ZERO = "0" * 40


def git(*args: str) -> str:
    # quotepath=off：用例清单是中文文件名，默认会被引号包起来，判不出它在 acceptance/ 下。
    return subprocess.run(
        ["git", "-c", "core.quotepath=off", *args], check=True, capture_output=True, text=True
    ).stdout


def base() -> str:
    before = os.environ.get("CI_COMMIT_BEFORE_SHA", ZERO)
    if before != ZERO:
        git("fetch", "-q", "--depth=1", "origin", before)
        return before
    # 新分支第一次 push：和 Beatrice 的分叉点比
    git("fetch", "-q", "origin", "Beatrice")
    return git("merge-base", "FETCH_HEAD", "HEAD").strip()


def main() -> int:
    if os.environ.get("ACC_CASES_APPROVED") == "1":
        print("用户已确认本次用例变更")
        return 0
    b = base()
    changed = [line.split("\t") for line in git("diff", "--name-status", b, "HEAD").splitlines()]
    product = [p[-1] for p in changed if not p[-1].startswith("acceptance/")]
    touched: list[str] = []
    for status, *paths in changed:
        path = paths[-1]
        if not path.startswith("acceptance/") or status == "A":
            continue
        if status[0] in "DR":
            touched.append(path)
            continue
        diff = git("diff", "--unified=0", b, "HEAD", "--", path)
        if any(l.startswith("-") and not l.startswith("---") for l in diff.splitlines()):
            touched.append(path)
    if product and touched:
        print("本次 push 同时改了产品代码和已有用例，需要用户确认：", file=sys.stderr)
        for p in touched:
            print(f"  改动的已有用例: {p}", file=sys.stderr)
        print("确认方式：GitLab → Build → Pipelines → Run pipeline，选本分支，加变量 ACC_CASES_APPROVED=1", file=sys.stderr)
        return 1
    print(f"产品改动 {len(product)} 个文件，改动已有用例 {len(touched)} 个文件，放行")
    return 0


if __name__ == "__main__":
    sys.exit(main())
