"""Serialize Git operations that can grow a shared object store, and close landed task worktrees."""

import argparse
import fcntl
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys


GIB = 1024**3
MIN_FREE_GIB = 5
GIT = ["git", "-c", "maintenance.auto=false", "-c", "gc.auto=0"]


def git_output(*args):
    return subprocess.check_output(GIT + list(args), text=True).strip()


def report_packs(common):
    packs = []
    for path in (common / "objects" / "pack").glob("tmp_pack_*"):
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISREG(info.st_mode):
            packs.append(info.st_blocks * 512)
    print(f"{common}: {len(packs)} Git 临时包，占 {sum(packs) / GIB:.2f} GiB。", file=sys.stderr)


def run_heavy(common, args, lock_fd):
    free = shutil.disk_usage(common / "objects").free
    if free < MIN_FREE_GIB * GIB:
        report_packs(common)
        raise ValueError(f"Git 对象库所在磁盘仅剩 {free / GIB:.2f} GiB，至少需要 {MIN_FREE_GIB} GiB 再继续。")
    # Git inherits the lock so the next operation still waits if this wrapper exits first.
    try:
        result = subprocess.run(GIT + args, pass_fds=(lock_fd,))
    except KeyboardInterrupt:
        report_packs(common)
        return 130
    if result.returncode:
        report_packs(common)
    return result.returncode


def finish(name, root, common, lock_fd):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name):
        raise ValueError("请输入 .task-worktrees 下的任务目录名。")
    if root != Path(git_output("rev-parse", "--show-toplevel")).resolve():
        raise ValueError("请在主检出根目录执行 finish。")
    task_parent = root / ".task-worktrees"
    target = task_parent / name
    if task_parent.is_symlink() or target.is_symlink() or not target.is_dir():
        raise ValueError(f"找不到普通任务工位目录：{target}")
    branch = f"task/{name}"
    if Path(git_output("-C", str(target), "rev-parse", "--path-format=absolute", "--git-common-dir")).resolve() != common:
        raise ValueError(f"{target} 属于其他 Git 仓库。")
    if git_output("-C", str(target), "symbolic-ref", "--short", "HEAD") != branch:
        raise ValueError(f"{target} 当前检出的分支不是 {branch}。")
    for base in ("refs/heads/Beatrice", "refs/remotes/origin/Beatrice"):
        if subprocess.run(GIT + ["merge-base", "--is-ancestor", branch, base]).returncode:
            raise ValueError(f"{branch} 尚未合入 {base}，请先确认合入并推送。")
    # Git's non-forced removal protects working changes, untracked files and locked worktrees.
    subprocess.run(GIT + ["worktree", "remove", "--", str(target)], check=True, pass_fds=(lock_fd,))
    subprocess.run(GIT + ["branch", "-d", "--", branch], check=True, pass_fds=(lock_fd,))
    print(f"已回收 {target}。")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("git", help="持当前 Git 对象库的锁运行 Git 命令").add_argument("git_args", nargs=argparse.REMAINDER)
    sub.add_parser("finish", help="回收已合入并推送的任务工位").add_argument("name")
    sub.add_parser("report", help="报告当前 Git 临时包的磁盘占用")
    args = parser.parse_args()
    if args.action == "git":
        if args.git_args[:1] == ["--"]:
            del args.git_args[0]
        if not args.git_args:
            parser.error("git 后需要提供 Git 命令")
    common = Path(git_output("rev-parse", "--path-format=absolute", "--git-common-dir")).resolve()
    if args.action == "report":
        report_packs(common)
        return 0
    with (common / "beatrice-workspace.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.action == "git":
            return run_heavy(common, args.git_args, lock.fileno())
        return finish(args.name, common.parent, common, lock.fileno())


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        sys.exit(str(error))
