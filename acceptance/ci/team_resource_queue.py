#!/usr/bin/env python3
"""Host-local admission queue. Existing dev/lab locks protect actual execution."""

import argparse
import json
from pathlib import Path
import sqlite3
import time
from uuid import UUID


RESERVATION = 300
WAIT_LIMIT = 12 * 3600
RUN_LIMIT = 6 * 3600
WEB_LIMIT = 6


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
    advance(db, args.resource, now)
    if args.action == "enqueue":
        waiting = db.execute(
            "SELECT * FROM tickets WHERE resource = ? AND issue = ? AND mode = ?",
            (args.resource, args.issue, args.mode),
        ).fetchone()
        if waiting is not None:
            if waiting["version"] != args.version:
                raise ValueError("任务已有另一版本的票据，结束原票据后再排队")
            ticket = waiting["ticket"]
        elif row is None:
            db.execute(
                "INSERT INTO tickets(ticket, resource, issue, mode, version, state, deadline, wait_deadline)"
                " VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)",
                (ticket, args.resource, args.issue, args.mode, args.version, now + WAIT_LIMIT, now + WAIT_LIMIT),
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
    elif args.action in ("renew", "discard"):
        # Compare with the watcher's snapshot. A different claim, reservation or
        # deadline means the employee or another checker already moved this ticket.
        query, values = ("UPDATE tickets SET deadline = MAX(deadline, MIN(wait_deadline, ?))", (now + RESERVATION,)) if (
            args.action == "renew"
        ) else ("DELETE FROM tickets", ())
        changed = db.execute(
            query + " WHERE ticket = ? AND state = ? AND deadline = ? AND run_id IS ?",
            (*values, ticket, args.expected_state, args.expected_deadline, run_id),
        ).rowcount
        if changed:
            advance(db, args.resource, now)
        return bool(changed)
    elif args.action == "finish":
        if row and row["run_id"] and row["run_id"] != run_id:
            raise ValueError("当前运行未领取此票据")
        db.execute("DELETE FROM tickets WHERE ticket = ?", (ticket,))
    advance(db, args.resource, now)
    row = db.execute("SELECT state FROM tickets WHERE ticket = ?", (ticket,)).fetchone()
    ready = db.execute(
        "SELECT ticket, issue, mode, version, deadline FROM tickets WHERE resource = ? AND state = 'reserved' "
        "AND watch_only = 0 AND ticket != ? ORDER BY position",
        (args.resource, ticket),
    )
    return {"ticket": ticket, "state": row["state"] if row else "absent", "ready": [dict(item) for item in ready]}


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
    args = parser.parse_args()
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
