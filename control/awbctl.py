#!/usr/bin/env python3
"""awbctl — control plane for Beatrice (operators, tokens, roots, profiles)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

# Allow running from repo root without install
_REPO = Path(__file__).resolve().parents[1]
_SERVER = _REPO / "server"
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.admin_service import AdminService  # noqa: E402
from awb_server.config import load_settings  # noqa: E402
from awb_server.isolation import (  # noqa: E402
    doctor_operator,
    ensure_os_tree,
    ensure_unix_user,
)
from awb_server.store import Store  # noqa: E402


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


def cmd_operator_create(args: argparse.Namespace) -> int:
    """Create operator fully provisioned (OS user + tree + default ws + pack)."""
    store, settings = _store_from_args(args)
    isolation_mode = getattr(args, "isolation_mode", None)
    if isolation_mode is None:
        isolation_mode = settings.isolation_default_mode or "os_user_sandbox"
    # --os-user is store_true; default product path auto-provisions when isolation on.
    # --no-os-user forces skip. If neither flag set, create_unix_user=None → service decides.
    if getattr(args, "force_os_user", False):
        create_unix: bool | None = True
    elif getattr(args, "no_os_user", False):
        create_unix = False
    else:
        create_unix = None
    admin = AdminService(
        store,
        settings=settings,
        public_base_url=getattr(args, "server_url", None),
    )
    try:
        res = admin.create_operator(
            args.name,
            args.display_name,
            create_default_workspace=bool(getattr(args, "default_workspace", True)),
            isolation_mode=isolation_mode,
            unix_user=getattr(args, "unix_user", None),
            unix_uid=getattr(args, "unix_uid", None),
            unix_gid=getattr(args, "unix_gid", None),
            home_dir=getattr(args, "home_dir", None),
            create_unix_user=create_unix,
            issue_connection_pack=bool(getattr(args, "issue_pack", True)),
            server_url=getattr(args, "server_url", None),
            auto_provision=True,
        )
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(json.dumps(res, indent=2, ensure_ascii=False))
    return 0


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
    """Upsert an operator's OS binding: create/update the Linux user + tree.

    Used by the Docker entrypoint so re-running with a persisted data volume
    upgrades existing operators to OS isolation instead of failing with
    'already exists'.
    """
    store, settings = _store_from_args(args)
    isolation_mode = (getattr(args, "isolation_mode", None) or "os_user_sandbox").strip().lower()
    if isolation_mode not in ("os_user", "os_user_sandbox"):
        isolation_mode = "os_user_sandbox"
    try:
        existing = store.get_operator_by_name(args.name)
        reserved = store.used_unix_uids(
            exclude_operator_id=existing.id if existing else None
        )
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
    root = (settings.operators_root / args.name).resolve()
    home_dir = getattr(args, "home_dir", None) or str(root / "home")
    op = store.get_operator_by_name(args.name)
    admin = AdminService(store, settings=settings)
    if op is None:
        try:
            res = admin.create_operator(
                args.name,
                args.display_name,
                create_default_workspace=True,
                isolation_mode=isolation_mode,
                unix_user=user,
                unix_uid=uid,
                unix_gid=gid,
                home_dir=home_dir,
                create_unix_user=True,
                issue_connection_pack=False,
                auto_provision=True,
            )
            print(json.dumps(res, indent=2, ensure_ascii=False))
            return 0 if res.get("provisioned", True) else 1
        except ValueError as e:
            print(f"error: {e}", file=sys.stderr)
            return 1
    try:
        updated = store.set_operator_isolation(
            op.id,
            isolation_mode=isolation_mode,
            unix_user=user,
            unix_uid=uid,
            unix_gid=gid,
            home_dir=home_dir,
            created_unix=True,
        )
        op = updated or op
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    res = admin.provision_operator(op.name)
    print(
        json.dumps(
            {
                "name": op.name,
                "isolation_mode": op.isolation_mode,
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


def cmd_operator_list(args: argparse.Namespace) -> int:
    store, _ = _store_from_args(args)
    ops = store.list_operators()
    print(
        json.dumps(
            [
                {
                    "id": o.id,
                    "name": o.name,
                    "display_name": o.display_name,
                    "personal_root": o.personal_root,
                    "created_at": o.created_at,
                    "active": o.active,
                }
                for o in ops
            ],
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


def cmd_operator_ensure_root(args: argparse.Namespace) -> int:
    store, _ = _store_from_args(args)
    op = store.get_operator_by_name(args.name)
    if not op:
        print(f"error: unknown operator {args.name}", file=sys.stderr)
        return 1
    root = store.ensure_personal_root(op)
    print(json.dumps({"name": op.name, "personal_root": str(root)}, indent=2))
    return 0


def cmd_operator_set_active(args: argparse.Namespace) -> int:
    store, _ = _store_from_args(args)
    op = store.set_operator_active(args.name, bool(args.active))
    if not op:
        print(f"error: unknown operator {args.name}", file=sys.stderr)
        return 1
    print(
        json.dumps(
            {"name": op.name, "active": op.active},
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


def cmd_operator_reset_password(args: argparse.Namespace) -> int:
    """生成新密码（明文只打印一次），并吊销该账号全部 token（旧会话失效）。"""
    store, _ = _store_from_args(args)
    admin = AdminService(store, settings=_store_from_args(args)[1])
    res = admin.reset_operator_password(args.name)
    if not res.get("ok"):
        print(f"error: {res.get('error') or 'unknown operator'}", file=sys.stderr)
        return 1
    print(
        json.dumps(
            {
                "operator": res.get("operator"),
                "display_name": res.get("display_name"),
                "password": res.get("password"),
                "revoked_tokens": res.get("revoked_tokens"),
                "note": "password is shown once; copy it now",
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


def cmd_token_issue(args: argparse.Namespace) -> int:
    store, settings = _store_from_args(args)
    try:
        tid, plain = store.issue_token(args.operator, args.label)
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    # plaintext only once
    out = {
        "token_id": tid,
        "access_token": plain,
        "operator": args.operator,
        "label": args.label or "",
        "note": "store access_token securely; it will not be shown again",
    }
    if args.profile:
        op = store.get_operator_by_name(args.operator)
        out["client_profile"] = {
            "server_url": args.server_url
            or settings.public_base_url
            or f"http://{settings.host}:{settings.port}",
            "access_token": plain,
            "operator": args.operator,
            "display_name": op.display_name if op else args.operator,
        }
    print(json.dumps(out, indent=2, ensure_ascii=False))
    return 0


def cmd_token_list(args: argparse.Namespace) -> int:
    store, _ = _store_from_args(args)
    rows = store.list_tokens(args.operator)
    # never print hashes as secrets; only metadata
    print(json.dumps(rows, indent=2, ensure_ascii=False))
    return 0


def cmd_token_revoke(args: argparse.Namespace) -> int:
    store, _ = _store_from_args(args)
    ok = False
    if args.token_id:
        ok = store.revoke_token(args.token_id)
    elif args.token:
        ok = store.revoke_token_by_hash(args.token)
    else:
        print("error: provide --token-id or --token", file=sys.stderr)
        return 1
    if not ok:
        print("error: token not found or already revoked", file=sys.stderr)
        return 1
    print(json.dumps({"revoked": True}))
    return 0


def cmd_client_profile(args: argparse.Namespace) -> int:
    """Emit a connection pack. Requires a freshly issued token via --token."""
    store, settings = _store_from_args(args)
    op = store.get_operator_by_name(args.operator)
    if not op:
        print(f"error: unknown operator {args.operator}", file=sys.stderr)
        return 1
    if not args.token:
        print(
            "error: client-profile needs --token <plaintext> "
            "(issue with: awbctl token issue --operator NAME --profile)",
            file=sys.stderr,
        )
        return 1
    profile = {
        "server_url": args.server_url
        or settings.public_base_url
        or f"http://{settings.host}:{settings.port}",
        "access_token": args.token,
        "operator": op.name,
        "display_name": op.display_name,
    }
    print(json.dumps(profile, indent=2, ensure_ascii=False))
    return 0


def cmd_workspace_create(args: argparse.Namespace) -> int:
    store, _ = _store_from_args(args)
    op = store.get_operator_by_name(args.operator)
    if not op:
        print(f"error: unknown operator {args.operator}", file=sys.stderr)
        return 1
    try:
        w = store.create_workspace(op, args.name)
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(
        json.dumps(
            {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at},
            indent=2,
        )
    )
    return 0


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

    c = op_sub.add_parser(
        "create",
        help="create operator fully provisioned (OS user + tree + default ws + pack)",
    )
    c.add_argument("name")
    c.add_argument("--display-name", default=None)
    c.add_argument(
        "--no-default-workspace",
        dest="default_workspace",
        action="store_false",
        help="do not create default workspace",
    )
    c.add_argument(
        "--os-user",
        dest="force_os_user",
        action="store_true",
        help="force Linux user creation (default when isolation is on)",
    )
    c.add_argument(
        "--no-os-user",
        dest="no_os_user",
        action="store_true",
        help="skip Linux useradd (dev only)",
    )
    c.add_argument(
        "--pack",
        dest="issue_pack",
        action="store_true",
        help="also issue a connection pack (opt-in; product path is account login)",
    )
    c.add_argument("--server-url", default=None, help="public base URL baked into connection pack")
    c.add_argument("--isolation-mode", default=None, choices=("off", "os_user", "os_user_sandbox"))
    c.add_argument("--unix-user", default=None, help="Linux username (default awb_<name>)")
    c.add_argument("--unix-uid", type=int, default=None)
    c.add_argument("--unix-gid", type=int, default=None)
    c.add_argument("--home-dir", default=None)
    c.set_defaults(func=cmd_operator_create, default_workspace=True, issue_pack=False)

    c = op_sub.add_parser("list", help="list operators")
    c.set_defaults(func=cmd_operator_list)

    c = op_sub.add_parser("ensure-root", help="ensure personal root dirs exist")
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_ensure_root)

    c = op_sub.add_parser("set-active", help="enable/disable operator")
    c.add_argument("name")
    c.add_argument("--active", type=int, choices=(0, 1), required=True)
    c.set_defaults(func=cmd_operator_set_active)

    c = op_sub.add_parser(
        "reset-password",
        help="reset operator password (plaintext once) + revoke all tokens",
    )
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_reset_password)

    c = op_sub.add_parser("provision-os", help="create/fix the operator OS tree + doctor")
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_provision_os)

    c = op_sub.add_parser(
        "ensure-os",
        help="upsert operator OS binding (create user + tree; updates existing)",
    )
    c.add_argument("name")
    c.add_argument("--display-name", default=None)
    c.add_argument("--isolation-mode", default=None, choices=("os_user", "os_user_sandbox"))
    c.add_argument("--unix-user", default=None)
    c.add_argument("--unix-uid", type=int, default=None)
    c.add_argument("--home-dir", default=None)
    c.set_defaults(func=cmd_operator_ensure_os)

    c = op_sub.add_parser("doctor", help="run OS isolation checks for one operator")
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_doctor)

    # token
    tok = sub.add_parser("token", help="manage access tokens")
    tok_sub = tok.add_subparsers(dest="tok_cmd", required=True)

    c = tok_sub.add_parser("issue", help="issue access token (plaintext once)")
    c.add_argument("--operator", required=True)
    c.add_argument("--label", default="")
    c.add_argument("--profile", action="store_true", help="also print client_profile")
    c.add_argument("--server-url", default=None)
    c.set_defaults(func=cmd_token_issue)

    c = tok_sub.add_parser("list", help="list token metadata")
    c.add_argument("--operator", default=None)
    c.set_defaults(func=cmd_token_list)

    c = tok_sub.add_parser("revoke", help="revoke token")
    c.add_argument("--token-id", default=None)
    c.add_argument("--token", default=None, help="plaintext token")
    c.set_defaults(func=cmd_token_revoke)

    # client-profile
    c = sub.add_parser("client-profile", help="export connection pack JSON")
    c.add_argument("--operator", required=True)
    c.add_argument("--token", required=True)
    c.add_argument("--server-url", default=None)
    c.set_defaults(func=cmd_client_profile)

    # workspace (local convenience)
    ws = sub.add_parser("workspace", help="local workspace helpers")
    ws_sub = ws.add_subparsers(dest="ws_cmd", required=True)
    c = ws_sub.add_parser("create", help="create workspace under operator")
    c.add_argument("--operator", required=True)
    c.add_argument("name")
    c.set_defaults(func=cmd_workspace_create)

    # Node operations use the running Server instead of opening its database.
    node = sub.add_parser("node", help="execution-node operations via local Server API")
    node_sub = node.add_subparsers(dest="node_cmd", required=True)
    c = node_sub.add_parser("status", help="show execution node status")
    c.set_defaults(func=cmd_node_status, node_ops_command=True)

    claude = sub.add_parser("claude", help="Claude runtime diagnostics")
    claude_sub = claude.add_subparsers(dest="claude_cmd", required=True)
    c = claude_sub.add_parser("status", help="show Claude credential and runtime status")
    c.set_defaults(func=cmd_claude_status, node_ops_command=True)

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
        )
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
