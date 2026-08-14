#!/usr/bin/env python3
"""awbctl — control plane for Agent Workbench (operators, tokens, roots, profiles)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

# Allow running from repo root without install
_REPO = Path(__file__).resolve().parents[1]
_SERVER = _REPO / "server"
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.config import load_settings  # noqa: E402
from awb_server.isolation import (  # noqa: E402
    doctor_operator,
    ensure_os_tree,
    sanitize_unix_user,
)
from awb_server.store import Store  # noqa: E402


def _store_from_args(args: argparse.Namespace) -> tuple[Store, object]:
    settings = load_settings(
        getattr(args, "config", None),
        data_dir=getattr(args, "data_dir", None),
        admin_token=getattr(args, "admin_token", None),
    )
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    return Store(settings.mysql_config(), settings.operators_root), settings


def _ensure_unix_user(
    unix_user: str | None, name: str, prefix: str, uid: int | None = None
) -> tuple[str | None, int | None, int | None]:
    """Create (or bind) the per-operator Linux user automatically.

    The server runs as root (auto-provisioning model): useradd is performed
    here when the user is missing. Returns (unix_user, uid, gid).
    """
    import os

    if os.name != "posix":
        return None, None, None
    import pwd  # noqa: PLC0415
    import subprocess  # noqa: PLC0415

    user = unix_user or sanitize_unix_user(name, prefix)
    try:
        entry = pwd.getpwnam(user)
        return user, entry.pw_uid, entry.pw_gid
    except KeyError:
        pass
    cmd = ["useradd", "-m", "-s", "/usr/sbin/nologin"]
    if uid is not None:
        cmd += ["-u", str(uid)]
    cmd.append(user)
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        try:
            entry = pwd.getpwnam(user)  # may exist after group retry
            return user, entry.pw_uid, entry.pw_gid
        except KeyError as e:
            raise RuntimeError(
                f"useradd {user} failed: {proc.stderr.strip() or proc.returncode}"
            ) from e
    entry = pwd.getpwnam(user)
    return user, entry.pw_uid, entry.pw_gid


def cmd_operator_create(args: argparse.Namespace) -> int:
    store, settings = _store_from_args(args)
    isolation_mode = getattr(args, "isolation_mode", None) or "off"
    create_unix = bool(getattr(args, "os_user", False))
    unix_user = getattr(args, "unix_user", None)
    unix_uid = getattr(args, "unix_uid", None)
    unix_gid = getattr(args, "unix_gid", None)
    home_dir = getattr(args, "home_dir", None)
    if create_unix:
        isolation_mode = isolation_mode or settings.isolation_default_mode or "os_user"
        if isolation_mode != "off":
            try:
                user, uid, gid = _ensure_unix_user(
                    unix_user, args.name, settings.isolation_user_prefix, unix_uid
                )
            except RuntimeError as e:
                print(f"error: {e}", file=sys.stderr)
                return 1
            unix_user, unix_uid, unix_gid = user, uid, gid
            if not home_dir:
                root = (settings.operators_root / args.name).resolve()
                home_dir = str(root / "home")
    try:
        op = store.create_operator(
            args.name,
            args.display_name,
            isolation_mode=isolation_mode,
            unix_user=unix_user,
            unix_uid=unix_uid,
            unix_gid=unix_gid,
            home_dir=home_dir,
            created_unix=bool(create_unix),
        )
        if getattr(args, "default_workspace", True):
            try:
                store.create_workspace(op, "default")
            except ValueError:
                pass
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    if isolation_mode != "off" and unix_user and unix_uid is not None:
        try:
            ensure_os_tree(op, settings)
        except Exception as e:  # noqa: BLE001
            print(f"warning: os tree provisioning failed: {e}", file=sys.stderr)
    print(
        json.dumps(
            {
                "id": op.id,
                "name": op.name,
                "display_name": op.display_name,
                "personal_root": op.personal_root,
                "created_at": op.created_at,
                "isolation_mode": op.isolation_mode,
                "unix_user": op.unix_user,
                "unix_uid": op.unix_uid,
                "unix_gid": op.unix_gid,
                "home_dir": op.home_dir,
                "lifecycle": op.lifecycle,
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


def cmd_operator_provision_os(args: argparse.Namespace) -> int:
    store, settings = _store_from_args(args)
    op = store.get_operator_by_name(args.name)
    if not op:
        print(f"error: unknown operator {args.name}", file=sys.stderr)
        return 1
    if op.isolation_mode == "off":
        print(f"error: operator {args.name} is not os-user isolated", file=sys.stderr)
        return 1
    try:
        ensure_os_tree(op, settings)
        doc = doctor_operator(op, settings)
    except Exception as e:  # noqa: BLE001
        print(f"error: provision failed: {e}", file=sys.stderr)
        return 1
    print(
        json.dumps(
            {"name": op.name, "isolation_mode": op.isolation_mode, "doctor": doc},
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0 if doc.get("ok") else 1


def cmd_operator_ensure_os(args: argparse.Namespace) -> int:
    """Upsert an operator's OS binding: create/update the Linux user + tree.

    Used by the Docker entrypoint so re-running with a persisted data volume
    upgrades existing operators to OS isolation instead of failing with
    'already exists'.
    """
    store, settings = _store_from_args(args)
    isolation_mode = (getattr(args, "isolation_mode", None) or "os_user").strip().lower()
    if isolation_mode not in ("os_user", "os_user_sandbox"):
        isolation_mode = "os_user"
    try:
        user, uid, gid = _ensure_unix_user(
            getattr(args, "unix_user", None),
            args.name,
            settings.isolation_user_prefix,
            getattr(args, "unix_uid", None),
        )
    except RuntimeError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    if user is None:
        print(f"error: non-POSIX host cannot ensure OS isolation", file=sys.stderr)
        return 1
    root = (settings.operators_root / args.name).resolve()
    home_dir = getattr(args, "home_dir", None) or str(root / "home")
    op = store.get_operator_by_name(args.name)
    if op is None:
        try:
            op = store.create_operator(
                args.name,
                args.display_name,
                isolation_mode=isolation_mode,
                unix_user=user,
                unix_uid=uid,
                unix_gid=gid,
                home_dir=home_dir,
                created_unix=True,
            )
            try:
                store.create_workspace(op, "default")
            except ValueError:
                pass
        except ValueError as e:
            print(f"error: {e}", file=sys.stderr)
            return 1
    else:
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
    try:
        ensure_os_tree(op, settings)
        doc = doctor_operator(op, settings)
    except Exception as e:  # noqa: BLE001
        print(f"error: os tree provisioning failed: {e}", file=sys.stderr)
        return 1
    print(
        json.dumps(
            {
                "name": op.name,
                "isolation_mode": op.isolation_mode,
                "unix_user": op.unix_user,
                "unix_uid": op.unix_uid,
                "unix_gid": op.unix_gid,
                "home_dir": op.home_dir,
                "doctor_ok": doc.get("ok"),
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0 if doc.get("ok") else 1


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
    p = argparse.ArgumentParser(prog="awbctl", description="Agent Workbench control plane")
    p.add_argument("--config", default=None, help="TOML config")
    p.add_argument("--data-dir", default=None, help="data directory (operators/ file tree)")
    p.add_argument("--admin-token", default=None, help="unused for local ctl; reserved")

    sub = p.add_subparsers(dest="cmd", required=True)

    # operator
    op = sub.add_parser("operator", help="manage operators")
    op_sub = op.add_subparsers(dest="op_cmd", required=True)

    c = op_sub.add_parser("create", help="create operator + personal root")
    c.add_argument("name")
    c.add_argument("--display-name", default=None)
    c.add_argument(
        "--no-default-workspace",
        dest="default_workspace",
        action="store_false",
        help="do not create default workspace",
    )
    c.add_argument("--os-user", action="store_true", help="create a Linux user (uid isolation)")
    c.add_argument("--isolation-mode", default=None, choices=("off", "os_user", "os_user_sandbox"))
    c.add_argument("--unix-user", default=None, help="Linux username (default awb_<name>)")
    c.add_argument("--unix-uid", type=int, default=None)
    c.add_argument("--unix-gid", type=int, default=None)
    c.add_argument("--home-dir", default=None)
    c.set_defaults(func=cmd_operator_create, default_workspace=True)

    c = op_sub.add_parser("list", help="list operators")
    c.set_defaults(func=cmd_operator_list)

    c = op_sub.add_parser("ensure-root", help="ensure personal root dirs exist")
    c.add_argument("name")
    c.set_defaults(func=cmd_operator_ensure_root)

    c = op_sub.add_parser("set-active", help="enable/disable operator")
    c.add_argument("name")
    c.add_argument("--active", type=int, choices=(0, 1), required=True)
    c.set_defaults(func=cmd_operator_set_active)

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

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
