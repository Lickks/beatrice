from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

from . import fs as fsmod
from . import models as modelsmod
from .admin_service import AdminService
from .auth import AuthContext, require_admin, require_operator
from .ccmgr import CcMgrError, CcMgrHost
from .resource_snapshot import ResourceSnapshotService
from .runtime_claude import TurnRuntime
from .store import UNCHANGED, Store
from . import worktree as worktree_mod


class RpcError(Exception):
    def __init__(self, message: str, code: str = "rpc_error", http_status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.http_status = http_status


def is_deletable_learn_workspace(name: str) -> bool:
    """蒸馏临时工作区才能删，用户项目不能走这条 RPC。"""
    return bool(name) and name.startswith("learn-")


def _params(params: Any) -> dict[str, Any]:
    if params is None:
        return {}
    if not isinstance(params, dict):
        raise RpcError("params must be object", "bad_params")
    return params


class RpcRouter:
    def __init__(
        self,
        store: Store,
        runtime: TurnRuntime | None = None,
        ccmgr: CcMgrHost | None = None,
        admin: AdminService | None = None,
        *,
        enable_admin_rpc: bool = True,
        settings: Any | None = None,
    ) -> None:
        self.store = store
        self.runtime = runtime
        self.ccmgr = ccmgr
        self.admin = admin
        self.settings = settings or (admin.settings if admin is not None else None)
        if self.settings is None:
            from .config import Settings

            self.settings = Settings()
        self.enable_admin_rpc = enable_admin_rpc
        self.resources = ResourceSnapshotService(store, self.settings, ccmgr)
        self._methods: dict[str, Callable[[AuthContext, dict[str, Any]], Any]] = {
            "whoami": self.whoami,
            "workspace_list": self.workspace_list,
            "workspace_create": self.workspace_create,
            "workspace_delete": self.workspace_delete,
            "workspace_get": self.workspace_get,
            "workspace_exec": self.workspace_exec,
            "review_evidence": self.review_evidence,
            "fs_list": self.fs_list,
            "fs_tree": self.fs_tree,
            "fs_read": self.fs_read,
            "fs_write": self.fs_write,
            "fs_write_bytes": self.fs_write_bytes,
            "fs_mkdir": self.fs_mkdir,
            "fs_rename": self.fs_rename,
            "fs_delete": self.fs_delete,
            "fs_extract_archive": self.fs_extract_archive,
            "skill_list": self.skill_list,
            "skill_install": self.skill_install,
            "skill_install_package": self.skill_install_package,
            "skill_uninstall": self.skill_uninstall,
            "plugin_list": self.plugin_list,
            "plugin_install_package": self.plugin_install_package,
            "plugin_uninstall": self.plugin_uninstall,
            "plugin_set_enabled": self.plugin_set_enabled,
            "skill_read": self.skill_read,
            "skill_list_files": self.skill_list_files,
            "skill_write": self.skill_write,
            "session_list": self.session_list,
            "session_create": self.session_create,
            "session_get": self.session_get,
            "session_set_resume": self.session_set_resume,
            "workflow_progress_get": self.workflow_progress_get,
            "session_compact": self.session_compact,
            "worktree_detect": self.worktree_detect,
            "worktree_branches": self.worktree_branches,
            "worktree_suggest_name": self.worktree_suggest_name,
            "worktree_create": self.worktree_create,
            "worktree_remove": self.worktree_remove,
            "turn_start": self.turn_start,
            "turn_get": self.turn_get,
            "turn_interrupt": self.turn_interrupt,
            "usage_report": self.usage_report,
            "operator_usage": self.operator_usage,
            "approval_resolve": self.approval_resolve,
            "admin_stats": self.admin_stats,
            "admin_resource_snapshot": self.admin_resource_snapshot,
            "admin_operator_list": self.admin_operator_list,
            "admin_operator_create": self.admin_operator_create,
            "admin_operator_get": self.admin_operator_get,
            "admin_operator_update": self.admin_operator_update,
            "admin_operator_set_active": self.admin_operator_set_active,
            "admin_operator_provision": self.admin_operator_provision,
            "admin_operator_doctor": self.admin_operator_doctor,
            "admin_operator_set_isolation": self.admin_operator_set_isolation,
            "admin_operator_suspend": self.admin_operator_suspend,
            "admin_operator_resume": self.admin_operator_resume,
            "admin_operator_archive": self.admin_operator_archive,
            "admin_operator_delete": self.admin_operator_delete,
            "admin_operator_reset_password": self.admin_operator_reset_password,
            "admin_token_list": self.admin_token_list,
            "admin_token_issue": self.admin_token_issue,
            "admin_token_revoke": self.admin_token_revoke,
            "admin_token_revoke_all": self.admin_token_revoke_all,
            "admin_token_rotate": self.admin_token_rotate,
            "admin_operator_usage": self.admin_operator_usage,
            "admin_usage_overview": self.admin_usage_overview,
            "admin_public_base_url": self.admin_public_base_url,
            "admin_workspace_list": self.admin_workspace_list,
            "admin_workspace_create": self.admin_workspace_create,
            "admin_session_list": self.admin_session_list,
            "admin_engine_auth_get": self.admin_engine_auth_get,
            "admin_engine_auth_set": self.admin_engine_auth_set,
            "admin_claude_auth_update": self.admin_claude_auth_update,
            "admin_claude_auth_sync_host": self.admin_claude_auth_sync_host,
            "admin_claude_auth_clear": self.admin_claude_auth_clear,
            "admin_claude_auth_verify": self.admin_claude_auth_verify,
            "admin_platform_settings_get": self.admin_platform_settings_get,
            "admin_platform_settings_set": self.admin_platform_settings_set,
            "admin_model_catalog_refresh": self.admin_model_catalog_refresh,
            "admin_model_connection_test": self.admin_model_connection_test,
            "admin_client_release_list": self.admin_client_release_list,
            "admin_client_release_get": self.admin_client_release_get,
            "admin_client_release_save": self.admin_client_release_save,
            "admin_client_release_publish": self.admin_client_release_publish,
            "admin_client_release_withdraw": self.admin_client_release_withdraw,
            "admin_model_overrides_get": self.admin_model_overrides_get,
            "admin_model_override_set": self.admin_model_override_set,
            "admin_model_override_delete": self.admin_model_override_delete,
            "model_list": self.model_list,
            "issue_list": self.issue_list,
            "issue_get": self.issue_get,
            "issue_create": self.issue_create,
            "agent_capabilities": self.agent_capabilities,
            "ccmgr_status": self.ccmgr_status,
            "ccmgr_ensure": self.ccmgr_ensure,
        }
        if not enable_admin_rpc:
            self._methods = {
                name: handler
                for name, handler in self._methods.items()
                if not name.startswith("admin_")
            }

    def set_runtime(self, runtime: TurnRuntime) -> None:
        self.runtime = runtime

    def set_ccmgr(self, ccmgr: CcMgrHost) -> None:
        self.ccmgr = ccmgr

    def dispatch(self, ctx: AuthContext, method: str, params: Any) -> Any:
        handler = self._methods.get(method)
        if not handler:
            status = 404 if method.startswith("admin_") and not self.enable_admin_rpc else 400
            raise RpcError(f"unknown method {method}", "unknown_method", status)
        return handler(ctx, _params(params))

    # --- models / capabilities (gateway probe) ---

    def model_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        return modelsmod.list_models()

    def agent_capabilities(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        agent = str(params.get("agent") or params.get("agent_kind") or "claude-code").strip()
        if not agent:
            agent = "claude-code"
        return modelsmod.agent_capabilities(agent)

    # --- identity ---

    def whoami(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        if ctx.kind == "admin":
            return {"kind": "admin", "role": "admin"}
        require_operator(ctx)
        op = ctx.operator
        assert op is not None
        return {
            "kind": "operator",
            "operator_id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
        }

    # --- usage ---

    def operator_usage(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Operator 查自己的模型用量（桌面端用量面板读回）。

        admin_operator_usage 是管理员口径（可查任意 operator）；这里是
        登录 operator 只读自己的汇总 + 日序列 + 近期 turn。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        days = int(params.get("days") or 30)
        data = self.store.operator_usage(ctx.operator.name, days=days)
        if not data:
            raise RpcError("operator not found", "not_found", 404)
        return data

    # --- workspace ---

    def issue_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        from . import gitlab_issues

        return gitlab_issues.list_issues(ctx.operator)

    def issue_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        from . import gitlab_issues

        try:
            number = int(params.get("number") or 0)
        except (TypeError, ValueError) as e:
            raise RpcError("number required", "bad_params") from e
        return gitlab_issues.get_issue(ctx.operator, number)

    def issue_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        from . import gitlab_issues

        public_name = params.get("public_name")
        return gitlab_issues.create_issue(
            ctx.operator,
            title=str(params.get("title") or ""),
            body=str(params.get("body") or params.get("description") or ""),
            issue_type=str(params.get("type") or ""),
            public_name=str(public_name).strip() if isinstance(public_name, str) else None,
        )

    def workspace_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        items = self.store.list_workspaces(ctx.operator)
        return {
            "workspaces": [
                {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}
                for w in items
            ]
        }

    def workspace_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        try:
            w = self.store.create_workspace(ctx.operator, name)
        except ValueError as e:
            raise RpcError(str(e), "workspace_error") from e
        return {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}

    def workspace_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """删除蒸馏临时工作区。只允许 ``learn-*``，防止误删用户项目。"""
        require_operator(ctx)
        assert ctx.operator is not None
        key = str(params.get("name") or params.get("id") or "").strip()
        if not key:
            raise RpcError("name or id required", "bad_params")
        w = self.store.get_workspace(ctx.operator, key)
        if not w:
            raise RpcError("workspace not found", "not_found", 404)
        if not is_deletable_learn_workspace(w.name):
            raise RpcError("only learn-* workspaces can be deleted", "forbidden", 403)
        try:
            deleted = self.store.delete_workspace(ctx.operator, w.id)
        except ValueError as e:
            raise RpcError(str(e), "workspace_error") from e
        if not deleted:
            raise RpcError("workspace not found", "not_found", 404)
        return {"id": deleted.id, "name": deleted.name, "deleted": True}

    def workspace_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        key = str(params.get("name") or params.get("id") or "").strip()
        if not key:
            raise RpcError("name or id required", "bad_params")
        w = self.store.get_workspace(ctx.operator, key)
        if not w:
            raise RpcError("workspace not found", "not_found", 404)
        return {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}

    def workspace_exec(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """One-shot workspace shell for desktop /cmd. Isolation matches /term."""
        require_operator(ctx)
        assert ctx.operator is not None
        from .config import Settings
        from .workspace_exec import run_workspace_command

        cmd = str(params.get("cmd") or params.get("cmdLine") or params.get("command") or "")
        rel = str(params.get("cwd") or params.get("path") or "")
        settings = self.admin.settings if self.admin is not None else Settings()
        root = self._workspace_root(ctx, params)
        return run_workspace_command(
            settings,
            ctx.operator,
            root,
            cmd,
            rel_cwd=rel,
        )

    def review_evidence(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """AWB /review 第一眼 git 证据（status + 带上限 diff，脱敏）。

        params: workspace / workspace_name（必填），cwd / path 可选（工作区相对
        子目录，工作树会话传 `.cindy-worktrees/<name>`）。返回结构对齐桌面
        ReviewWorkspaceEvidence，桌面直接喂给 buildReviewPrompt。
        """
        root = self._workspace_root(ctx, params)
        rel = str(params.get("cwd") or params.get("path") or "").strip()
        target = root
        if rel and rel not in (".", "/"):
            try:
                target = fsmod.resolve_under(
                    root,
                    rel,
                    personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
                )
            except fsmod.FsError as e:
                raise RpcError(e.message, e.code) from e
        from .review_evidence import collect_git_evidence

        try:
            return collect_git_evidence(target)
        except Exception as e:  # noqa: BLE001 —— 证据读取尽力而为，失败给摘要而非 500
            return {
                "dirty": False,
                "total_files": 0,
                "staged_files": 0,
                "unstaged_files": 0,
                "untracked_files": 0,
                "disabled_reason": "unknown",
                "disabled_message": str(e)[:500],
                "diffs": {"staged": [], "unstaged": []},
                "capped": {"staged": None, "unstaged": None},
                "sensitive_files_omitted": 0,
                "branch": None,
                "head_oid": None,
                "branch_name": None,
                "repo_root": None,
                "is_git_repo": False,
            }

    # --- fs ---

    def _workspace_root(self, ctx: AuthContext, params: dict[str, Any]) -> Path:
        require_operator(ctx)
        assert ctx.operator is not None
        ws_key = str(params.get("workspace") or params.get("workspace_name") or "").strip()
        if not ws_key:
            raise RpcError("workspace required", "bad_params")
        w = self.store.get_workspace(ctx.operator, ws_key)
        if not w:
            raise RpcError("workspace not found", "not_found", 404)
        root = Path(w.path).resolve()
        personal = Path(ctx.operator.personal_root).resolve()
        try:
            root.relative_to(personal)
        except ValueError as e:
            raise RpcError("workspace outside personal root", "fs_path_escape") from e
        try:
            fsmod.assert_not_operator_state(root, personal)
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        return root

    def fs_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        try:
            return fsmod.fs_list(
                root,
                rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def fs_tree(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """One-shot workspace walk for desktop @ / finder (cap + ignore)."""
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        cap = params.get("cap")
        max_depth = params.get("max_depth")
        try:
            return fsmod.fs_tree(
                root,
                rel=rel,
                cap=int(cap) if cap is not None else fsmod.FS_TREE_MAX_ITEMS,
                max_depth=int(max_depth)
                if max_depth is not None
                else fsmod.FS_TREE_MAX_DEPTH,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        except (TypeError, ValueError) as e:
            raise RpcError("invalid cap/max_depth", "bad_params") from e

    def fs_read(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        if not rel:
            raise RpcError("path required", "bad_params")
        try:
            return fsmod.fs_read(
                root,
                rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def _owner_ids(self, ctx: AuthContext) -> tuple[int | None, int | None]:
        """Operator unix uid/gid so Claude (non-root) can write workspace files."""
        op = ctx.operator
        if op is None:
            return None, None
        return op.unix_uid, op.unix_gid

    def _quota_check(self, ctx: AuthContext, delta: int = 0) -> None:
        """L1 gate: reject writes that would push the personal workspace over quota."""
        if ctx.operator is None:
            return
        from . import quota as quota_mod

        try:
            quota_mod.ensure_can_write(ctx.operator, self.settings, delta=delta)
        except quota_mod.QuotaError as e:
            raise RpcError(e.message, e.code, 403) from e

    def _quota_invalidate(self, ctx: AuthContext) -> None:
        """Drop the cached usage after a server-side write/delete changes size."""
        if ctx.operator is None:
            return
        from . import quota as quota_mod

        quota_mod.invalidate(ctx.operator.personal_root)

    @staticmethod
    def _payload_delta(raw: Any) -> int:
        """Approx decoded byte length of a base64 string / bytes payload."""
        if isinstance(raw, (bytes, bytearray)):
            return len(raw)
        if isinstance(raw, str):
            import base64

            try:
                return len(base64.b64decode(raw))
            except Exception:
                return len(raw)
        return 0

    def fs_write(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        if "content" not in params:
            raise RpcError("content required", "bad_params")
        content = params.get("content")
        if not isinstance(content, str):
            raise RpcError("content must be string", "bad_params")
        self._quota_check(ctx, len(content.encode("utf-8")))
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.fs_write(
                root,
                rel,
                content,
                owner_uid=uid,
                owner_gid=gid,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def fs_write_bytes(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Write base64-encoded binary content into workspace path."""
        import base64

        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        if not rel:
            raise RpcError("path required", "bad_params")
        b64 = params.get("content_base64")
        if b64 is None:
            b64 = params.get("content")
        if not isinstance(b64, str):
            raise RpcError("content_base64 required (base64 string)", "bad_params")
        try:
            data = base64.b64decode(b64, validate=False)
        except Exception as e:
            raise RpcError("invalid base64 content", "bad_params") from e
        # soft cap: 50 MiB decoded (multipart upload preferred for larger)
        if len(data) > 50 * 1024 * 1024:
            raise RpcError("file too large for fs_write_bytes (max 50MiB)", "fs_too_large", 413)
        self._quota_check(ctx, len(data))
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.fs_write_bytes(
                root,
                rel,
                data,
                owner_uid=uid,
                owner_gid=gid,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def fs_mkdir(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        uid, gid = self._owner_ids(ctx)
        try:
            return fsmod.fs_mkdir(
                root,
                rel,
                owner_uid=uid,
                owner_gid=gid,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def fs_rename(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        from_rel = str(params.get("from_path") or params.get("from") or "")
        to_rel = str(params.get("to_path") or params.get("to") or "")
        if not from_rel or not to_rel:
            raise RpcError("from_path and to_path required", "bad_params")
        try:
            return fsmod.fs_rename(
                root,
                from_rel,
                to_rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            status = 409 if e.code == "fs_target_exists" else 400
            if e.code == "fs_not_found":
                status = 404
            raise RpcError(e.message, e.code, status) from e

    def fs_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        try:
            result = fsmod.fs_delete(
                root,
                rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def fs_extract_archive(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Extract a workspace-relative .zip into the workspace (optionally under dest_prefix)."""
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or params.get("archive") or "").strip()
        if not rel:
            raise RpcError("path required (workspace-relative .zip)", "bad_params")
        dest_prefix = str(params.get("dest_prefix") or params.get("dest") or "").strip()
        delete_archive = bool(params.get("delete_archive") or params.get("delete") or False)
        # 解压体积不可预估：已超限直接拒绝，未超限由 L2/L3 兜底。
        self._quota_check(ctx, 0)
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.fs_extract_archive(
                root,
                rel,
                dest_prefix=dest_prefix,
                delete_archive=delete_archive,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
                owner_uid=uid,
                owner_gid=gid,
            )
        except fsmod.FsError as e:
            status = 413 if e.code == "fs_too_large" else 400
            if e.code == "fs_not_found":
                status = 404
            raise RpcError(e.message, e.code, status) from e
        self._quota_invalidate(ctx)
        return result

    # --- sessions / turns ---

    def session_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        return {"sessions": self.store.list_sessions(ctx.operator)}

    def session_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        ws_key = str(params.get("workspace") or params.get("workspace_name") or "").strip()
        if not ws_key:
            raise RpcError("workspace required", "bad_params")
        w = self.store.get_workspace(ctx.operator, ws_key)
        if not w:
            raise RpcError("workspace not found", "not_found", 404)
        title = str(params.get("title") or "")
        engine = str(params.get("engine") or "claude")
        try:
            return self.store.create_session(ctx.operator, w, title=title, engine=engine)
        except ValueError as e:
            raise RpcError(str(e), "session_error") from e

    def session_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        sid = str(params.get("session_id") or params.get("id") or "").strip()
        if not sid:
            raise RpcError("session_id required", "bad_params")
        s = self.store.get_session(ctx.operator, sid)
        if not s:
            raise RpcError("session not found", "not_found", 404)
        return s

    def workflow_progress_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Read a Claude workflow ``wf_*.json`` from the operator Claude home.

        Desktop ``/workflows`` and AgentTaskCard use this on AWB sessions
        (``remoteHostId === 'awb'``) because the record lives in the container
        ``CLAUDE_CONFIG_DIR``, not the operator's laptop ``~/.claude``.

        Returns ``{"progress": <tree>|null}`` so the HTTP RPC envelope can
        still carry a result when the file is missing (desktop then falls
        back to the live event-stream card).
        """
        from .runtime_claude import normalize_claude_resume_id
        from . import workflow_progress as wfprog

        require_operator(ctx)
        assert ctx.operator is not None
        task_id = str(params.get("task_id") or params.get("taskId") or "").strip()
        if not task_id:
            raise RpcError("task_id required", "bad_params")

        sid = str(params.get("session_id") or params.get("id") or "").strip()
        working_dir = str(params.get("working_dir") or params.get("workingDir") or "").strip()
        sdk_session_id = normalize_claude_resume_id(
            params.get("sdk_session_id") or params.get("sdkSessionId")
        )

        if sid:
            sess = self.store.get_session(ctx.operator, sid)
            if not sess:
                raise RpcError("session not found", "not_found", 404)
            ws_path = str(sess.get("workspace_path") or "").strip()
            if ws_path:
                working_dir = ws_path
            if not sdk_session_id:
                sdk_session_id = normalize_claude_resume_id(sess.get("resume_id"))

        config_dir = wfprog.resolve_claude_config_dir(ctx.operator.home_dir)
        if config_dir is None or not working_dir:
            return {"progress": None}
        return {
            "progress": wfprog.read_workflow_progress_for_session(
                config_dir,
                working_dir,
                sdk_session_id,
                task_id,
            )
        }

    # --- git worktree (Cindy-parity isolation inside a workspace) ---

    def worktree_detect(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Probe the workspace root for git/worktree eligibility (DetectCwdResp)."""
        root = self._workspace_root(ctx, params)
        try:
            return worktree_mod.detect(root)
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def worktree_branches(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        try:
            return worktree_mod.list_branches(root)
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def worktree_suggest_name(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        try:
            return {"name": worktree_mod.suggest_name(root)}
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def worktree_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Create a managed worktree ``<ws>/.cindy-worktrees/<name>`` (branch cindy/<name>)."""
        root = self._workspace_root(ctx, params)
        name = str(params.get("name") or "").strip()
        source_branch = str(params.get("source_branch") or "").strip() or "HEAD"
        # git worktree add 会全量 checkout：已超限直接拒绝，避免瞬间写爆配额。
        self._quota_check(ctx, 0)
        uid, gid = self._owner_ids(ctx)
        try:
            result = worktree_mod.create(root, name, source_branch, uid=uid, gid=gid)
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e
        self._quota_invalidate(ctx)
        return result

    def worktree_remove(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Remove a managed worktree directory; keep its cindy/<name> branch."""
        root = self._workspace_root(ctx, params)
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        try:
            return {"removed": worktree_mod.remove(root, name)}
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def session_set_resume(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Bind a real Claude SDK session uuid onto an AWB session row.

        Desktop original-path (cc-mgr / remote SDK) learns the Claude resume id
        from SDK ``session_id`` events. Persist it here for Server-side resume
        bookkeeping. Product ring compact is desktop claude-input, not this RPC;
        ``session_compact`` remains LEGACY TurnRuntime.

        Passing an explicit ``resume_id: null`` (or empty string) **clears** the
        binding instead of setting one — desktop ``/clear`` uses this so the next
        message starts a fresh Claude session instead of resuming a stale uuid
        (``No conversation found`` → SDK crash → socket hang up).
        """
        from .runtime_claude import normalize_claude_resume_id

        require_operator(ctx)
        assert ctx.operator is not None
        sid = str(params.get("session_id") or params.get("id") or "").strip()
        if not sid:
            raise RpcError("session_id required", "bad_params")
        s = self.store.get_session(ctx.operator, sid)
        if not s:
            raise RpcError("session not found", "not_found", 404)
        raw = params.get(
            "resume_id", params.get("resumeId", params.get("sdk_session_id"))
        )
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            self.store.update_session(
                sid, clear_resume_id=True, operator_id=ctx.operator.id
            )
            return {"id": sid, "resume_id": None, "updated": True, "cleared": True}
        resume = normalize_claude_resume_id(raw)
        if not resume:
            raise RpcError("real Claude resume_id required", "bad_params")
        prev = normalize_claude_resume_id(s.get("resume_id"))
        if prev == resume:
            return {"id": sid, "resume_id": resume, "updated": False}
        self.store.update_session(sid, resume_id=resume, operator_id=ctx.operator.id)
        return {"id": sid, "resume_id": resume, "updated": True}

    def session_compact(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """LEGACY TurnRuntime compact (real resume required). Product ring compact is desktop claude-input."""
        require_operator(ctx)
        assert ctx.operator is not None
        if not self.runtime:
            raise RpcError("runtime not configured", "runtime_missing", 500)
        sid = str(params.get("session_id") or params.get("id") or "").strip()
        if not sid:
            raise RpcError("session_id required", "bad_params")
        sess = self.store.get_session(ctx.operator, sid)
        if not sess:
            raise RpcError("session not found", "not_found", 404)
        instructions = params.get("instructions")
        if instructions is not None and not isinstance(instructions, str):
            raise RpcError("instructions must be a string", "bad_params")
        model = str(params.get("model") or "").strip() or None
        permission_mode = str(
            params.get("permission_mode") or params.get("permissionMode") or ""
        ).strip() or None
        result = self.runtime.compact_session(
            ctx.operator,
            sess,
            instructions=instructions if isinstance(instructions, str) else None,
            model=model,
            permission_mode=permission_mode,
        )
        if result.get("code") == "turn_busy":
            raise RpcError(str(result.get("error") or "turn busy"), "turn_busy", 409)
        return result

    def _operator_home(self, ctx: AuthContext) -> Path:
        """Operator personal HOME (skills default install target)."""
        require_operator(ctx)
        assert ctx.operator is not None
        op = ctx.operator
        if op.home_dir:
            return Path(op.home_dir).expanduser().resolve()
        return (Path(op.personal_root).resolve() / "home")

    def _optional_workspace_root(self, ctx: AuthContext, params: dict[str, Any]) -> Path | None:
        """Workspace root when ``workspace`` is provided; None otherwise."""
        require_operator(ctx)
        assert ctx.operator is not None
        ws_key = str(params.get("workspace") or params.get("workspace_name") or "").strip()
        if not ws_key:
            return None
        return self._workspace_root(ctx, params)

    def skill_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """List operator personal (+ optional workspace) Claude skills/commands.

        Default scope is **user** (``$HOME/.claude/{skills,commands}`` under the
        operator personal root). Pass ``scopes: ["user","project"]`` and a
        ``workspace`` to also include workspace project skills. Project wins on
        name collision (same as local palette-scanner).
        """
        require_operator(ctx)
        assert ctx.operator is not None
        raw_scopes = params.get("scopes")
        scopes: list[str] | None
        if raw_scopes is None:
            # Default: personal always; add project when workspace is present.
            ws_hint = str(params.get("workspace") or params.get("workspace_name") or "").strip()
            scopes = ["user", "project"] if ws_hint else ["user"]
        elif isinstance(raw_scopes, str):
            scopes = [raw_scopes]
        elif isinstance(raw_scopes, (list, tuple)):
            scopes = [str(s) for s in raw_scopes]
        else:
            raise RpcError("scopes must be string or string[]", "bad_params")

        workspace_root: Path | None = None
        if any(str(s).strip().lower() in ("project", "workspace") for s in scopes):
            workspace_root = self._optional_workspace_root(ctx, params)
            # Workspace missing but project requested: still return personal.
            if workspace_root is None and "user" not in {
                str(s).strip().lower() for s in scopes
            }:
                scopes = ["user", *scopes]

        try:
            return fsmod.list_claude_skills(
                workspace_root,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                scopes=scopes,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_install(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Install a skill into operator personal HOME by default.

        params:
          - skill_md (required): full SKILL.md text
          - name?: override folder/name (else frontmatter name)
          - scope?: ``user`` (default) | ``project``
          - workspace?: required when scope=project
          - overwrite?: bool (default false)
        """
        require_operator(ctx)
        assert ctx.operator is not None
        skill_md = params.get("skill_md") or params.get("content")
        if not isinstance(skill_md, str) or not skill_md.strip():
            raise RpcError("skill_md required", "bad_params")
        scope = str(params.get("scope") or "user").strip().lower() or "user"
        name = params.get("name")
        overwrite = bool(params.get("overwrite") or False)
        workspace_root: Path | None = None
        if scope in ("project", "workspace"):
            workspace_root = self._optional_workspace_root(ctx, params)
            if workspace_root is None:
                raise RpcError("workspace required for project scope", "bad_params")
        uid, gid = self._owner_ids(ctx)
        try:
            # Ensure personal skill dirs exist before write.
            fsmod.ensure_claude_skill_dirs(
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                owner_uid=uid,
                owner_gid=gid,
            )
            return fsmod.install_claude_skill(
                name=str(name).strip() if name else None,
                skill_md=skill_md,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                workspace_root=workspace_root,
                scope=scope,
                overwrite=overwrite,
                owner_uid=uid,
                owner_gid=gid,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def _personal_home_kwargs(self, ctx: AuthContext) -> dict[str, Any]:
        assert ctx.operator is not None
        uid, gid = self._owner_ids(ctx)
        return {
            "personal_root": Path(ctx.operator.personal_root),
            "home_dir": Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            "owner_uid": uid,
            "owner_gid": gid,
        }

    def skill_install_package(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Install a zip skill package into operator personal HOME."""
        require_operator(ctx)
        assert ctx.operator is not None
        archive = params.get("archive_base64") or params.get("archive")
        if not archive:
            raise RpcError("archive_base64 required", "bad_params")
        name = params.get("name")
        overwrite = bool(params.get("overwrite") or False)
        self._quota_check(ctx, self._payload_delta(archive))
        try:
            result = fsmod.install_claude_skill_package(
                archive=archive if isinstance(archive, (bytes, str)) else str(archive),
                name=str(name).strip() if name else None,
                overwrite=overwrite,
                **self._personal_home_kwargs(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def skill_uninstall(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        try:
            return fsmod.uninstall_claude_skill(
                name=name,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def plugin_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        try:
            return fsmod.list_claude_plugins(
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def plugin_install_package(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        archive = params.get("archive_base64") or params.get("archive")
        if not archive:
            raise RpcError("archive_base64 required", "bad_params")
        name = params.get("name")
        overwrite = bool(params.get("overwrite") or False)
        self._quota_check(ctx, self._payload_delta(archive))
        try:
            result = fsmod.install_claude_plugin_package(
                archive=archive if isinstance(archive, (bytes, str)) else str(archive),
                name=str(name).strip() if name else None,
                overwrite=overwrite,
                **self._personal_home_kwargs(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def plugin_uninstall(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        try:
            return fsmod.uninstall_claude_plugin(
                name=name,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def plugin_set_enabled(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        try:
            return fsmod.set_claude_plugin_enabled(
                name=name,
                enabled=bool(params.get("enabled")),
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_read(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        if not path:
            raise RpcError("path required", "bad_params")
        try:
            return fsmod.read_personal_skill_file(
                path,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                strip_frontmatter=bool(params.get("strip_frontmatter")),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_list_files(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        if not path:
            raise RpcError("path required", "bad_params")
        try:
            return fsmod.list_personal_skill_dir(
                path,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_write(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        if not path:
            raise RpcError("path required", "bad_params")
        if "content" not in params or not isinstance(params.get("content"), str):
            raise RpcError("content required", "bad_params")
        self._quota_check(ctx, len(params["content"].encode("utf-8")))
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.write_personal_skill_file(
                path,
                params["content"],
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                owner_uid=uid,
                owner_gid=gid,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def turn_start(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        if not self.runtime:
            raise RpcError("runtime not configured", "runtime_missing", 500)
        # Circuit breaker (docs/隔离说明.md §9): isolation degraded ⇒ no
        # new turns until an admin doctor passes and reactivates the operator.
        if (ctx.operator.lifecycle or "").strip().lower() == "isolation_degraded":
            raise RpcError(
                "operator isolation degraded; run admin doctor to repair",
                "isolation_degraded",
                403,
            )
        sid = str(params.get("session_id") or "").strip()
        message = params.get("message")
        if not sid:
            raise RpcError("session_id required", "bad_params")
        if not isinstance(message, str) or not message.strip():
            raise RpcError("message required", "bad_params")
        sess = self.store.get_session(ctx.operator, sid)
        if not sess:
            raise RpcError("session not found", "not_found", 404)
        if sess.get("status") == "running":
            raise RpcError("session already has a running turn", "turn_busy")
        try:
            turn = self.store.create_turn(ctx.operator, sid, message)
        except ValueError as e:
            raise RpcError(str(e), "turn_error") from e
        # Optional per-turn overrides from desktop session prefs.
        model = str(params.get("model") or "").strip() or None
        permission_mode = str(
            params.get("permission_mode") or params.get("permissionMode") or ""
        ).strip() or None
        plan_mode_raw = params.get("plan_mode")
        if plan_mode_raw is None:
            plan_mode_raw = params.get("planMode")
        plan_mode = False
        if isinstance(plan_mode_raw, bool):
            plan_mode = plan_mode_raw
        elif isinstance(plan_mode_raw, (int, float)):
            plan_mode = bool(plan_mode_raw)
        elif isinstance(plan_mode_raw, str):
            plan_mode = plan_mode_raw.strip().lower() in ("1", "true", "yes", "on")
        if model:
            turn["model"] = model
        if permission_mode:
            turn["permission_mode"] = permission_mode
        if plan_mode:
            # LEGACY TurnRuntime plan turn: permission-mode=plan for this turn only.
            turn["plan_mode"] = True
            turn["permission_mode"] = "plan"
        # refresh session for workspace_path
        sess = self.store.get_session(ctx.operator, sid)
        assert sess is not None
        self.runtime.start_turn(ctx.operator, sess, turn)
        return {
            "turn_id": turn["id"],
            "session_id": sid,
            "status": turn["status"],
            "created_at": turn["created_at"],
            "model": turn.get("model"),
            "permission_mode": turn.get("permission_mode"),
            "plan_mode": bool(turn.get("plan_mode")),
        }

    def turn_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        tid = str(params.get("turn_id") or params.get("id") or "").strip()
        if not tid:
            raise RpcError("turn_id required", "bad_params")
        t = self.store.get_turn(ctx.operator, tid)
        if not t:
            raise RpcError("turn not found", "not_found", 404)
        return t

    def turn_interrupt(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        if not self.runtime:
            raise RpcError("runtime not configured", "runtime_missing", 500)
        tid = str(params.get("turn_id") or "").strip()
        if not tid:
            raise RpcError("turn_id required", "bad_params")
        t = self.store.get_turn(ctx.operator, tid)
        if not t:
            raise RpcError("turn not found", "not_found", 404)
        ok = self.runtime.interrupt(tid)
        return {"turn_id": tid, "interrupt_signaled": ok}

    def usage_report(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Operator reports one product turn's model usage (cc-mgr / desktop path)."""
        require_operator(ctx)
        assert ctx.operator is not None

        def _int(v: Any) -> int:
            try:
                n = int(v or 0)
                return n if n >= 0 else 0
            except (TypeError, ValueError):
                return 0

        def _float(v: Any) -> float | None:
            if v is None or v == "":
                return None
            try:
                return float(v)
            except (TypeError, ValueError):
                return None

        usage = params.get("usage") if isinstance(params.get("usage"), dict) else params
        input_tokens = _int(
            usage.get("input_tokens")
            if isinstance(usage, dict)
            else None
        ) or _int(usage.get("inputTokens") if isinstance(usage, dict) else None)
        output_tokens = _int(
            usage.get("output_tokens") if isinstance(usage, dict) else None
        ) or _int(usage.get("outputTokens") if isinstance(usage, dict) else None)
        cache_read = _int(
            usage.get("cache_read_input_tokens") if isinstance(usage, dict) else None
        ) or _int(usage.get("cacheReadInputTokens") if isinstance(usage, dict) else None)
        cache_create = _int(
            usage.get("cache_creation_input_tokens") if isinstance(usage, dict) else None
        ) or _int(
            usage.get("cacheCreationInputTokens") if isinstance(usage, dict) else None
        )
        cost = _float(params.get("total_cost_usd"))
        if cost is None and isinstance(usage, dict):
            cost = _float(usage.get("total_cost_usd")) or _float(usage.get("costUsd"))
        model = params.get("model") or (usage.get("model") if isinstance(usage, dict) else None)
        if isinstance(model, str):
            model = model.strip()[:128] or None
        else:
            model = None
        session_id = str(params.get("session_id") or params.get("awb_session_id") or "").strip() or None
        desktop_session_id = str(params.get("desktop_session_id") or "").strip() or None
        source = str(params.get("source") or "cc-mgr").strip() or "cc-mgr"
        # Real Claude SDK session uuid (for admin + compact). Accept several aliases.
        from .runtime_claude import normalize_claude_resume_id

        resume_id = normalize_claude_resume_id(
            params.get("resume_id")
            or params.get("resumeId")
            or params.get("sdk_session_id")
            or params.get("sdkSessionId")
            or params.get("claude_session_id")
            or params.get("claudeSessionId")
        )

        if (
            input_tokens == 0
            and output_tokens == 0
            and cache_read == 0
            and cache_create == 0
            and cost is None
        ):
            return {"recorded": False, "reason": "empty_usage"}

        row = self.store.record_usage(
            ctx.operator,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cache_read_tokens=cache_read,
            cache_creation_tokens=cache_create,
            total_cost_usd=cost,
            model=model,
            session_id=session_id,
            source=source,
            desktop_session_id=desktop_session_id,
            resume_id=resume_id,
        )
        return {"recorded": True, **row}

    def approval_resolve(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        if not self.runtime:
            raise RpcError("runtime not configured", "runtime_missing", 500)
        aid = str(params.get("approval_id") or "").strip()
        decision = str(params.get("decision") or "").strip()
        if not aid:
            raise RpcError("approval_id required", "bad_params")
        if decision not in ("approve", "deny"):
            raise RpcError("decision must be approve|deny", "bad_params")
        try:
            ap = self.store.resolve_approval(aid, ctx.operator, decision)
        except ValueError as e:
            raise RpcError(str(e), "approval_error") from e
        if not ap:
            raise RpcError("approval not found", "not_found", 404)
        self.runtime.resolve_approval(aid, decision)
        return ap

    def admin_stats(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.admin.stats()

    def admin_resource_snapshot(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.resources.snapshot(refresh=bool(params.get("refresh")))

    def admin_operator_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return {"operators": self.admin.list_operators()}

    def admin_operator_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        display_name = params.get("display_name")
        create_default = params.get("create_default_workspace", True)
        if isinstance(create_default, str):
            create_default = create_default.strip().lower() not in ("0", "false", "no")
        # Product default: auto OS user when isolation is on (None → service decides).
        # Explicit false skips useradd (dev/tests only).
        create_unix_raw = params.get("create_unix_user", None)
        create_unix: bool | None
        if create_unix_raw is None:
            create_unix = None
        elif isinstance(create_unix_raw, str):
            create_unix = create_unix_raw.strip().lower() in ("1", "true", "yes", "on")
        else:
            create_unix = bool(create_unix_raw)
        issue_pack = params.get("issue_connection_pack", params.get("issue_pack", False))
        if isinstance(issue_pack, str):
            issue_pack = issue_pack.strip().lower() not in ("0", "false", "no", "off")
        server_url = params.get("server_url")
        ws_q = params.get("workspace_quota_bytes")
        if ws_q is not None:
            try:
                ws_q = int(ws_q)
            except (TypeError, ValueError):
                raise RpcError("workspace_quota_bytes must be an int", "bad_params")
        try:
            return self.admin.create_operator(
                name,
                str(display_name) if display_name is not None else None,
                create_default_workspace=bool(create_default),
                isolation_mode=params.get("isolation_mode"),
                unix_user=params.get("unix_user"),
                unix_uid=params.get("unix_uid"),
                unix_gid=params.get("unix_gid"),
                home_dir=params.get("home_dir"),
                credential_mode=params.get("credential_mode"),
                create_unix_user=create_unix,
                issue_connection_pack=bool(issue_pack),
                server_url=str(server_url).strip() if server_url else None,
                auto_provision=True,
                workspace_quota_bytes=ws_q,
            )
        except ValueError as e:
            msg = str(e)
            code = "bad_params"
            if "exists" in msg:
                code = "operator_exists"
            elif "useradd" in msg or "isolation_" in msg:
                code = "isolation_provision_failed"
            raise RpcError(msg, code) from e

    def admin_operator_provision(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        return self.admin.provision_operator(name)

    def admin_operator_doctor(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        res = self.admin.operator_doctor(name)
        if isinstance(res, dict):
            # Auto-degrade: any isolation negative ⇒ block new turns until fixed.
            # Keep the operator authenticatable (they may still view their data);
            # the turn_start / bridge guards enforce the "no new turn" part.
            mode = str(res.get("mode") or "off").strip().lower()
            if not res.get("ok") and mode != "off":
                op = self.store.set_operator_lifecycle(name, "isolation_degraded")
                if op:
                    self.store.set_operator_active(name, True)
                    res["lifecycle"] = op.lifecycle
            elif res.get("ok"):
                op = self.store.get_operator_by_name(name) or self.store.get_operator(name)
                if op:
                    res["lifecycle"] = op.lifecycle
        return res

    def admin_operator_set_isolation(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        res = self.admin.set_operator_isolation(
            name,
            isolation_mode=params.get("isolation_mode"),
            unix_user=params.get("unix_user"),
            unix_uid=params.get("unix_uid"),
            unix_gid=params.get("unix_gid"),
            home_dir=params.get("home_dir"),
            created_unix=bool(params.get("created_unix") or False),
        )
        if not res.get("ok"):
            code = res.get("code") or "not_found"
            raise RpcError(str(res.get("error") or "failed"), code, 404 if code == "not_found" else 400)
        return res

    def admin_operator_suspend(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        res = self.admin.suspend_operator(name, reason=str(params.get("reason") or ""))
        if not res.get("ok"):
            raise RpcError(str(res.get("error") or "operator not found"), "not_found", 404)
        return res

    def admin_operator_resume(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        res = self.admin.resume_operator(name)
        if not res.get("ok"):
            raise RpcError(str(res.get("error") or "operator not found"), "not_found", 404)
        return res

    def admin_operator_archive(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        res = self.admin.archive_operator(name)
        if not res.get("ok"):
            raise RpcError(str(res.get("error") or "operator not found"), "not_found", 404)
        return res

    def admin_operator_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """物理删除账号（不可恢复）：工作区文件、连接包/token、会话与用量记录全删。

        Web 端必须先二次确认并向管理员展示后果。
        """
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        res = self.admin.delete_operator(name)
        if not res.get("ok"):
            raise RpcError(str(res.get("error") or "operator not found"), "not_found", 404)
        return res

    def admin_operator_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        op = self.admin.get_operator(name)
        if not op:
            raise RpcError("operator not found", "not_found", 404)
        return op

    def admin_operator_update(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        display_name = params.get("display_name")
        ws_q = params.get("workspace_quota_bytes", UNCHANGED)
        if ws_q is not UNCHANGED and ws_q is not None:
            try:
                ws_q = int(ws_q)
            except (TypeError, ValueError):
                raise RpcError("workspace_quota_bytes must be an int", "bad_params")
        if display_name is None and ws_q is UNCHANGED:
            raise RpcError(
                "display_name or workspace_quota_bytes required", "bad_params"
            )
        try:
            op = self.admin.update_operator(
                name,
                display_name=str(display_name) if display_name is not None else None,
                workspace_quota_bytes=ws_q,
            )
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e
        if not op:
            raise RpcError("operator not found", "not_found", 404)
        return op

    def admin_operator_set_active(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name or "active" not in params:
            raise RpcError("name and active required", "bad_params")
        active = params.get("active")
        if isinstance(active, str):
            active = active.strip().lower() in ("1", "true", "yes", "on")
        op = self.admin.set_active(name, bool(active))
        if not op:
            raise RpcError("operator not found", "not_found", 404)
        return op

    def admin_token_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        op = params.get("operator")
        return {"tokens": self.store.list_tokens(str(op) if op else None)}

    def admin_token_issue(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        operator = str(params.get("operator") or "").strip()
        if not operator:
            raise RpcError("operator required", "bad_params")
        label = str(params.get("label") or "")
        server_url = params.get("server_url")
        try:
            return self.admin.issue_token_pack(
                operator,
                label=label,
                server_url=str(server_url) if server_url else None,
            )
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_operator_reset_password(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("name") or params.get("id") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        res = self.admin.reset_operator_password(name)
        if not res.get("ok"):
            raise RpcError(str(res.get("error") or "operator not found"), "not_found", 404)
        return res

    def admin_token_revoke(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        token_id = str(params.get("token_id") or params.get("id") or "").strip()
        if not token_id:
            raise RpcError("token_id required", "bad_params")
        ok = self.admin.revoke_token(token_id)
        if not ok:
            raise RpcError("token not found or already revoked", "not_found", 404)
        return {"revoked": True, "token_id": token_id}

    def admin_token_revoke_all(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        operator = str(params.get("operator") or "").strip()
        if not operator:
            raise RpcError("operator required", "bad_params")
        n = self.admin.revoke_all_tokens(operator)
        return {"revoked": n, "operator": operator}

    def admin_token_rotate(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        operator = str(params.get("operator") or "").strip()
        if not operator:
            raise RpcError("operator required", "bad_params")
        label = str(params.get("label") or "rotate")
        server_url = params.get("server_url")
        try:
            return self.admin.rotate_pack(
                operator,
                label=label,
                server_url=str(server_url) if server_url else None,
            )
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_operator_usage(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        name = str(params.get("operator") or params.get("name") or "").strip()
        if not name:
            raise RpcError("operator required", "bad_params")
        days = int(params.get("days") or 30)
        data = self.admin.operator_usage(name, days=days)
        if not data:
            raise RpcError("operator not found", "not_found", 404)
        return data

    def admin_usage_overview(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        days = int(params.get("days") or 30)
        start_date = str(params.get("start_date") or "").strip() or None
        end_date = str(params.get("end_date") or "").strip() or None
        try:
            return self.admin.usage_overview(
                days=days, start_date=start_date, end_date=end_date
            )
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_public_base_url(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.admin.public_base_url_info()

    def admin_workspace_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        op = params.get("operator")
        return {"workspaces": self.store.list_workspaces_all(str(op) if op else None)}

    def admin_workspace_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        operator = str(params.get("operator") or "").strip()
        name = str(params.get("name") or "").strip()
        if not operator or not name:
            raise RpcError("operator and name required", "bad_params")
        try:
            return self.admin.create_workspace(operator, name)
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_session_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        op = params.get("operator")
        return {"sessions": self.store.list_sessions_all(str(op) if op else None)}

    def admin_engine_auth_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.admin.engine_auth_get()

    def admin_engine_auth_set(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        mode = str(params.get("mode") or "").strip()
        if not mode:
            raise RpcError("mode required", "bad_params")
        try:
            return self.admin.engine_auth_set(mode)
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_claude_auth_update(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        # Accept: { oauth: {...} } | { claudeAiOauth: {...} } | bare token fields
        oauth = params.get("oauth")
        if oauth is None and "claudeAiOauth" in params:
            oauth = {"claudeAiOauth": params.get("claudeAiOauth")}
        if oauth is None and params.get("accessToken"):
            oauth = params
        if oauth is None and params.get("access_token"):
            oauth = params
        if oauth is None:
            # Whole params might be the desktop credentials blob.
            if any(k in params for k in ("accessToken", "refreshToken", "claudeAiOauth")):
                oauth = params
        if oauth is None:
            raise RpcError(
                "oauth payload required (claudeAiOauth or accessToken)",
                "bad_params",
            )
        try:
            return self.admin.claude_auth_update(oauth)
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_claude_auth_sync_host(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        try:
            return self.admin.claude_auth_sync_host()
        except ValueError as e:
            raise RpcError(str(e), "host_login_missing", 400) from e

    def admin_claude_auth_clear(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.admin.claude_auth_clear()

    def admin_claude_auth_verify(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.admin.claude_auth_verify()

    def admin_platform_settings_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        refresh = bool(params.get("refresh_subscription") or params.get("refresh"))
        return self.admin.platform_settings_get(refresh_subscription=refresh)

    def admin_platform_settings_set(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        try:
            return self.admin.platform_settings_set(params)
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_model_catalog_refresh(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.admin.model_catalog_refresh()

    def admin_model_connection_test(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        if set(params) != {"model_id"} or not isinstance(params.get("model_id"), str):
            raise RpcError("params must contain only string model_id", "bad_params")
        from . import platform_settings as platset

        try:
            model_id = platset._normalize_model(params["model_id"], field="model_id")
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e
        return self.admin.model_connection_test(model_id)

    def _client_release_call(self, method: str, *args: Any) -> Any:
        from .client_release import ClientReleaseError

        service = getattr(self.admin, "client_releases", None)
        if service is None:
            raise RpcError("client release service unavailable", "service_unavailable", 503)
        try:
            return getattr(service, method)(*args)
        except ClientReleaseError as e:
            raise RpcError(e.message, e.code, e.status) from e

    def admin_client_release_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self._client_release_call("list")

    def admin_client_release_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self._client_release_call("get", params.get("version"))

    def admin_client_release_save(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self._client_release_call("save", params)

    def admin_client_release_publish(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self._client_release_call("publish", params.get("version"))

    def admin_client_release_withdraw(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self._client_release_call("withdraw", params.get("version"))

    def admin_model_overrides_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        return self.admin.model_overrides_get()

    def admin_model_override_set(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        try:
            return self.admin.model_override_set(_params(params))
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def admin_model_override_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_admin(ctx)
        try:
            return self.admin.model_override_delete(_params(params))
        except ValueError as e:
            raise RpcError(str(e), "bad_params") from e

    def ccmgr_status(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        if not self.ccmgr:
            raise RpcError("cc-mgr not configured", "ccmgr_unavailable", 500)
        if ctx.kind == "admin":
            return self.ccmgr.status()
        require_operator(ctx)
        assert ctx.operator is not None
        return self.ccmgr.status(ctx.operator.id)

    def ccmgr_ensure(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        if not self.ccmgr:
            raise RpcError("cc-mgr not configured", "ccmgr_unavailable", 500)
        if not self.ccmgr.enabled:
            raise RpcError(
                "cc-mgr disabled (bundle missing or unix sockets unavailable)",
                "ccmgr_disabled",
            )
        try:
            sock = self.ccmgr.ensure_daemon(ctx.operator)
        except CcMgrError as e:
            raise RpcError(str(e), e.code, 500) from e
        return {
            "operator": ctx.operator.id,
            "socket": str(sock),
            "status": self.ccmgr.status(),
        }
