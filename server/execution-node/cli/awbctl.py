#!/usr/bin/env python3
"""awbctl — control plane for Beatrice operators and execution nodes."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

# Allow running from repo root without install
_ROLE_DIR = Path(__file__).resolve().parents[1]      # server/execution-node
for _p in (_ROLE_DIR.parent / "shared", _ROLE_DIR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

from awb_common.admin.admin_service import AdminService  # noqa: E402
from awb_common.config import load_settings  # noqa: E402
from awb_common.isolation import (  # noqa: E402
    doctor_operator,
    ensure_os_tree,
    ensure_unix_user,
)
from awb_common.store.base import Store  # noqa: E402


EXIT_OK = 0
EXIT_ERROR = 1
EXIT_USAGE = 2
EXIT_AUTH = 3
EXIT_NOT_FOUND = 4
EXIT_SERVER = 5
EXIT_UNAVAILABLE = 6
EXIT_FORBIDDEN = 7

EXECUTION_NODE_ROLE = "execution-node"
NODE_OPS_DEFAULT_URL = "http://127.0.0.1:8788/internal/admin"
NODE_OPS_TIMEOUT_SEC = 10.0


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        _print_json(
            {"ok": False, "code": "usage_error", "error": message},
            stderr=True,
        )
        raise SystemExit(EXIT_USAGE)


def _print_json(payload: Any, *, stderr: bool = False) -> None:
    print(
        json.dumps(payload, indent=2, ensure_ascii=False),
        file=sys.stderr if stderr else sys.stdout,
    )


def _server_role(args: argparse.Namespace | None = None) -> str:
    env_role = os.environ.get("AWB_ROLE")
    if env_role:
        return env_role.strip().lower()
    config_path = getattr(args, "config", None) if args is not None else None
    if config_path:
        try:
            import tomllib

            with Path(config_path).open("rb") as config_file:
                raw = tomllib.load(config_file)
            server = raw.get("server", raw)
            return str(server.get("role") or "control-plane").strip().lower()
        except (OSError, TypeError, ValueError):
            pass
    return "control-plane"


def _node_ops_credential(args: argparse.Namespace) -> str | None:
    value = getattr(args, "node_ops_credential", None)
    if value is None:
        value = os.environ.get("AWB_NODE_CREDENTIAL")
    value = str(value or "").strip()
    return value or None


def _node_ops_base_url(args: argparse.Namespace) -> str:
    value = (
        getattr(args, "node_ops_url", None)
        or os.environ.get("AWB_NODE_OPS_URL")
        or NODE_OPS_DEFAULT_URL
    )
    return str(value).strip().rstrip("/")


def _decode_http_payload(raw: bytes, *, fallback: str) -> Any:
    if not raw:
        return {"ok": True}
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {"ok": False, "code": "invalid_response", "error": fallback}
    return payload


def _node_ops_request(
    args: argparse.Namespace,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
) -> tuple[int, Any]:
    credential = _node_ops_credential(args)
    if credential is None:
        _print_json(
            {
                "ok": False,
                "code": "node_ops_credential_missing",
                "error": "node ops credential is required",
            },
            stderr=True,
        )
        return EXIT_AUTH, None

    data = None
    headers = {
        "Accept": "application/json",
        "Authorization": f"Bearer {credential}",
    }
    if body is not None:
        data = json.dumps(body, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = Request(
        f"{_node_ops_base_url(args)}/{path.lstrip('/')}",
        data=data,
        headers=headers,
        method=method,
    )

    try:
        with urlopen(request, timeout=NODE_OPS_TIMEOUT_SEC) as response:
            raw = response.read()
    except HTTPError as e:
        raw = e.read()
        payload = _decode_http_payload(raw, fallback=f"HTTP {e.code}")
        _print_json(payload, stderr=True)
        if e.code in (401, 403):
            return EXIT_AUTH, None
        if e.code == 404:
            return EXIT_NOT_FOUND, None
        if e.code >= 500:
            return EXIT_SERVER, None
        return EXIT_ERROR, None
    except (URLError, OSError, TimeoutError) as e:
        reason = getattr(e, "reason", e)
        _print_json(
            {
                "ok": False,
                "code": "node_ops_unavailable",
                "error": str(reason),
            },
            stderr=True,
        )
        return EXIT_UNAVAILABLE, None

    payload = _decode_http_payload(raw, fallback="invalid JSON response")
    if isinstance(payload, dict) and payload.get("code") == "invalid_response":
        _print_json(payload, stderr=True)
        return EXIT_SERVER, None
    _print_json(payload)
    return EXIT_OK, payload


def cmd_node_status(args: argparse.Namespace) -> int:
    return _node_ops_request(args, "GET", "node/status")[0]


def cmd_claude_status(args: argparse.Namespace) -> int:
    return _node_ops_request(args, "GET", "claude/status")[0]


def cmd_codex_status(args: argparse.Namespace) -> int:
    return _node_ops_request(args, "GET", "codex/status")[0]


def cmd_session_list(args: argparse.Namespace) -> int:
    return _node_ops_request(args, "GET", "sessions")[0]


def cmd_session_stop(args: argparse.Namespace) -> int:
    session_id = quote(args.session_id, safe="")
    return _node_ops_request(args, "POST", f"sessions/{session_id}/stop", {})[0]


def cmd_orphan_reap(args: argparse.Namespace) -> int:
    return _node_ops_request(args, "POST", "orphans/reap", {})[0]


def cmd_credential_status(args: argparse.Namespace) -> int:
    return _node_ops_request(args, "GET", "credential/status")[0]


def cmd_credential_rotate(args: argparse.Namespace) -> int:
    _print_json(
        {
            "ok": False,
            "code": "control_plane_required",
            "error": "node credential rotation must be performed by the Control Plane",
        },
        stderr=True,
    )
    return EXIT_FORBIDDEN


def _store_from_args(args: argparse.Namespace) -> tuple[Store, object]:
    settings = load_settings(
        getattr(args, "config", None),
        data_dir=getattr(args, "data_dir", None),
        admin_token=getattr(args, "admin_token", None),
    )
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    return Store(settings.mysql_config(), settings.operators_root), settings


def cmd_operator_provision_os(args: argparse.Namespace) -> int:
    store, settings = _store_from_args(args)
    admin = AdminService(store, settings=settings)
    res = admin.provision_operator(args.name)
    if not res.get("ok") and res.get("code") == "not_found":
        print(f"error: unknown operator {args.name}", file=sys.stderr)
        return 1
    print(json.dumps(res, indent=2, ensure_ascii=False))
    return 0 if res.get("ok") else 1


def cmd_operator_ensure_os(args: argparse.Namespace) -> int:
    """Repair an existing operator projection's Linux user and OS tree."""
    store, settings = _store_from_args(args)
    op = store.get_operator_by_name(args.name)
    if op is None:
        print(f"error: unknown operator {args.name}", file=sys.stderr)
        return EXIT_NOT_FOUND
    try:
        reserved = store.used_unix_uids(exclude_operator_id=op.id)
        user, uid, gid = ensure_unix_user(
            args.name,
            prefix=settings.isolation_user_prefix,
            unix_user=getattr(args, "unix_user", None),
            unix_uid=getattr(args, "unix_uid", None),
            reserved_uids=reserved,
            uid_min=settings.isolation_uid_min,
            uid_max=settings.isolation_uid_max,
        )
    except Exception as e:  # noqa: BLE001
        print(f"error: {e}", file=sys.stderr)
        return 1
    home_dir = getattr(args, "home_dir", None) or op.home_dir or str(
        Path(op.personal_root).resolve() / "home"
    )
    admin = AdminService(store, settings=settings)
    updated = store.set_operator_os_binding(
        op.id,
        unix_user=user,
        unix_uid=uid,
        unix_gid=gid,
        home_dir=home_dir,
        created_unix=True,
    )
    op = updated or op
    res = admin.provision_operator(op.name)
    print(
        json.dumps(
            {
                "name": op.name,
                "unix_user": op.unix_user,
                "unix_uid": op.unix_uid,
                "unix_gid": op.unix_gid,
                "home_dir": op.home_dir,
                "doctor_ok": (res.get("doctor") or {}).get("ok") if res.get("ok") else False,
                "provision": res,
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0 if res.get("ok") else 1


def cmd_operator_doctor(args: argparse.Namespace) -> int:
    store, settings = _store_from_args(args)
    op = store.get_operator_by_name(args.name)
    if not op:
        print(f"error: unknown operator {args.name}", file=sys.stderr)
        return 1
    doc = doctor_operator(op, settings)
    print(json.dumps(doc, indent=2, ensure_ascii=False))
    return 0 if doc.get("ok") else 1


def cmd_operator_ensure_root(args: argparse.Namespace) -> int:
    store, _ = _store_from_args(args)
    op = store.get_operator_by_name(args.name)
    if not op:
        print(f"error: unknown operator {args.name}", file=sys.stderr)
        return 1
    root = store.ensure_personal_root(op)
    print(json.dumps({"name": op.name, "personal_root": str(root)}, indent=2))
    return 0


def cmd_logs(args: argparse.Namespace) -> int:
    """按账号聚合服务端日志，直接读文件、不开数据库、不要求完整节点 env。

    这是应急路径：控制面挂了、管理端打不开时，SSH 上节点仍要能看日志。所以这里
    只解析 data-dir（``--data-dir`` / ``AWB_DATA_DIR``），不走 load_settings ——
    后者在 execution-node 角色下会校验一整套节点凭证，那是起服的要求，不是读日志的。

    日志按天归档成 ``<data_dir>/logs/<role>-YYYY-MM-DD.log``；``--date`` 看某一天
    （不用记路径，就是日期），不给就看最近 ``--since`` 窗口（跨天文件合并）。
    """
    from awb_common.admin import operator_diagnostics as diag

    data_dir = Path(getattr(args, "data_dir", None) or os.environ.get("AWB_DATA_DIR") or "./data")
    name = str(args.name).strip()

    if getattr(args, "date", None):
        wanted = str(args.date).strip()
        service = diag.read_service_log(data_dir, date=wanted, min_level="debug", limit=MAX_LOG_LINES)
        lines = [row for row in service["lines"] if row.get("operator") == name]
        print(json.dumps(
            {"operator": name, "date": wanted, "logDir": str(data_dir / "logs"), "lines": lines},
            indent=2, ensure_ascii=False,
        ))
        return EXIT_OK

    since_ms = None
    if getattr(args, "since", None):
        since_ms = int(time.time() * 1000) - _parse_duration_ms(args.since)
    limit = int(getattr(args, "limit", None) or diag.DEFAULT_LIMIT)

    node_log = diag.read_node_log(data_dir, name, since_ms=since_ms, limit=limit)
    payload: dict[str, Any] = {
        "operator": name,
        "logDir": str(data_dir / "logs"),
        "matched": node_log["matched"],
        "truncated": node_log["truncated"],
        "lines": node_log["lines"],
    }
    if getattr(args, "daemon", False):
        payload["daemons"] = diag.read_daemon_logs_by_name(data_dir, name)
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    return EXIT_OK


#: --date 模式最多回多少行（一天可能很大，回太多没有意义）。
MAX_LOG_LINES = 20000


def _parse_duration_ms(raw: str) -> int:
    """解析 ``30m`` / ``2h`` / ``90s`` / ``1d``；纯数字按分钟。"""
    text = str(raw).strip().lower()
    units = {"s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000}
    if text and text[-1] in units:
        return int(float(text[:-1]) * units[text[-1]])
    return int(float(text) * 60_000)


def build_parser() -> argparse.ArgumentParser:
    p = JsonArgumentParser(prog="awbctl", description="Beatrice control plane")
    p.add_argument("--config", default=None, help="TOML config")
    p.add_argument("--data-dir", default=None, help="data directory (operators/ file tree)")
    p.add_argument("--admin-token", default=None, help="unused for local ctl; reserved")
    p.add_argument(
        "--node-ops-url",
        default=None,
        help=f"local node ops API base (default: {NODE_OPS_DEFAULT_URL})",
    )
    p.add_argument(
        "--node-ops-credential",
        default=None,
        help="node ops credential (prefer AWB_NODE_CREDENTIAL)",
    )

    sub = p.add_subparsers(dest="cmd", required=True)

    # operator
    op = sub.add_parser("operator", help="manage operators")
    op_sub = op.add_subparsers(dest="op_cmd", required=True)

    c = op_sub.add_parser("ensure-root", help="ensure personal root dirs exist")
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_ensure_root)

    c = op_sub.add_parser("provision-os", help="create/fix the operator OS tree + doctor")
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_provision_os)

    c = op_sub.add_parser(
        "ensure-os",
        help="repair an existing operator OS binding and tree",
    )
    c.add_argument("name")
    c.add_argument("--unix-user", default=None)
    c.add_argument("--unix-uid", type=int, default=None)
    c.add_argument("--home-dir", default=None)
    c.set_defaults(func=cmd_operator_ensure_os)

    c = op_sub.add_parser("doctor", help="run OS isolation checks for one operator")
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_doctor)

    # Node operations use the running Server instead of opening its database.
    node = sub.add_parser("node", help="execution-node operations via local Server API")
    node_sub = node.add_subparsers(dest="node_cmd", required=True)
    c = node_sub.add_parser("status", help="show execution node status")
    c.set_defaults(func=cmd_node_status, node_ops_command=True)

    claude = sub.add_parser("claude", help="Claude runtime diagnostics")
    claude_sub = claude.add_subparsers(dest="claude_cmd", required=True)
    c = claude_sub.add_parser("status", help="show Claude credential and runtime status")
    c.set_defaults(func=cmd_claude_status, node_ops_command=True)

    # 与 claude 平行：应急排查时只有一个引擎查得到，等于另一个引擎的故障只能靠猜。
    codex = sub.add_parser("codex", help="Codex runtime diagnostics")
    codex_sub = codex.add_subparsers(dest="codex_cmd", required=True)
    c = codex_sub.add_parser("status", help="show Codex daemon and runtime status")
    c.set_defaults(func=cmd_codex_status, node_ops_command=True)

    # 应急排查入口：控制面/管理端都挂了时，SSH 上节点直接读日志文件。
    # 不走 RPC、不开数据库（DB 也可能就是坏的那个），所以不加 node_ops_command。
    logs = sub.add_parser("logs", help="aggregate one operator's server logs (files, no DB)")
    logs.add_argument("name", help="operator username")
    logs.add_argument("--date", default=None, help="serve one day, e.g. 2026-09-14（按天归档）")
    logs.add_argument("--since", default=None, help="time window, e.g. 30m / 2h / 1d（默认全部）")
    logs.add_argument("--limit", type=int, default=None, help="max process-log lines")
    logs.add_argument("--daemon", action="store_true", help="also include cc-mgr/codex/ssh-helper tails")
    logs.set_defaults(func=cmd_logs)

    session = sub.add_parser("session", help="inspect and stop node sessions")
    session_sub = session.add_subparsers(dest="session_cmd", required=True)
    c = session_sub.add_parser("list", help="list sessions on this execution node")
    c.set_defaults(func=cmd_session_list, node_ops_command=True)
    c = session_sub.add_parser("stop", help="stop one session on this execution node")
    c.add_argument("session_id")
    c.set_defaults(func=cmd_session_stop, node_ops_command=True)

    orphan = sub.add_parser("orphan", help="manage orphaned node processes")
    orphan_sub = orphan.add_subparsers(dest="orphan_cmd", required=True)
    c = orphan_sub.add_parser("reap", help="reap orphaned node processes")
    c.set_defaults(func=cmd_orphan_reap, node_ops_command=True)

    credential = sub.add_parser("credential", help="inspect node ops credential")
    credential_sub = credential.add_subparsers(dest="credential_cmd", required=True)
    c = credential_sub.add_parser("status", help="show node ops credential status")
    c.set_defaults(func=cmd_credential_status, node_ops_command=True)
    c = credential_sub.add_parser("rotate", help="report Control Plane rotation requirement")
    c.set_defaults(func=cmd_credential_rotate, node_ops_command=True)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if _server_role(args) == EXECUTION_NODE_ROLE and not getattr(
        args, "node_ops_command", False
    ):
        allowed = (
            args.cmd == "operator"
            and getattr(args, "op_cmd", None) in {"doctor", "ensure-os", "provision-os", "ensure-root"}
        ) or args.cmd == "logs"
        if not allowed:
            _print_json(
                {
                    "ok": False,
                    "code": "command_disabled_for_execution_node",
                    "error": (
                        f"{args.cmd} is disabled when AWB_ROLE="
                        f"{EXECUTION_NODE_ROLE}"
                    ),
                },
                stderr=True,
            )
            return EXIT_FORBIDDEN
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
