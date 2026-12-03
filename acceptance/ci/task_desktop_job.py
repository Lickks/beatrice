#!/usr/bin/env python3
"""Submit or inspect a detached desktop validation on the 227 task lab."""

import argparse
from contextlib import ExitStack, closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


ROOT = Path.home() / "beatrice-desktop-linux" / "task-jobs"
RUNNER = Path(__file__).resolve().with_name("task_lab.py")
LEASE = Path.home() / "beatrice-lab" / "tools" / "team_resource_lease.py"
QUEUE = LEASE.with_name("team_resource_queue.py")
QUEUE_DB = Path.home() / ".beatrice-locks" / "team-resource-queue.sqlite3"


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False) + "\n", encoding="utf-8")
    temporary.replace(path)


def saved_request(job):
    return json.loads((job / "request.json").read_text(encoding="utf-8"))


def evidence(job, cases):
    report = None
    log = job / "run.log"
    if log.exists():
        for line in log.read_text(errors="replace").splitlines():
            if line.startswith("证据目录 "):
                report = Path(line.removeprefix("证据目录 ").strip())
    passed = set()
    if report:
        try:
            observations = {}
            for case in ET.parse(report / "report.xml").iter("testcase"):
                number = case.get("name", "").split(" ", 1)[0]
                if number in cases:
                    ok = not any(child.tag in ("failure", "error", "skipped") for child in case)
                    observations[number] = observations.get(number, True) and ok
            passed = {case for case, ok in observations.items() if ok}
        except (OSError, ET.ParseError):
            pass
    return report, passed


def start_worker(job, lock_fd):
    with (job / "run.log").open("ab") as output:
        subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "_run", job.name, str(lock_fd)],
            stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
            start_new_session=True, pass_fds=(lock_fd,),
        )


