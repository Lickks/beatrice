#!/usr/bin/env python3
"""Keep the actual 227 workbench locks until the matching queue ticket takes them."""

import argparse
from contextlib import ExitStack
import fcntl
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from uuid import UUID

from team_resource_queue import batch_readiness, execute, held_batch_socket, lease_locks


def reserve(db, item, *, recovering=False):
    with (db.parent / "team-lease-issuance.lock").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        return _reserve(db, item, recovering)


def _reserve(db, item, recovering):
    path = held_batch_socket(db, item["ticket"])
    if path.is_socket():
        with socket.socket(socket.AF_UNIX) as client:
            try:
                client.settimeout(2)
                client.connect(str(path))
                client.sendall(b"P")
                if client.recv(1) == b"L":
                    item["lease_generation"] = path.stat().st_mtime_ns
                    return "ready"
                return "busy"
            except (ConnectionRefusedError, FileNotFoundError):
                path.unlink(missing_ok=True)
            except (BrokenPipeError, socket.timeout):
                return "busy"

    path.parent.mkdir(mode=0o700, exist_ok=True)
    with ExitStack() as stack:
        fds = []
        for name, shared in lease_locks(item, recovering):
            fd = stack.enter_context((db.parent / name).open("a")).fileno()
            try:
                fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
            except BlockingIOError:
                return "busy"
            fds.append(fd)
        if not item["task_desktop"]:
            state = batch_readiness(db, item["version"], "shared" if shared else "exclusive", held_fd=fds[-1])
            if state != "ready":
                return state
        wait_state = "waiting" if recovering else "reserved"
        grant = argparse.Namespace(action="grant", db=db, resource="lab", issue=item["issue"], ticket=item["ticket"],
                                   expected_state=wait_state, expected_deadline=item["deadline"])
        deadline = execute(grant)
        if deadline is None:
            return "busy"
        queue_deadline = item["deadline"] if recovering else deadline
        listener = stack.enter_context(socket.socket(socket.AF_UNIX))
        listener.bind(str(path))
        binding = path.stat()
        inode = binding.st_ino
        item["lease_generation"] = binding.st_mtime_ns
        try:
            listener.listen()
            subprocess.Popen(
                [sys.executable, str(Path(__file__).resolve()), "_hold", str(db), item["issue"],
                 item["ticket"], wait_state, str(queue_deadline),
                 str(deadline), str(inode), str(listener.fileno()), *map(str, fds)],
                pass_fds=(listener.fileno(), *fds), start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except BaseException:
            path.unlink(missing_ok=True)
            raise
    return "ready"


def hold(db, issue, ticket, state, queue_deadline, deadline, inode, listener_fd, fds):
    taken = False
    path = held_batch_socket(db, ticket)
    try:
        with socket.socket(fileno=listener_fd) as listener:
            while (remaining := deadline - time.time()) > 0:
                listener.settimeout(remaining)
                with listener.accept()[0] as client:
                    client.settimeout(min(remaining, 2))
                    try:
                        request = client.recv(1)
                        if request == b"R":
                            socket.send_fds(client, [b"L"], fds)
                            taken = True
                            break
                        if request == b"P":
                            client.sendall(b"L")
                    except (ConnectionError, socket.timeout):
                        continue
    except socket.timeout:
        pass
    finally:
        try:
            if not taken:
                args = argparse.Namespace(action="expire-lease", db=db, resource="lab", issue=issue, ticket=ticket,
                                          expected_state=state, expected_deadline=queue_deadline, run_id=None)
                execute(args)
        finally:
            with (db.parent / "team-lease-issuance.lock").open("a") as guard:
                fcntl.flock(guard, fcntl.LOCK_EX)
                if path.exists() and path.stat().st_ino == inode:
                    path.unlink()
            for fd in fds:
                os.close(fd)


def run(args):
    args.resource = "lab"
    args.action = "status"
    ticket = execute(args)
    if ticket["state"] == "absent":
        raise ValueError("预留已过期，请从原测试进度重新入队")
    task_desktop = ticket.get("task_desktop", False)
    version = getattr(args, "task_desktop_version", None)
    if task_desktop != bool(version) or version and version != ticket["version"]:
        raise ValueError("独立桌面票须与作业提交一致")
    interactive = getattr(args, "interactive", False)
    if interactive and (not ticket.get("batch") or ticket["mode"] != "exclusive"):
        raise ValueError("交互桌面需要共享批次的独占工位票")
    path = held_batch_socket(args.db, args.ticket)
    with socket.socket(socket.AF_UNIX) as client:
        client.connect(str(path))
        client.settimeout(5)
        client.sendall(b"R")
        content, fds, _, _ = socket.recv_fds(client, 1, 2)
    claimed = False
    try:
        if content != b"L" or len(fds) not in (1, 2):
            raise ValueError("未收到工位锁")
        args.action = "recover-claim" if args.previous_ticket else "claim"
        args.held_batch_fds = fds
        try:
            execute(args)
            claimed = True
        except (OSError, ValueError, sqlite3.Error) as error:
            raise ValueError(f"{error}。回读本票状态；确认无人领取且本票已失效后结束旧票并按原进度重排") from error
        if task_desktop:
            names = ("ACC_TEAM_TASK_CAPACITY_FD", "ACC_TEAM_LINUX_DESKTOP_FD")
        else:
            names = ("ACC_TEAM_LAB_FD",) if len(fds) == 1 else ("ACC_TEAM_LINUX_DESKTOP_FD", "ACC_TEAM_LAB_FD")
        env = {**os.environ, **dict(zip(names, map(str, fds)))}
        if interactive:
            with tempfile.TemporaryDirectory(prefix="beatrice-cdp-") as directory:
                env["ACC_TEAM_INTERACTIVE_DIR"] = directory
                env["ACC_TEAM_INTERACTIVE_SHA"] = ticket["version"]
                result = subprocess.run(args.command, env=env, pass_fds=fds, check=False)
        else:
            result = subprocess.run(args.command, env=env, pass_fds=fds, check=False)
        return result.returncode if result.returncode >= 0 else 128 - result.returncode
    finally:
        for fd in fds:
            os.close(fd)
        if claimed and (task_desktop or interactive):
            args.action = "finish"
            execute(args)


def main(argv):
    if argv[:1] == ["_hold"]:
        hold(Path(argv[1]), argv[2], argv[3], argv[4], int(argv[5]), int(argv[6]),
             int(argv[7]), int(argv[8]), [int(fd) for fd in argv[9:]])
        return 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=Path.home() / ".beatrice-locks/team-resource-queue.sqlite3")
    parser.add_argument("--issue", required=True)
    parser.add_argument("--ticket", type=lambda value: UUID(value).hex, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--previous-ticket", type=lambda value: UUID(value).hex)
    parser.add_argument("--previous-run")
    parser.add_argument("--task-desktop-version")
    parser.add_argument("--interactive", action="store_true", help="启用桌面交互通道并自动结束票据")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if args.command[:1] == ["--"]:
        args.command.pop(0)
    if not args.command or bool(args.previous_run) != bool(args.previous_ticket):
        parser.error("须提供待执行命令，恢复领取时须同时提供上一张票和上一轮运行")
    try:
        return run(args)
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(75, f"未能接手工位：{error}\n")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
