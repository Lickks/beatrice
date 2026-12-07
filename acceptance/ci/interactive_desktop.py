#!/usr/bin/env python3
"""Run interactive desktop steps through a short-lived local workbench socket."""

import argparse
import json
import math
from pathlib import Path
import socket
import subprocess
import sys
import time

IDLE_SECONDS = 300
SESSION_SECONDS = 3600
STEP_SECONDS = 90
MAX_SCRIPT_BYTES = 1024 * 1024


def read_script(connection, deadline):
    script = bytearray()
    while len(script) <= MAX_SCRIPT_BYTES:
        connection.settimeout(max(0, deadline - time.monotonic()))
        chunk = connection.recv(min(65536, MAX_SCRIPT_BYTES + 1 - len(script)))
        if not chunk:
            return bytes(script)
        script.extend(chunk)
    raise ValueError("交互桌面单步脚本超过 1 MiB")


def execute(container, script, deadline):
    seconds = min(STEP_SECONDS, math.floor(deadline - time.monotonic()))
    if seconds <= 0:
        return {"code": 75, "stderr": "交互桌面工位已到期"}
    step = subprocess.run(
        ["docker", "exec", "-i", "-w", "/workspace", container, "timeout", "--kill-after=2",
         str(seconds), "node", "--input-type=module", "-"],
        input=script, capture_output=True, timeout=seconds + 5, check=False,
    )
    return {"code": step.returncode, "stdout": step.stdout.decode(errors="replace"),
            "stderr": step.stderr.decode(errors="replace")}


def serve(path, container):
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(path))
        try:
            path.chmod(0o600)
            listener.listen()
            deadline = time.monotonic() + SESSION_SECONDS
            idle_until = min(deadline, time.monotonic() + IDLE_SECONDS)
            print(f"交互桌面工位 {path}", flush=True)
            while time.monotonic() < idle_until:
                listener.settimeout(max(0, idle_until - time.monotonic()))
                try:
                    connection, _ = listener.accept()
                except (socket.timeout, BlockingIOError):
                    break
                with connection:
                    finish = False
                    try:
                        script = read_script(connection, min(idle_until, time.monotonic() + 5))
                        finish = script == b"finish\n"
                        if finish:
                            response = {"code": 0, "stdout": "正在关闭交互桌面工位"}
                        elif script.strip():
                            response = execute(container, script, deadline)
                            idle_until = min(deadline, time.monotonic() + IDLE_SECONDS)
                            finish = response["code"] in (75, 124, 137)
                        else:
                            response = {"code": 2, "stderr": "请提供单步脚本"}
                    except (ValueError, OSError) as error:
                        response = {"code": 2, "stderr": str(error)}
                    except subprocess.TimeoutExpired:
                        # End the entire workbench if Docker did not return from a bounded step.
                        return 75
                    try:
                        connection.settimeout(5)
                        connection.sendall(json.dumps(response).encode())
                    except OSError:
                        pass
                    if finish:
                        return response["code"]
            print("交互桌面工位已到期", flush=True)
            return 75
        finally:
            path.unlink(missing_ok=True)


def request(path, script):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(STEP_SECONDS + 15)
        try:
            client.connect(str(path))
            client.sendall(script)
            client.shutdown(socket.SHUT_WR)
            with client.makefile("rb") as response:
                result = json.load(response)
        except (OSError, ValueError):
            print("交互桌面工位不可用，请核对原票和 227 作业日志", file=sys.stderr)
            return 75
    print(result.get("stdout", ""), end="", file=sys.stdout)
    print(result.get("stderr", ""), end="", file=sys.stderr)
    return result["code"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("serve", "step", "finish"))
    parser.add_argument("socket", type=Path)
    parser.add_argument("--container")
    args = parser.parse_args()
    if args.action == "serve":
        if not args.container:
            parser.error("serve 需要客户端容器 ID")
        return serve(args.socket, args.container)
    script = b"finish\n" if args.action == "finish" else sys.stdin.buffer.read(MAX_SCRIPT_BYTES + 1)
    if len(script) > MAX_SCRIPT_BYTES:
        parser.error("交互桌面单步脚本超过 1 MiB")
    return request(args.socket, script)


if __name__ == "__main__":
    sys.exit(main())
