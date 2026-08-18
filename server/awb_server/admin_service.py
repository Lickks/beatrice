from __future__ import annotations

from pathlib import Path
from typing import Any

from .config import Settings
from .isolation import (
    allocate_unix_uid,
    doctor_operator,
    ensure_unix_user,
    repair_os_tree,
)
from .store import UNCHANGED, Operator, Store, new_initial_password


class AdminService:
    """Single orchestration layer for admin mutations (Web + future remote ctl)."""

    def __init__(
        self,
        store: Store,
        *,
        public_base_url: str | None = None,
        settings: Settings | None = None,
        ccmgr: Any | None = None,
        process_registry: Any | None = None,
    ) -> None:
        self.store = store
        self.settings = settings or Settings()
        self.public_base_url = (public_base_url or "").rstrip("/") or None
        self.ccmgr = ccmgr
        self.procs = process_registry
        self.limiter = None

    def _repair_operator_tree(
        self,
        op: Operator,
        settings: Settings | None = None,
    ) -> None:
        repair_os_tree(
            op,
            settings or self.settings,
            workspace_paths=[Path(workspace.path) for workspace in self.store.list_workspaces(op)],
        )

    def _stop_operator_runtime(self, op: Operator) -> dict[str, Any]:
        """Stop the operator's live processes + cc-mgr daemon.

        Called on suspend/archive so a deactivated operator cannot keep running
        turns (burning subscription quota) or leave orphaned processes.
        """
        stopped: dict[str, Any] = {"killed_turns": 0, "ccmgr_daemon": False}
        if self.procs is not None:
            stopped["killed_turns"] = self.procs.kill_operator(op.id)
        if self.ccmgr is not None:
            try:
                stopped["ccmgr_daemon"] = self.ccmgr.stop_daemon(op.id)
            except Exception:  # noqa: BLE001
                stopped["ccmgr_daemon"] = False
        return stopped

    def create_operator(
        self,
        name: str,
        display_name: str | None = None,
        *,
        create_default_workspace: bool = True,
        isolation_mode: str | None = None,
        unix_user: str | None = None,
        unix_uid: int | None = None,
        unix_gid: int | None = None,
        home_dir: str | None = None,
        credential_mode: str | None = None,
        create_unix_user: bool | None = None,
        issue_connection_pack: bool = False,
        server_url: str | None = None,
        auto_provision: bool = True,
        workspace_quota_bytes: int | None = None,
    ) -> dict[str, Any]:
        """Create an operator account fully ready for product use.

        Product contract (isolation on + POSIX + root server):
          1. MySQL operators row (+ 系统生成一次性初始密码，仅本次返回明文)
          2. personal_root + workspaces/
          3. Linux user (useradd) + uid/gid bound
          4. ensure_os_tree (home/.claude/tmp, workspaces, state → 0700 op-owned)
          5. default workspace ``default`` (op-owned)

        Fail closed on OS isolation hosts: half-provisioned accounts are not returned.
        Non-POSIX / isolation off: skip OS user steps, still create root + default ws.
        Connection pack issuance is opt-in (automation); product path is account login.
        """
        from . import platform_settings as platset

        mode = (
            isolation_mode or platset.isolation_default_mode() or self.settings.isolation_default_mode
        ).strip().lower()
        if mode not in ("off", "os_user", "os_user_sandbox"):
            mode = "off"
        cred = (credential_mode or self.settings.credential_default_mode).strip().lower()
        if cred not in ("inherit", "operator_file", "operator_env"):
            cred = "inherit"
        # OS isolation is a no-op on non-POSIX hosts: keep the operator usable in
        # dev/demo but never pretend it is OS-isolated.
        if mode != "off":
            import os

            if os.name != "posix":
                mode = "off"

        # Default: when isolation is on, always create/bind the OS user.
        # Explicit create_unix_user=False allows tests/dev to skip useradd.
        if create_unix_user is None:
            create_unix_user = mode != "off"

        op_unix_user = unix_user
        op_home = home_dir
        op_uid = unix_uid
        op_gid = unix_gid
        created_unix = False
        provision: dict[str, Any] | None = None

        if mode != "off" and create_unix_user:
            # Resolve / create Linux user BEFORE persisting so we never store a
            # half-bound identity without a real passwd entry.
            try:
                user, uid, gid = ensure_unix_user(
                    name,
                    prefix=self.settings.isolation_user_prefix,
                    unix_user=unix_user,
                    unix_uid=unix_uid,
                    reserved_uids=self.store.used_unix_uids(),
                    uid_min=self.settings.isolation_uid_min,
                    uid_max=self.settings.isolation_uid_max,
                )
            except Exception as e:  # noqa: BLE001
                code = getattr(e, "code", "isolation_useradd_failed")
                raise ValueError(f"{code}: {e}") from e
            op_unix_user, op_uid, op_gid = user, uid, gid
            if not op_home:
                # Prefer personal_root/home (not distro /home/<user>); tree is
                # owned via ensure_os_tree after the operators row exists.
                root_preview = (self.settings.operators_root / name.strip()).resolve()
                op_home = str(root_preview / "home")
            created_unix = True

        op = self.store.create_operator(
            name,
            display_name,
            isolation_mode=mode,
            unix_user=op_unix_user,
            unix_uid=op_uid,
            unix_gid=op_gid,
            home_dir=op_home,
            credential_mode=cred,
            created_unix=created_unix,
            workspace_quota_bytes=workspace_quota_bytes,
        )
        # 账号登录主路径：建号即生成一次性初始密码（明文只出现在本次返回值里）。
        initial_password = new_initial_password()
        self.store.set_operator_password(op.name, initial_password)

        # Full OS tree + ownership right after create (not a separate admin click).
        if mode != "off" and auto_provision and op.unix_user and op.unix_uid is not None:
            try:
                self._repair_operator_tree(op)
                doctor = doctor_operator(op, self.settings, store=self.store)
                provision = {"ok": doctor.get("ok"), "doctor": doctor}
                if not doctor.get("ok"):
                    # Soft note: account exists; caller sees doctor failures.
                    provision["warning"] = "os tree provisioned but doctor reported issues"
            except Exception as e:  # noqa: BLE001
                # Fail closed for product isolation: do not hand out a pack that
                # will write to $HOME/docs because workspaces are root-owned.
                raise ValueError(
                    f"isolation_provision_failed: {e}"
                ) from e

        ws = None
        if create_default_workspace:
            try:
                w = self.store.create_workspace(op, "default")
                ws = {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}
            except ValueError:
                existing = self.store.get_workspace(op, "default")
                if existing:
                    ws = {
                        "id": existing.id,
                        "name": existing.name,
                        "path": existing.path,
                        "created_at": existing.created_at,
                    }
            # Re-chown workspace tree after create (upload path also chowns files).
            if (
                ws
                and mode != "off"
                and op.unix_uid is not None
                and op.unix_gid is not None
            ):
                try:
                    from .fs import chown_path_to_operator, chown_tree_to_operator

                    chown_path_to_operator(
                        Path(ws["path"]),
                        uid=op.unix_uid,
                        gid=op.unix_gid,
                        mode=0o755,
                    )
                    chown_tree_to_operator(
                        Path(ws["path"]),
                        uid=op.unix_uid,
                        gid=op.unix_gid,
                    )
                except Exception:
                    pass

        # Refresh operator row in case ensure_os_tree / store updated paths.
        op = self.store.get_operator(op.id) or op
        out: dict[str, Any] = {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
            "default_workspace": ws,
            "isolation_mode": op.isolation_mode,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "home_dir": op.home_dir,
            "credential_mode": op.credential_mode,
            "lifecycle": op.lifecycle,
            "created_unix": op.created_unix,
            "provisioned": bool(
                mode == "off"
                or (
                    op.unix_user
                    and op.unix_uid is not None
                    and provision is not None
                    and provision.get("ok")
                )
            ),
            "initial_password": initial_password,
        }
        if provision is not None:
            out["provision"] = provision
        # Connection pack is opt-in (automation); product path is account login.
        if issue_connection_pack:
            pack = self.issue_token_pack(
                op.name,
                label="connection-pack",
                server_url=server_url,
                with_claim=False,
            )
            out["connection_pack"] = pack
        return out

    def provision_operator(self, name_or_id: str, *, settings: Settings | None = None) -> dict[str, Any]:
        """Create/fix the operator OS tree (home/workspaces/state owners+modes).

        Prefer create_operator(auto_provision=True) for new accounts. This remains
        for re-fix / doctor-fix after host useradd or volume restore.
        When unix identity is missing but isolation is on, attempts useradd first.
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        settings = settings or self.settings
        mode = (op.isolation_mode or "off").strip().lower()
        if mode != "off" and (not op.unix_user or op.unix_uid is None or op.unix_gid is None):
            try:
                user, uid, gid = ensure_unix_user(
                    op.name,
                    prefix=settings.isolation_user_prefix,
                    unix_user=op.unix_user,
                    unix_uid=op.unix_uid,
                    reserved_uids=self.store.used_unix_uids(exclude_operator_id=op.id),
                    uid_min=settings.isolation_uid_min,
                    uid_max=settings.isolation_uid_max,
                )
                home = op.home_dir or str(Path(op.personal_root).resolve() / "home")
                op = self.store.set_operator_isolation(
                    op.id,
                    isolation_mode=mode,
                    unix_user=user,
                    unix_uid=uid,
                    unix_gid=gid,
                    home_dir=home,
                    created_unix=True,
                ) or op
            except Exception as e:  # noqa: BLE001
                return {
                    "ok": False,
                    "code": getattr(e, "code", "isolation_useradd_failed"),
                    "error": str(e),
                }
        try:
            self._repair_operator_tree(op, settings)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "code": getattr(e, "code", "isolation_error"), "error": str(e)}
        doctor = doctor_operator(op, settings, store=self.store)
        return {"ok": doctor.get("ok"), "operator": op.name, "doctor": doctor}

    def operator_doctor(self, name_or_id: str, *, settings: Settings | None = None) -> dict[str, Any]:
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        return doctor_operator(op, settings or self.settings, store=self.store)

    def set_operator_isolation(
        self,
        name_or_id: str,
        *,
        isolation_mode: str | None = None,
        unix_user: str | None = None,
        unix_uid: int | None = None,
        unix_gid: int | None = None,
        home_dir: str | None = None,
        created_unix: bool = False,
    ) -> dict[str, Any]:
        """Bind an admin-created Linux user to an operator (Web admin path).

        The admin creates the unix user on the host first; this only records the
        binding and (when provision requested) fixes the OS tree ownership. If
        uid/gid are omitted we resolve them from the host's passwd.
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        mode = (isolation_mode or op.isolation_mode or "off").strip().lower()
        if mode not in ("off", "os_user", "os_user_sandbox"):
            mode = "off"
        user = unix_user or op.unix_user
        uid, gid = unix_uid, unix_gid
        if mode != "off" and uid is not None:
            peers = [
                peer
                for peer in self.store.find_operators_by_unix_uid(int(uid))
                if peer.id != op.id
            ]
            if peers:
                names = ", ".join(peer.name for peer in peers)
                return {
                    "ok": False,
                    "code": "isolation_uid_conflict",
                    "error": f"uid {int(uid)} is already bound to {names}",
                }
        if mode != "off":
            import os

            if os.name != "posix":
                # Explicit admin binding to an OS user cannot work on a non-POSIX
                # host; fail closed instead of silently recording a fake identity.
                return {
                    "ok": False,
                    "code": "isolation_not_posix",
                    "error": "OS isolation requires a POSIX host",
                }
        if mode != "off" and user and (uid is None or gid is None):
            import pwd  # noqa: PLC0415

            try:
                entry = pwd.getpwnam(user)
                uid, gid = entry.pw_uid, entry.pw_gid
            except KeyError:
                return {
                    "ok": False,
                    "code": "unix_user_missing",
                    "error": f"unix user {user!r} does not exist; create it first "
                    "(sudo useradd -m -s /usr/sbin/nologin -u <uid> {user})",
                }
        home = home_dir or op.home_dir
        if mode != "off" and not home:
            home = str(Path(op.personal_root).resolve() / "home")
        try:
            updated = self.store.set_operator_isolation(
                op.id,
                isolation_mode=mode,
                unix_user=user,
                unix_uid=uid,
                unix_gid=gid,
                home_dir=home,
                created_unix=created_unix,
            )
        except ValueError as e:
            return {"ok": False, "code": "bad_params", "error": str(e)}
        if not updated:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        return {
            "ok": True,
            "name": updated.name,
            "isolation_mode": updated.isolation_mode,
            "unix_user": updated.unix_user,
            "unix_uid": updated.unix_uid,
            "unix_gid": updated.unix_gid,
            "home_dir": updated.home_dir,
            "lifecycle": updated.lifecycle,
        }

    def suspend_operator(self, name_or_id: str, *, reason: str = "") -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "suspended")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        return {"ok": True, "name": op.name, "lifecycle": op.lifecycle, "stopped": stopped}

    def resume_operator(self, name_or_id: str) -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "active")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        return {"ok": True, "name": op.name, "lifecycle": op.lifecycle}

    def archive_operator(self, name_or_id: str) -> dict[str, Any]:
        op = self.store.set_operator_lifecycle(name_or_id, "archived")
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        # Drop the Linux binding so the uid can be reused and the unique index
        # stays valid. The on-disk tree is left in place for later cleanup.
        if op.unix_uid is not None or op.unix_user:
            cleared = self.store.set_operator_isolation(
                op.id,
                isolation_mode=op.isolation_mode,
                unix_user=None,
                unix_uid=None,
                unix_gid=None,
                home_dir=op.home_dir,
                created_unix=False,
            )
            op = cleared or op
        return {
            "ok": True,
            "name": op.name,
            "lifecycle": op.lifecycle,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "stopped": stopped,
        }

    def delete_operator(self, name_or_id: str) -> dict[str, Any]:
        """物理删除账号：停 runtime → 删 DB 行（含 usage）→ 删 personal_root → userdel。

        不可恢复。Web 端必须先二次确认并展示后果（工作区文件、连接包/token、
        会话与用量记录全部永久删除）。删除前先归档/导出需要保留的数据。
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        stopped = self._stop_operator_runtime(op)
        deleted = self.store.delete_operator(op.id)
        # 磁盘树：失败不抛（DB 已删），结果里报告，管理员可手动清理。
        root = Path(op.personal_root).resolve()
        removed_root = False
        root_error = ""
        if root.exists():
            try:
                import shutil

                shutil.rmtree(root)
                removed_root = True
            except OSError as e:
                root_error = str(e)
        userdel_ok = False
        userdel_error = ""
        if op.unix_user:
            try:
                from .isolation import remove_unix_user

                userdel_ok = remove_unix_user(op.unix_user)
                if not userdel_ok:
                    userdel_error = f"userdel {op.unix_user} 失败（用户不存在或非 POSIX）"
            except Exception as e:  # noqa: BLE001
                userdel_error = f"userdel {op.unix_user} 失败: {e}"
        return {
            "ok": True,
            "name": op.name,
            "deleted_operator_id": op.id,
            "removed_personal_root": removed_root,
            "personal_root_error": root_error or None,
            "userdel_ok": userdel_ok,
            "userdel_error": userdel_error or None,
            "stopped": stopped,
        }

    def rebind_operator_unix(
        self,
        name_or_id: str,
        *,
        unix_uid: int | None = None,
    ) -> dict[str, Any]:
        """Give an operator a fresh unused uid, create the Linux user, chown tree."""
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        mode = (op.isolation_mode or "off").strip().lower()
        if mode == "off":
            return {"ok": False, "code": "isolation_off", "error": "operator isolation is off"}
        reserved = self.store.used_unix_uids(exclude_operator_id=op.id)
        target_uid = unix_uid
        if target_uid is None:
            target_uid = allocate_unix_uid(
                reserved=reserved,
                uid_min=self.settings.isolation_uid_min,
                uid_max=self.settings.isolation_uid_max,
            )
        try:
            user, uid, gid = ensure_unix_user(
                op.name,
                prefix=self.settings.isolation_user_prefix,
                unix_user=op.unix_user,
                unix_uid=int(target_uid),
                reserved_uids=reserved,
                uid_min=self.settings.isolation_uid_min,
                uid_max=self.settings.isolation_uid_max,
            )
        except Exception as e:  # noqa: BLE001
            return {
                "ok": False,
                "code": getattr(e, "code", "isolation_useradd_failed"),
                "error": str(e),
            }
        home = op.home_dir or str(Path(op.personal_root).resolve() / "home")
        updated = self.store.set_operator_isolation(
            op.id,
            isolation_mode=mode,
            unix_user=user,
            unix_uid=uid,
            unix_gid=gid,
            home_dir=home,
            created_unix=True,
        )
        op = updated or op
        try:
            self._repair_operator_tree(op)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "code": getattr(e, "code", "isolation_error"), "error": str(e)}
        return {
            "ok": True,
            "name": op.name,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "previous_reserved": sorted(reserved),
        }

    def repair_duplicate_unix_uids(self) -> dict[str, Any]:
        """Keep the oldest binding per colliding uid; reallocate the rest."""
        by_uid: dict[int, list[Operator]] = {}
        for op in self.store.list_operators():
            if op.unix_uid is None:
                continue
            by_uid.setdefault(int(op.unix_uid), []).append(op)
        repaired: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []
        for uid, ops in sorted(by_uid.items()):
            if len(ops) < 2:
                continue
            ops.sort(key=lambda item: (item.created_at or "", item.name))
            keep = ops[0]
            for op in ops[1:]:
                res = self.rebind_operator_unix(op.id)
                item = {
                    "name": op.name,
                    "from_uid": uid,
                    "keep": keep.name,
                    "ok": bool(res.get("ok")),
                    "to_uid": res.get("unix_uid"),
                    "error": res.get("error"),
                }
                if res.get("ok"):
                    repaired.append(item)
                else:
                    errors.append(item)
        self.store.ensure_unix_uid_unique_index()
        return {
            "ok": not errors,
            "repaired": repaired,
            "errors": errors,
        }

    def reconcile_operator_unix_users(self) -> dict[str, Any]:
        """Recreate missing Linux users from operators table bindings.

        Container passwd is ephemeral; MySQL + /data persist. After a recreate
        we must useradd every isolated operator, not just lab alice/bob.
        """
        import os

        created: list[dict[str, Any]] = []
        skipped: list[str] = []
        errors: list[dict[str, Any]] = []
        if os.name != "posix":
            return {"ok": True, "created": created, "skipped": skipped, "errors": errors}
        for op in self.store.list_operators():
            mode = (op.isolation_mode or "off").strip().lower()
            if mode == "off" or not op.unix_user or op.unix_uid is None:
                skipped.append(op.name)
                continue
            if op.lifecycle == "archived":
                skipped.append(op.name)
                continue
            reserved = self.store.used_unix_uids(exclude_operator_id=op.id)
            try:
                user, uid, gid = ensure_unix_user(
                    op.name,
                    prefix=self.settings.isolation_user_prefix,
                    unix_user=op.unix_user,
                    unix_uid=int(op.unix_uid),
                    reserved_uids=reserved,
                    uid_min=self.settings.isolation_uid_min,
                    uid_max=self.settings.isolation_uid_max,
                )
            except Exception as e:  # noqa: BLE001
                errors.append(
                    {
                        "name": op.name,
                        "code": getattr(e, "code", "isolation_useradd_failed"),
                        "error": str(e),
                    }
                )
                continue
            if uid != op.unix_uid or gid != op.unix_gid or user != op.unix_user:
                home = op.home_dir or str(Path(op.personal_root).resolve() / "home")
                updated = self.store.set_operator_isolation(
                    op.id,
                    isolation_mode=mode,
                    unix_user=user,
                    unix_uid=uid,
                    unix_gid=gid,
                    home_dir=home,
                    created_unix=True,
                )
                op = updated or op
            try:
                self._repair_operator_tree(op)
            except Exception as e:  # noqa: BLE001
                errors.append(
                    {
                        "name": op.name,
                        "code": getattr(e, "code", "isolation_error"),
                        "error": str(e),
                    }
                )
                continue
            created.append({"name": op.name, "unix_user": user, "unix_uid": uid})
        return {
            "ok": not errors,
            "created": created,
            "skipped": skipped,
            "errors": errors,
        }

    def list_operators(self) -> list[dict[str, Any]]:
        return self.store.operator_counts()

    def get_operator(self, name_or_id: str) -> dict[str, Any] | None:
        from . import quota as quota_mod

        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return None
        tokens = self.store.list_tokens(op.name)
        workspaces = [
            {
                "id": w.id,
                "name": w.name,
                "path": w.path,
                "created_at": w.created_at,
                "usage_bytes": quota_mod.cached_usage(w.path) if w.path else 0,
            }
            for w in self.store.list_workspaces(op)
        ]
        sessions = self.store.list_sessions(op)
        doctor = doctor_operator(op, self.settings, store=self.store)

        quota = quota_mod.quota_status(op, self.settings)
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
            "created_at": op.created_at,
            "active": op.active,
            "lifecycle": op.lifecycle,
            "isolation_mode": op.isolation_mode,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "home_dir": op.home_dir,
            "credential_mode": op.credential_mode,
            "workspace_quota_bytes": op.workspace_quota_bytes,
            "workspace_quota_enabled": quota["workspace_quota_enabled"],
            "workspace_quota_limit": quota["workspace_quota_limit"],
            "workspace_usage_bytes": quota["workspace_usage_bytes"],
            "workspace_quota_used_percent": quota["workspace_quota_used_percent"],
            "doctor": doctor,
            "tokens": tokens,
            "workspaces": workspaces,
            "sessions": sessions[:50],
        }

    def update_operator(
        self,
        name_or_id: str,
        *,
        display_name: str | None = None,
        workspace_quota_bytes: int | None | object = UNCHANGED,
    ) -> dict[str, Any] | None:
        if workspace_quota_bytes is not UNCHANGED and workspace_quota_bytes is not None:
            from .platform_settings import WORKSPACE_QUOTA_BYTES_MAX

            n = int(workspace_quota_bytes)
            if n < 0 or n > WORKSPACE_QUOTA_BYTES_MAX:
                raise ValueError(f"workspace_quota_bytes must be 0-{WORKSPACE_QUOTA_BYTES_MAX}")
            workspace_quota_bytes = n
        op = self.store.update_operator(
            name_or_id,
            display_name=display_name,
            workspace_quota_bytes=workspace_quota_bytes,
        )
        if not op:
            return None
        return {
            "id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "active": op.active,
            "workspace_quota_bytes": op.workspace_quota_bytes,
        }

    def set_active(self, name_or_id: str, active: bool) -> dict[str, Any] | None:
        op = self.store.set_operator_active(name_or_id, active)
        if not op:
            return None
        return {"name": op.name, "active": op.active}

    def issue_token_pack(
        self,
        operator_name: str,
        *,
        label: str = "",
        server_url: str | None = None,
    ) -> dict[str, Any]:
        tid, plain = self.store.issue_token(operator_name, label)
        op = self.store.get_operator_by_name(operator_name)
        assert op is not None
        base = (server_url or self.public_base_url or "").rstrip("/")
        if not base:
            base = "http://127.0.0.1:8788"
        profile = {
            "server_url": base,
            "access_token": plain,
            "operator": op.name,
            "display_name": op.display_name,
        }
        # Persist pack so admin UI can re-open the same JSON later.
        self.store.set_token_profile(tid, profile)
        return {
            "token_id": tid,
            "access_token": plain,
            "operator": op.name,
            "label": label or "",
            "client_profile": profile,
        }

    def reset_operator_password(self, name_or_id: str) -> dict[str, Any]:
        """生成新密码并设置；联动吊销该账号全部 token（旧会话立即失效）。

        忘记密码/两边都忘了的场景统一走这里：不依赖旧密码，生成新密码返回
        明文一次（关闭后只能再次重置），并踢掉全部旧登录会话。
        """
        op = self.store.get_operator_by_name(name_or_id) or self.store.get_operator(name_or_id)
        if not op:
            return {"ok": False, "code": "not_found", "error": "operator not found"}
        password = new_initial_password()
        self.store.set_operator_password(op.name, password)
        revoked = self.store.revoke_all_tokens(op.name)
        return {
            "ok": True,
            "operator": op.name,
            "display_name": op.display_name,
            "password": password,
            "revoked_tokens": revoked,
        }

    def revoke_token(self, token_id: str) -> bool:
        return self.store.revoke_token(token_id)

    def revoke_all_tokens(self, operator_name: str) -> int:
        return self.store.revoke_all_tokens(operator_name)

    def rotate_pack(
        self,
        operator_name: str,
        *,
        label: str = "rotate",
        server_url: str | None = None,
    ) -> dict[str, Any]:
        """Revoke all tokens for operator then issue a fresh token pack."""
        revoked = self.revoke_all_tokens(operator_name)
        pack = self.issue_token_pack(
            operator_name,
            label=label or "rotate",
            server_url=server_url,
        )
        pack["revoked_count"] = revoked
        return pack

    def operator_usage(
        self, operator_name: str, *, days: int = 30
    ) -> dict[str, Any] | None:
        return self.store.operator_usage(operator_name, days=days)

    def usage_overview(
        self, *, days: int = 30, start_date: str | None = None, end_date: str | None = None
    ) -> dict[str, Any]:
        return self.store.usage_overview(
            days=days, start_date=start_date, end_date=end_date
        )

    def public_base_url_info(self) -> dict[str, Any]:
        from . import platform_settings as platset

        return {
            "public_base_url": platset.public_base_url() or self.public_base_url or "http://127.0.0.1:8788",
            "isolation_default_mode": platset.isolation_default_mode(),
        }

    def create_workspace(self, operator_name: str, name: str) -> dict[str, Any]:
        op = self.store.get_operator_by_name(operator_name)
        if not op:
            raise ValueError(f"unknown operator: {operator_name}")
        w = self.store.create_workspace(op, name)
        return {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at, "operator": op.name}

    def stats(self) -> dict[str, Any]:
        return self.store.admin_stats()

    # ------------------------------------------------------------------ #
    # Platform engine auth (gateway | claude_subscription)
    # ------------------------------------------------------------------ #

    def engine_auth_get(self) -> dict[str, Any]:
        from . import engine_auth
        from . import models as modelsmod

        st = engine_auth.status()
        out = st.to_public()
        # Catalog summary for the admin UI (no secrets).
        try:
            catalog = modelsmod.list_models()
            out["catalog"] = {
                "source": catalog.get("source"),
                "default_model": catalog.get("default_model"),
                "model_count": len(catalog.get("models") or []),
                "model_ids": [m.get("id") for m in (catalog.get("models") or [])[:20]],
                "error": catalog.get("error"),
            }
        except Exception as e:  # noqa: BLE001
            out["catalog"] = {"error": str(e)}
        return out

    def engine_auth_set(self, mode: str) -> dict[str, Any]:
        from . import engine_auth
        from . import gateway_proxy as gp
        from .isolation import get_gateway_proxy, set_gateway_proxy

        prev = engine_auth.get_mode()
        new_mode = engine_auth.set_mode(mode, actor="admin")
        restarted = 0
        if self.ccmgr is not None and prev != new_mode:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        # Subscription is native OAuth (no local proxy). Gateway keeps the lab
        # key proxy so operator children never see the real ANTHROPIC_API_KEY.
        proxy_note = "unchanged"
        if prev != new_mode and getattr(self.settings, "isolation_gateway_proxy", True):
            old = get_gateway_proxy()
            if old is not None:
                try:
                    old.stop()
                except Exception:  # noqa: BLE001
                    pass
            set_gateway_proxy(None)
            if new_mode == engine_auth.MODE_SUBSCRIPTION:
                proxy_note = "subscription_direct_oauth"
            else:
                bind_host = getattr(self.settings, "isolation_gateway_proxy_host", "127.0.0.1")
                bind_port = int(getattr(self.settings, "isolation_gateway_proxy_port", 0) or 0)
                new_proxy = None
                try:
                    new_proxy = gp.start_from_env(
                        bind_host=bind_host, bind_port=bind_port
                    )
                except Exception as e:  # noqa: BLE001
                    proxy_note = f"proxy_restart_failed:{e}"
                    new_proxy = None
                set_gateway_proxy(new_proxy)
                if new_proxy is not None:
                    proxy_note = f"proxy={new_proxy.purpose}:{new_proxy.listen_url}"
                elif proxy_note == "unchanged":
                    proxy_note = "proxy_unavailable"
        st = engine_auth.status()
        out = st.to_public()
        out["daemons_stopped"] = restarted
        out["proxy"] = proxy_note
        out["note"] = (
            "cc-mgr daemons stopped; next operator activity will respawn with the new auth mode"
            if restarted
            else "mode updated"
        )
        return out

    def claude_auth_update(self, oauth: Any) -> dict[str, Any]:
        from . import engine_auth

        engine_auth.save_oauth(oauth, actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        st = engine_auth.status()
        out = st.to_public()
        out["daemons_stopped"] = restarted
        return out

    def claude_auth_sync_host(self) -> dict[str, Any]:
        """Pull Claude login from Server host ~/.claude into platform store."""
        from . import engine_auth
        from .isolation import get_gateway_proxy, set_gateway_proxy

        meta = engine_auth.sync_from_host_login(actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        # Subscription never uses the local auth proxy. If a leftover
        # subscription/gateway proxy is still registered, drop it so children
        # spawn with native CLAUDE_CODE_OAUTH_TOKEN instead of dummy BASE_URL.
        if engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            cur = get_gateway_proxy()
            if cur is not None:
                try:
                    cur.stop()
                except Exception:  # noqa: BLE001
                    pass
                set_gateway_proxy(None)
        st = engine_auth.status()
        out = st.to_public()
        out["daemons_stopped"] = restarted
        out["synced"] = meta
        return out

    def claude_auth_clear(self) -> dict[str, Any]:
        from . import engine_auth

        engine_auth.clear_oauth(actor="admin")
        restarted = 0
        if self.ccmgr is not None and engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            try:
                restarted = int(self.ccmgr.stop_all() or 0)
            except Exception:  # noqa: BLE001
                restarted = 0
        st = engine_auth.status()
        out = st.to_public()
        out["daemons_stopped"] = restarted
        return out

    def claude_auth_verify(self) -> dict[str, Any]:
        """Best-effort credential check (no secret echo)."""
        from . import engine_auth

        st = engine_auth.status()
        result: dict[str, Any] = st.to_public()
        if st.mode == engine_auth.MODE_GATEWAY:
            result["verify"] = {
                "ok": st.ready,
                "kind": "gateway_env",
                "detail": "gateway base+key present" if st.ready else st.error,
            }
            return result
        oauth = engine_auth.load_oauth(refresh_if_needed=True)
        if not oauth:
            result["verify"] = {
                "ok": False,
                "kind": "subscription",
                "detail": "no credentials",
            }
            return result
        # Presence + optional refresh is enough for phase-1 verify.
        result["verify"] = {
            "ok": True,
            "kind": "subscription",
            "detail": "credentials loaded"
            + (" (refresh available)" if oauth.get("refreshToken") else " (access only)"),
            "token_fingerprint": engine_auth.public_subscription_meta(oauth).get(
                "token_fingerprint"
            ),
        }
        return result

    # ------------------------------------------------------------------ #
    # Platform settings (public URL / gateway / model / policy)
    # ------------------------------------------------------------------ #

    def _restart_gateway_proxy(self) -> str:
        from . import engine_auth
        from . import gateway_proxy as gp
        from .isolation import get_gateway_proxy, set_gateway_proxy

        if not getattr(self.settings, "isolation_gateway_proxy", True):
            return "proxy_disabled"
        old = get_gateway_proxy()
        if old is not None:
            try:
                old.stop()
            except Exception:  # noqa: BLE001
                pass
            set_gateway_proxy(None)
        if engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
            return "subscription_direct_oauth"
        bind_host = getattr(self.settings, "isolation_gateway_proxy_host", "127.0.0.1")
        bind_port = int(getattr(self.settings, "isolation_gateway_proxy_port", 0) or 0)
        try:
            new_proxy = gp.start_from_env(bind_host=bind_host, bind_port=bind_port)
        except Exception as e:  # noqa: BLE001
            set_gateway_proxy(None)
            return f"proxy_restart_failed:{e}"
        set_gateway_proxy(new_proxy)
        if new_proxy is None:
            return "proxy_unavailable"
        return f"proxy={new_proxy.purpose}:{new_proxy.listen_url}"

    def _stop_all_daemons(self) -> int:
        if self.ccmgr is None:
            return 0
        try:
            return int(self.ccmgr.stop_all() or 0)
        except Exception:  # noqa: BLE001
            return 0

    def _probe_gateway(self, *, force_refresh: bool = False) -> dict[str, Any]:
        from . import models as modelsmod

        models, err = modelsmod._fetch_gateway_models(force_refresh=force_refresh)
        return {
            "ok": bool(models) and not err,
            "model_count": len(models or []),
            "model_ids": [m.get("id") for m in (models or [])[:20]],
            "error": err,
        }

    def model_catalog_refresh(self) -> dict[str, Any]:
        from . import models as modelsmod

        catalog = modelsmod.list_models(force_refresh=True)
        source = str(catalog.get("source") or "")
        return {
            "catalog": catalog,
            "auth_mode": catalog.get("auth_mode"),
            "source": source,
            "stale": "stale" in source,
            "error": catalog.get("error"),
        }

    def model_connection_test(self, model_id: str) -> dict[str, Any]:
        from .model_connection_test import test_model_connection

        return test_model_connection(model_id)

    def platform_settings_get(self, *, refresh_subscription: bool = False) -> dict[str, Any]:
        from . import engine_auth
        from . import models as modelsmod
        from . import platform_settings as platset

        out = platset.snapshot()
        st = engine_auth.status()
        out["engine"] = st.to_public()
        try:
            catalog = modelsmod.list_models()
            out["catalog"] = {
                "source": catalog.get("source"),
                "default_model": catalog.get("default_model"),
                "model_count": len(catalog.get("models") or []),
                "model_ids": [m.get("id") for m in (catalog.get("models") or [])[:40]],
                "models": catalog.get("models") or [],
                "error": catalog.get("error"),
            }
        except Exception as e:  # noqa: BLE001
            out["catalog"] = {"error": str(e), "models": [], "model_ids": []}
        try:
            out["subscription_catalog"] = engine_auth.subscription_catalog_meta(
                force_refresh=refresh_subscription
            )
        except Exception as e:  # noqa: BLE001
            out["subscription_catalog"] = {"error": str(e), "models": [], "model_ids": []}
        return out

    def platform_settings_set(self, patch: dict[str, Any]) -> dict[str, Any]:
        from . import models as modelsmod
        from . import platform_settings as platset

        changed = platset.apply_patch(patch or {}, actor="admin")
        platset.apply_to_environ()
        platset.apply_live(settings=self.settings, limiter=self.limiter, admin=self)

        gateway_touch = any(
            k in changed
            for k in ("gateway_base_url", "gateway_api_key", "gateway_default_model")
        )
        gateway_catalog_touch = any(
            k in changed for k in ("gateway_base_url", "gateway_api_key")
        )
        ccmgr_touch = any(
            k in changed
            for k in (
                "ccmgr_max_live_sessions",
                "ccmgr_session_idle_ms",
                "ccmgr_idle_reap_interval_ms",
            )
        )
        proxy_note = "unchanged"
        if gateway_touch:
            proxy_note = self._restart_gateway_proxy()
        restarted = 0
        if gateway_touch or ccmgr_touch:
            restarted = self._stop_all_daemons()

        probe = None
        if gateway_catalog_touch:
            modelsmod.invalidate_gateway_models_cache()
            probe = self._probe_gateway(force_refresh=True)
        out = self.platform_settings_get()
        out["changed"] = changed
        out["daemons_stopped"] = restarted
        out["proxy"] = proxy_note
        out["probe"] = probe
        bits = []
        if changed:
            bits.append("已保存 " + "、".join(changed))
        else:
            bits.append("没有需要写入的字段")
        if restarted:
            bits.append(f"已停 {restarted} 个 cc-mgr daemon")
        probe = out.get("probe")
        if isinstance(probe, dict):
            if probe.get("ok"):
                bits.append(f"网关探测成功（{probe.get('model_count') or 0} 个模型）")
            elif probe.get("error"):
                bits.append(f"网关探测失败：{probe.get('error')}")
        out["note"] = " · ".join(bits)
        return out

    def model_overrides_get(self) -> dict[str, Any]:
        from . import platform_settings as platset

        out = self.platform_settings_get()
        out["model_overrides"] = platset.model_overrides()
        return out

    def model_override_set(self, params: dict[str, Any]) -> dict[str, Any]:
        from . import platform_settings as platset

        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ValueError("model_id required")
        ctx_raw = params.get("context_window")
        context_window = None
        if ctx_raw is not None and str(ctx_raw).strip() != "":
            try:
                context_window = int(ctx_raw)
            except (TypeError, ValueError) as e:
                raise ValueError("context_window must be an int") from e
        display_name = params.get("display_name")
        display_name = str(display_name).strip() if display_name is not None else ""
        # 推理强度档位（可选）。efforts 空列表 = 显式清除自定义档位（回落网关/启发式）。
        efforts_raw = params.get("efforts")
        efforts: list[str] | None = None
        if efforts_raw is not None:
            if not isinstance(efforts_raw, list) or not all(
                isinstance(e, str) and e.strip() for e in efforts_raw
            ):
                raise ValueError("efforts must be a list of effort ids")
            efforts = [e.strip() for e in efforts_raw]
        default_effort_raw = params.get("default_effort")
        default_effort: str | None = None
        if default_effort_raw is not None:
            if not isinstance(default_effort_raw, str):
                raise ValueError("default_effort must be a string")
            default_effort = default_effort_raw.strip()
        if (
            context_window is None
            and not display_name
            and efforts is None
            and default_effort is None
        ):
            raise ValueError("context_window / display_name / efforts / default_effort required")
        platset.set_model_override(
            model_id,
            context_window=context_window,
            display_name=display_name or None,
            efforts=efforts,
            default_effort=default_effort,
            actor="admin",
        )
        out = self.platform_settings_get()
        out["model_overrides"] = platset.model_overrides()
        out["note"] = f"已保存模型 {model_id}"
        return out

    def model_override_delete(self, params: dict[str, Any]) -> dict[str, Any]:
        from . import platform_settings as platset

        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ValueError("model_id required")
        removed = platset.delete_model_override(model_id, actor="admin")
        out = self.platform_settings_get()
        out["model_overrides"] = platset.model_overrides()
        out["note"] = (
            f"已删除模型 {model_id} 的手动配置" if removed else f"模型 {model_id} 无手动配置"
        )
        return out
