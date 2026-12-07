#!/usr/bin/env python3
"""Host-local admission queue. Existing dev/lab locks protect actual execution."""

import argparse
from hashlib import blake2s
import json
import os
import re
from pathlib import Path
import sqlite3
import subprocess
import time
from uuid import UUID


RESERVATION = 300
WAIT_LIMIT = 12 * 3600
RUN_LIMIT = 6 * 3600
WEB_LIMIT = 6


def held_batch_socket(db_path, ticket):
    return db_path.parent / "team-leases" / blake2s(ticket.encode(), digest_size=16).hexdigest()


def lease_locks(ticket, recovering=False):
    if ticket["task_desktop"]:
        return (("task-lab-capacity.lock", False), ("linux-desktop.lock", False))
    desktop = (("linux-desktop.lock", False),) if ticket["mode"] == "exclusive" else ()
    return (*desktop, ("lab.lock", ticket["mode"] == "shared" and not recovering))


def batch_readiness(db_path, version, mode, held_fd=None):
    """The host installs a project-specific read-only probe beside its queue database."""
    path = db_path.parent / "lab-batch-probe"
    if not path.is_file():
        return "unconfigured"
    try:
        command = [str(path), version, mode]
        if held_fd is not None:
            command.append(str(held_fd))
        result = subprocess.run(command, pass_fds=() if held_fd is None else (held_fd,), stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return "probe_error"
    return {0: "ready", 1: "needs_restore", 75: "busy"}.get(result.returncode, "probe_error")


def advance(db, resource, now):
    rows = db.execute("SELECT * FROM tickets WHERE resource = ? ORDER BY position", (resource,)).fetchall()
    occupied = [row for row in rows if row["state"] != "waiting"]
    for row in rows:
        if row["state"] != "waiting" or row["deadline"] <= now:
            continue
        if occupied and (
            len(occupied) >= WEB_LIMIT or row["mode"] != "shared"
            or any(item["mode"] != "shared" or item["version"] != row["version"] for item in occupied)
        ):
            break
        db.execute("UPDATE tickets SET state = 'reserved', deadline = ? WHERE ticket = ?",
                   (now + RESERVATION, row["ticket"]))
        occupied.append(row)
        if row["mode"] == "exclusive":
            break


def transition(db, args, now):
    if args.action == "scan":
        advance(db, args.resource, now)
        return [dict(row) for row in db.execute(
            "SELECT * FROM tickets WHERE resource = ? ORDER BY position", (args.resource,)
        )]
    ticket = args.ticket
    run_id = getattr(args, "run_id", None)
    row = db.execute("SELECT * FROM tickets WHERE ticket = ?", (ticket,)).fetchone()
    if row and (row["resource"], row["issue"]) != (args.resource, args.issue):
        raise ValueError("排队票据属于另一组资源或任务")
    if row and (row["batch"] or row["task_desktop"]) and args.action in ("claim", "recover-claim"):
        fds = getattr(args, "held_batch_fds", ())
        recovering = args.action == "recover-claim"
        expected = tuple(name for name, _ in lease_locks(row, recovering))
        if not run_id or row["deadline"] <= now or len(fds) != len(expected) or any(
            not os.path.samestat(os.fstat(fd), (args.db.parent / name).stat())
            for fd, name in zip(fds, expected)
        ):
            label = "独立桌面票" if row["task_desktop"] else "批测票"
            raise ValueError(f"须通过 team_resource_lease.py 持锁领取{label}")
        if row["batch"]:
            mode = "exclusive" if recovering else row["mode"]
            state = batch_readiness(args.db, row["version"], mode, held_fd=fds[-1])
            if state != "ready":
                raise ValueError(f"共享批次未就绪（{state}），保留队首等待巡检")
    advance(db, args.resource, now)
    if args.action == "enqueue":
        waiting = db.execute(
            "SELECT * FROM tickets WHERE resource = ? AND issue = ? AND mode = ?",
            (args.resource, args.issue, args.mode),
        ).fetchone()
        if waiting is not None:
            if waiting["version"] != args.version:
                raise ValueError("任务已有另一版本的票据，结束原票据后再排队")
            requested_desktop = getattr(args, "task_desktop", False)
            if requested_desktop != bool(waiting["task_desktop"]) and waiting["state"] == "running":
                raise ValueError("已领取的票据不能更换执行入口")
            if requested_desktop and not waiting["batch"]:
                db.execute("UPDATE tickets SET task_desktop = 1 WHERE ticket = ?", (waiting["ticket"],))
            elif requested_desktop or (waiting["task_desktop"] and getattr(args, "batch", False)):
                raise ValueError("先结束另一种工位的票据再入队")
            ticket = waiting["ticket"]
            if getattr(args, "batch", False):
                db.execute("UPDATE tickets SET batch = 1 WHERE ticket = ?", (ticket,))
        elif row is None:
            db.execute(
                "INSERT INTO tickets(ticket, resource, issue, mode, version, state, deadline, wait_deadline, batch, task_desktop)"
                " VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)",
                (ticket, args.resource, args.issue, args.mode, args.version, now + WAIT_LIMIT, now + WAIT_LIMIT,
                 int(getattr(args, "batch", False)), int(getattr(args, "task_desktop", False))),
            )
        else:
            raise ValueError("重试排队必须沿用原模式")
    elif args.action == "recover-claim":
        owner = db.execute(
            "SELECT * FROM tickets WHERE resource = ? AND ticket = ? AND state = 'running' AND run_id = ?",
            (args.resource, args.previous_ticket, args.previous_run),
        ).fetchone()
        first = db.execute(
            "SELECT ticket FROM tickets WHERE resource = ? AND state = 'waiting' AND deadline > ? ORDER BY position LIMIT 1",
            (args.resource, now),
        ).fetchone()
        occupied = db.execute(
            "SELECT COUNT(*) FROM tickets WHERE resource = ? AND state != 'waiting'", (args.resource,),
        ).fetchone()[0]
        if not owner or not first or first["ticket"] != ticket or occupied != 1 or not run_id:
            raise ValueError("原领取信息或队首已变化，请重新检查队列")
        db.execute("DELETE FROM tickets WHERE ticket = ?", (owner["ticket"],))
        db.execute("UPDATE tickets SET state = 'running', deadline = ?, run_id = ? WHERE ticket = ?",
                   (now + RUN_LIMIT, run_id, ticket))
    elif args.action == "defer" and getattr(args, "next_ticket", None):
        replacement = args.next_ticket
        if not run_id or replacement == ticket:
            raise ValueError("延期交接需要当前运行 ID 和新票据")
        if row is None:
            # 响应丢失后重复提交同一请求；只回读原任务的新票，不重复延期。
            saved = db.execute("SELECT 1 FROM tickets WHERE ticket = ? AND issue = ? AND resource = ?",
                               (replacement, args.issue, args.resource)).fetchone()
            if not saved:
                raise ValueError("延期的原票或新票不存在")
        elif db.execute(
            "UPDATE tickets SET ticket = ?, state = 'reserved', watch_only = 1, run_id = NULL, deadline = MIN(wait_deadline, ?) "
            "WHERE ticket = ? AND state = 'running' AND run_id = ?",
            (replacement, now + RESERVATION, ticket, run_id),
        ).rowcount != 1:
            raise ValueError("只有当前领取者可延期交接")
        ticket = replacement
    elif args.action in ("claim", "defer"):
        old, new, limit = (("reserved", "running", RUN_LIMIT) if args.action == "claim"
                           else ("running", "reserved", RESERVATION))
        if db.execute(
            "UPDATE tickets SET state = ?, deadline = ?, run_id = ? "
            "WHERE ticket = ? AND state = ? AND (run_id IS NULL OR run_id = ?)",
            (new, now + limit, run_id if new == "running" else None, ticket, old, run_id),
        ).rowcount != 1:
            raise ValueError("票据尚未轮到、已经使用或已过期")
    elif args.action == "grant":
        if not row or row["state"] != args.expected_state or row["deadline"] != args.expected_deadline:
            return None
        deadline = min(row["wait_deadline"], now + RESERVATION)
        if deadline <= now:
            return None
        if row["state"] == "reserved":
            db.execute("UPDATE tickets SET deadline = ? WHERE ticket = ?", (deadline, ticket))
        return deadline
    elif args.action in ("renew", "discard", "expire-lease"):
        # Compare with the watcher's snapshot. A different claim, reservation or
        # deadline means the employee or another checker already moved this ticket.
        query, values = ("UPDATE tickets SET deadline = MAX(deadline, MIN(wait_deadline, ?))", (now + RESERVATION,)) if (
            args.action == "renew"
        ) else ("DELETE FROM tickets", ())
        expired = " AND wait_deadline <= ?" if args.action == "expire-lease" else ""
        changed = db.execute(
            query + " WHERE ticket = ? AND state = ? AND deadline = ? AND run_id IS ?" + expired,
            (*values, ticket, args.expected_state, args.expected_deadline, run_id,
             *((now,) if expired else ())),
        ).rowcount
        if changed:
            advance(db, args.resource, now)
        return bool(changed)
    elif args.action == "finish":
        if row and row["run_id"] and row["run_id"] != run_id:
            raise ValueError("当前运行未领取此票据")
        db.execute("DELETE FROM tickets WHERE ticket = ?", (ticket,))
    advance(db, args.resource, now)
    row = db.execute("SELECT state,batch,task_desktop,version,mode FROM tickets WHERE ticket = ?", (ticket,)).fetchone()
    ready = db.execute(
        "SELECT ticket, issue, mode, version, deadline FROM tickets WHERE resource = ? AND state = 'reserved' "
        "AND watch_only = 0 AND batch = 0 AND task_desktop = 0 AND ticket != ? ORDER BY position",
        (args.resource, ticket),
    )
    state = row["state"] if row else "absent"
    if row and (row["batch"] or row["task_desktop"]) and state == "reserved" and args.action in ("enqueue", "status"):
        if not held_batch_socket(args.db, ticket).is_socket():
            state = "waiting"
    result = {"ticket": ticket, "state": state, "ready": [dict(item) for item in ready]}
    if row and row["batch"]:
        result.update(batch=True, version=row["version"], mode=row["mode"])
    if row and row["task_desktop"]:
        result["task_desktop"] = True
        result["version"] = row["version"]
    return result


def execute(args, *, now=None):
    now = int(time.time()) if now is None else now
    pending = args.db.parent
    pending.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(args.db, timeout=15)
    try:
        db.row_factory = sqlite3.Row
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""
                CREATE TABLE IF NOT EXISTS tickets (
                    position INTEGER PRIMARY KEY,
                    ticket TEXT UNIQUE NOT NULL,
                    resource TEXT NOT NULL,
                    issue TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    version TEXT NOT NULL,
                    state TEXT NOT NULL,
                    deadline INTEGER NOT NULL,
                    run_id TEXT,
                    wait_deadline INTEGER,
                    watch_only INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(resource, issue, mode)
                )
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(tickets)")}
            if "batch" not in columns:
                db.execute("ALTER TABLE tickets ADD COLUMN batch INTEGER NOT NULL DEFAULT 0")
            if "task_desktop" not in columns:
                db.execute("ALTER TABLE tickets ADD COLUMN task_desktop INTEGER NOT NULL DEFAULT 0")
            if "watch_only" not in columns:
                db.execute("ALTER TABLE tickets ADD COLUMN watch_only INTEGER NOT NULL DEFAULT 0")
            if "run_id" not in columns:
                db.execute("ALTER TABLE tickets ADD COLUMN run_id TEXT")
            if "wait_deadline" not in columns:
                db.execute("ALTER TABLE tickets ADD COLUMN wait_deadline INTEGER")
                db.execute("UPDATE tickets SET wait_deadline = deadline")
            db.execute("CREATE TABLE IF NOT EXISTS watchers (resource TEXT PRIMARY KEY, heartbeat INTEGER)")
            if args.action == "scan":
                db.execute(
                    "INSERT INTO watchers VALUES (?, ?) ON CONFLICT(resource) DO UPDATE SET heartbeat = excluded.heartbeat",
                    (args.resource, now),
                )
            watcher = db.execute("SELECT heartbeat FROM watchers WHERE resource = ?", (args.resource,)).fetchone()
            db.execute(
                "DELETE FROM tickets WHERE resource = ? AND deadline <= ? AND "
                "run_id IS NULL AND (state = 'waiting' OR ? = 0)",
                (args.resource, now, int(bool(watcher and watcher["heartbeat"] > now - RESERVATION))),
            )
            return transition(db, args, now)
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("enqueue", "claim", "defer", "finish", "status", "recover-claim"))
    parser.add_argument("--db", type=Path)
    parser.add_argument("--resource", choices=("desktop", "lab"), required=True)
    parser.add_argument("--ticket", type=lambda value: UUID(value).hex, required=True)
    parser.add_argument("--issue", required=True)
    parser.add_argument("--run-id", help="领取或释放票据的 Team 运行 ID")
    parser.add_argument("--next-ticket", type=lambda value: UUID(value).hex, help="defer 时保留队列位置并更换通知票据")
    parser.add_argument("--previous-ticket", type=lambda value: UUID(value).hex)
    parser.add_argument("--previous-run")
    parser.add_argument("--mode", choices=("exclusive", "shared"), default="exclusive")
    parser.add_argument("--version", default="")
    leases = parser.add_mutually_exclusive_group()
    leases.add_argument("--batch", action="store_true", help="本票使用已部署的共享批次，等待宿主核验后通知")
    leases.add_argument("--task-desktop", action="store_true", help="先预留独立 lab 容量和 Linux 桌面工位")
    args = parser.parse_args()
    if args.batch and (args.action != "enqueue" or args.resource != "lab" or not re.fullmatch("[0-9a-f]{40}", args.version)):
        parser.error("--batch 仅用于 lab enqueue，须提供完整批次 SHA")
    if args.task_desktop and (args.action != "enqueue" or args.resource != "lab"
                              or args.mode != "exclusive" or not re.fullmatch("[0-9a-f]{40}", args.version)):
        parser.error("--task-desktop 仅用于 lab 独占 enqueue，须提供完整提交")
    if args.next_ticket and args.action != "defer":
        parser.error("--next-ticket 仅用于 defer")
    if args.action == "recover-claim" and not (args.previous_ticket and args.previous_run and args.run_id):
        parser.error("恢复领取必须提供当前运行、上一张票据及上一轮运行 ID")
    if args.mode == "shared" and (args.resource != "lab" or not args.version):
        parser.error("共享排队仅用于明确了测试版本的 lab")
    if args.db is None:
        root = Path("C:/Temp") if args.resource == "desktop" else Path.home() / ".beatrice-locks"
        args.db = root / "team-resource-queue.sqlite3"
    try:
        print(json.dumps(execute(args), ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(1, f"资源排队失败：{error}\n")


if __name__ == "__main__":
    main()