def dispatch(job):
    with (job / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        if (job / "result.json").exists() or (job / "started.json").exists():
            return
        start_worker(job, lock.fileno())


def enqueue(job, request):
    reply = subprocess.check_output([sys.executable, str(QUEUE), "enqueue", "--resource", "lab", "--task-desktop",
                                     "--issue", request["task"], "--version", request["sha"], "--ticket", job.name])
    if json.loads(reply)["ticket"] != job.name:
        raise ValueError("此任务已有工位票，先接续原作业")


def run(job, lock_fd):
    request = saved_request(job)
    env = os.environ.copy()
    env.pop("ACC_CASE", None)
    if request["case"]:
        env["ACC_CASE"] = "(" + "|".join(request["case"]) + ")"
    env["ACC_WEEKLY"] = "1" if request["weekly"] else "0"
    env.setdefault("ELECTRON_MIRROR", "https://npmmirror.com/mirrors/electron/")
    env["PYTHONUNBUFFERED"] = "1"
    command = [sys.executable, str(RUNNER), request["task"], request["sha"], "--desktop", *request["files"]]
    if request.get("peer_window"):
        command.append("--peer-window")
    if request.get("ticket"):
        lease = [sys.executable, str(LEASE), "--issue", request["task"], "--ticket", request["ticket"],
                 "--run-id", request["run_id"], "--task-desktop-version", request["sha"]]
        if request.get("previous_ticket"):
            lease.extend(("--previous-ticket", request["previous_ticket"], "--previous-run", request["previous_run"]))
        if request.get("managed"):
            command = [sys.executable, str(Path(__file__).resolve()), "_execute", job.name, *command]
        command = [*lease, "--", *command]
    code = 1
    try:
        deadline = time.monotonic() + 900
        while True:
            code = subprocess.run(
                command, env=env, stdin=subprocess.DEVNULL, pass_fds=(lock_fd,), check=False,
            ).returncode
            if code != 75 or request.get("ticket") or time.monotonic() >= deadline:
                break
            print("独立 lab 暂无名额，30 秒后复查。", flush=True)
            time.sleep(30)
    finally:
        # A reservation can disappear before claim. With no execution receipt the original job can retry.
        if code != 75 or not request.get("managed") or (job / "started.json").exists():
            write_json(job / "result.json", {"exit_code": code})
        os.close(lock_fd)


def read_status(job, running, db=None):
    result = job / "result.json"
    answer = {"id": job.name, "log": str(job / "run.log")}
    if result.exists():
        answer.update(status="finished", **json.loads(result.read_text()))
        if answer.get("interrupted"):
            answer["status"] = "interrupted"
    try:
        request = saved_request(job)
    except FileNotFoundError:
        return {**answer, "status": "starting"}
    if not result.exists():
        answer["status"] = ("queued" if request.get("managed") and not (job / "started.json").exists()
                            else "interrupted")
        if running:
            answer["status"] = "running"
    report, passed = evidence(job, request["case"])
    if report:
        answer["report_directory"] = str(report)
    if request.get("managed"):
        gate = json.loads((job / "gate.json").read_text(encoding="utf-8")) if (job / "gate.json").exists() else {}
        if gate.get("waiting_for") and answer["status"] == "queued":
            answer["status"] = "waiting_for_prerequisites"
        if db and answer["status"] == "queued":
            row = None
            if db.is_file():
                with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as queue:
                    row = queue.execute("SELECT state FROM tickets WHERE ticket = ?", (job.name,)).fetchone()
            answer["queue_state"] = row[0] if row else "absent"
            if not row:
                answer["status"] = "ready_to_queue"
        answer.update(task=request["task"], version=request["sha"], owner=request["owner"],
                      ticket=job.name, **gate,
                      passed=sorted(passed), remaining=sorted(set(request["case"]) - passed))
    return answer


def dispatch_reserved(envelope, root=ROOT):
    """Consume runnable managed tickets locally. Leave interactive tickets to Team."""
    entries = envelope["eventPayload"]["reserved"]
    for row in entries[:]:
        ticket = row["ticket"]
        if not re.fullmatch(r"[0-9a-f]{32}", ticket):
            continue
        job = root / ticket
        try:
            request = saved_request(job)
        except FileNotFoundError:
            continue
        if not request.get("managed"):
            continue
        if (request["ticket"], request["task"], request["sha"]) != (ticket, row["issue"], row["version"]):
            raise ValueError("宿主作业与票据不匹配")
        if json.loads((job / "gate.json").read_text(encoding="utf-8")).get("prerequisites"):
            dispatch(job)
        entries.remove(row)
    return bool(entries or envelope["eventPayload"]["recovery"])


def completed_jobs(root=ROOT):
    for result in sorted(root.glob("*/result.json")):
        job = result.parent
        if not re.fullmatch(r"[0-9a-f]{32}", job.name):
            continue
        request = saved_request(job)
        if not request.get("managed"):
            continue
        view = read_status(job, False)
        yield {
            "id": job.name,
            "issue": request["task"],
            "version": request["sha"],
            "run_id": request["run_id"],
            "status": view["status"],
            "exit_code": view.get("exit_code"),
            "passed": view["passed"],
            "remaining": view["remaining"],
        }


def reconcile_jobs(db, root=ROOT):
    from team_resource_queue import execute, lease_locks

    for row in execute(argparse.Namespace(action="scan", resource="lab", db=db)):
        if not row["task_desktop"] or row["state"] != "running":
            continue
        job = root / row["ticket"]
        try:
            request = saved_request(job)
        except FileNotFoundError:
            continue
        if not request.get("managed") or (request["task"], request["run_id"]) != (row["issue"], row["run_id"]):
            continue
        with ExitStack() as locks:
            lock = locks.enter_context((job / "lock").open("a"))
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                for name, _ in lease_locks(row):
                    fd = locks.enter_context((db.parent / name).open("a"))
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            if not (job / "result.json").exists():
                write_json(job / "result.json", {"interrupted": True})
            execute(argparse.Namespace(action="finish", resource="lab", db=db, issue=row["issue"],
                                       ticket=row["ticket"], run_id=row["run_id"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("start")
    start.add_argument("task")
    start.add_argument("sha")
    start.add_argument("files", nargs="+")
    start.add_argument("--case", action="append", default=[])
    start.add_argument("--weekly", action="store_true")
    start.add_argument("--attempt", type=int, default=1)
    start.add_argument("--peer-window", action="store_true")
    start.add_argument("--ticket")
    start.add_argument("--run-id")
    start.add_argument("--previous-ticket")
    start.add_argument("--previous-run")
    start.add_argument("--queue", action="store_true", help="保存用例并由宿主持锁后自行启动")
    start.add_argument("--owner", help="本步骤的原执行人")
    start.add_argument("--prerequisites", help="已核验证据，写明账号、数据、窗口及网络条件")
    start.add_argument("--waiting-for", help="需要就绪的前置条件，记录但暂不占工位")
    start.add_argument("--resume", help="沿用该作业的通过项，只执行剩余用例")
    status = commands.add_parser("status")
    status.add_argument("id")
    worker = commands.add_parser("_run", help=argparse.SUPPRESS)
    worker.add_argument("id")
    worker.add_argument("lock_fd", type=int)
    execute_command = commands.add_parser("_execute", help=argparse.SUPPRESS)
    execute_command.add_argument("id")
    execute_command.add_argument("argv", nargs=argparse.REMAINDER)
    args = parser.parse_args()

    if args.command == "start":
        if (not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", args.task)
                or not re.fullmatch(r"[a-f0-9]{40}", args.sha)
                or not all(re.fullmatch(r"acceptance/desktop/[\w.-]+\.test\.mjs", f) for f in args.files)
                or not all(re.fullmatch(r"D-\d+", case) for case in args.case)
                or args.attempt < 1
                or args.queue and (not args.owner or bool(args.prerequisites) == bool(args.waiting_for)
                                   or not args.case or not args.run_id
                                   or args.ticket or args.previous_ticket)
                or args.waiting_for and not args.queue
                or not args.queue and bool(args.ticket) != bool(args.run_id)
                or bool(args.previous_ticket) != bool(args.previous_run)
                or args.previous_ticket and not args.ticket
                or any(ticket and not re.fullmatch(r"[a-f0-9]{32}", ticket)
                       for ticket in (args.ticket, args.previous_ticket))):
            parser.error("请提供任务号、完整提交、桌面用例路径和有效的用例编号")
        request = {key: value for key, value in vars(args).items() if key != "command"}
        managed = request.pop("queue")
        gate = {"prerequisites": request.pop("prerequisites"), "waiting_for": request.pop("waiting_for")}
        resume = request.pop("resume")
        if resume:
            if not managed or not re.fullmatch(r"[0-9a-f]{32}", resume):
                parser.error("仅队列作业可按原作业 ID 补测")
            original = ROOT / resume
            try:
                old = saved_request(original)
            except FileNotFoundError:
                parser.error("找不到原作业")
            with (original / "lock").open("a") as old_lock:
                try:
                    fcntl.flock(old_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    parser.error("原作业还在运行")
                prior = read_status(original, False)
            if not old.get("managed") or prior["status"] not in ("finished", "interrupted") or any(
                old[key] != request[key] for key in ("task", "sha", "files", "owner")
            ) or set(old["case"]) != set(request["case"]):
                parser.error("补测需沿用原作业范围、版本和执行人")
            request["case"] = prior["remaining"]
            if not request["case"]:
                parser.error("原作业已有全部用例的通过证据")
            request["resumes"] = resume
        if not managed:
            request.pop("owner")
        else:
            request["case"] = sorted(set(request["case"]))
            request["files"] = sorted(set(request["files"]))
        for key in ("peer_window", "ticket", "run_id", "previous_ticket", "previous_run"):
            if not request[key]:
                del request[key]
        # The same ticket and attempt only create one job, even when Team reconnects.
        identity = {key: value for key, value in request.items()
                    if key not in ("run_id", "previous_run", "previous_ticket")}
        args.id = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:32]
        if managed:
            request.update(managed=True, ticket=args.id)
        job = ROOT / args.id
        ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
        job.mkdir(mode=0o700, exist_ok=True)
    else:
        if not re.fullmatch(r"[a-f0-9]{32}", args.id):
            parser.error("运行 ID 必须是 32 位十六进制")
        job = ROOT / args.id
        if not (job / "request.json").is_file():
            parser.error("找不到运行")
    if args.command == "_run":
        run(job, args.lock_fd)
        return
    if args.command == "_execute":
        write_json(job / "started.json", {"time": int(time.time())})
        os.execv(args.argv[0], args.argv)

    with (job / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps(read_status(job, running=True, db=QUEUE_DB)))
            return
        running = False
        if args.command == "start" and not (job / "request.json").exists():
            write_json(job / "request.json", request)
            if not request.get("managed"):
                start_worker(job, lock.fileno())
                running = True
        if args.command == "start" and request.get("managed") and not (job / "started.json").exists() and not (job / "result.json").exists():
            existing_gate = job / "gate.json"
            if gate["prerequisites"] or not existing_gate.exists():
                write_json(existing_gate, {key: value for key, value in gate.items() if value})
            if json.loads(existing_gate.read_text(encoding="utf-8")).get("prerequisites"):
                try:
                    enqueue(job, saved_request(job))
                except (ValueError, subprocess.CalledProcessError) as error:
                    parser.exit(1, f"工位入队失败：{error}\n")
        print(json.dumps(read_status(job, running=running, db=QUEUE_DB)))


if __name__ == "__main__":
    main()
