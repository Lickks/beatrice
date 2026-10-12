from __future__ import annotations

import json
import logging
import os
import shutil
from contextlib import contextmanager
from pathlib import Path
from threading import Lock, RLock, local
from typing import Any

from awb_common.admin.admin_service import AdminService
from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_common.isolation import derive_unix_user
from awb_common.store.base import Store
from awb_common.store.types import UNCHANGED, Operator

try:
    from awb_node.engine_update import EngineRuntimeManager
except ImportError:  # shared package is also imported by the control plane
    EngineRuntimeManager = Any  # type: ignore[misc,assignment]

log = logging.getLogger("awb.node-ops")


def _free_bytes(path: str | Path) -> int | None:
    """``path`` 所在文件系统的可用字节；路径不存在或查不到给 None（预检据此跳过该项）。"""
    try:
        return int(shutil.disk_usage(str(path)).free) if str(path) else None
    except OSError:
        return None


class NodeOpsError(ValueError):
    def __init__(self, message: str, code: str = "node_operation_failed") -> None:
        super().__init__(message)
        self.code = code


class UserProjectionStore:
    """本节点已知的账号投影：``{user_id: {"revision": int, "epoch": int}}``。

    两项都参与节点票校验，缺一不可：``revision`` 管「归属换节点了没」，
    ``epoch`` 管「这个人的票被整体撤销了没」（登出 / 改密码 / 停用）。

    落盘是 durable atomic write：temp → 文件 fsync → replace → 目录 fsync
    （目录 fsync 仅 POSIX）。任何一步失败都清掉临时文件并把正式文件保持
    原样，错误向上抛给调用方；绝不读临时文件或旧数据兜底。

    ``corrupt`` 是给 readiness 看的损坏标志：投影文件存在但读不出/解不开
    （断电半截、内容不是对象、条目坏掉）时置位，内存投影为空、票校验
    fail-closed；在下一次成功落盘（完整心跳把投影补齐）后清除。文件不
    存在是首次启动的常态，不算损坏。
    """

    def __init__(self, store: Store, path: Path) -> None:
        self.store = store
        self.path = path
        self._lock = Lock()
        self._mutation_lock = RLock()
        self._batch = local()
        self._dirty = False
        self.corrupt = False
        self._clear_stale_temp()
        self._entries = self._load()

    def _temp_path(self) -> Path:
        return self.path.with_suffix(".tmp")

    def _clear_stale_temp(self) -> None:
        """清掉上次写入中途崩溃留下的半截 temp；它绝不参与加载。"""
        try:
            self._temp_path().unlink()
        except FileNotFoundError:
            pass
        except OSError as error:
            log.warning("failed to clear stale projection temp %s: %s", self._temp_path(), error)

    def _load(self) -> dict[str, dict[str, int]]:
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return {}
        except OSError as error:
            log.warning("projection file unreadable, failing closed: %s", error)
            self.corrupt = True
            return {}
        return self._parse(raw)

    def _parse(self, raw: str) -> dict[str, dict[str, int]]:
        try:
            value = json.loads(raw)
        except ValueError as error:
            log.warning("projection file is not valid JSON, failing closed: %s", error)
            self.corrupt = True
            return {}
        if not isinstance(value, dict):
            log.warning("projection file is not a JSON object, failing closed")
            self.corrupt = True
            return {}
        entries: dict[str, dict[str, int]] = {}
        for key, raw_entry in value.items():
            try:
                if isinstance(raw_entry, dict):
                    revision = int(raw_entry.get("revision") or 0)
                    epoch = int(raw_entry.get("epoch") or 0)
                else:
                    # 旧格式只存了 revision。epoch 记 0，票的 epoch 恒 ≥1，对不上账 →
                    # 该账号的旧票一律拒绝，等下一次心跳把投影补齐。
                    revision, epoch = int(raw_entry), 0
            except (TypeError, ValueError) as error:
                log.warning("projection entry %s is malformed, failing closed: %s", key, error)
                self.corrupt = True
                return {}
            if revision > 0:
                entries[str(key)] = {"revision": revision, "epoch": epoch}
        return entries

    def _flush_locked(self) -> None:
        payload = json.dumps(self._entries, sort_keys=True).encode("utf-8")
        directory = self.path.parent
        directory.mkdir(parents=True, exist_ok=True)
        temp = self._temp_path()
        try:
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o666)
            try:
                view = memoryview(payload)
                while view:
                    view = view[os.write(fd, view):]
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(temp, self.path)
            if os.name != "nt":
                self._fsync_directory(directory)
        except BaseException:
            # 落盘任一步失败：清掉半截临时文件，正式文件保持原样。
            try:
                temp.unlink()
            except OSError:
                pass
            raise
        self.corrupt = False

    def _fsync_directory(self, directory: Path) -> None:
        """让 replace 的 rename 本身落盘（POSIX 目录 fsync 契约）。"""
        fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def revision(self, user_id: str) -> int | None:
        with self._lock:
            entry = self._entries.get(user_id)
            return entry["revision"] if entry else None

    def epoch(self, user_id: str) -> int | None:
        with self._lock:
            entry = self._entries.get(user_id)
            return entry["epoch"] if entry else None

    def user_ids(self) -> set[str]:
        with self._lock:
            return set(self._entries)

    @contextmanager
    def batch(self):
        """Defer this worker's writes, without locking readers during provisioning."""
        previous = getattr(self._batch, "defer", False)
        self._batch.defer = True
        try:
            yield
        finally:
            self._batch.defer = previous
            if not previous:
                with self._lock:
                    self._persist_locked()

    def _persist_locked(self) -> None:
        if self._dirty or self.corrupt:
            self._flush_locked()
            # Only a completed durable write clears pending changes.
            self._dirty = False

    def _persist_if_immediate_locked(self) -> None:
        if not getattr(self._batch, "defer", False):
            self._persist_locked()

    def reconcile(self, active_user_ids: set[str]) -> None:
        with self._mutation_lock:
            self._reconcile_locked(active_user_ids)

    def _reconcile_locked(self, active_user_ids: set[str]) -> None:
        with self._lock:
            removed = set(self._entries) - active_user_ids
            for user_id in removed:
                self._entries.pop(user_id, None)
                self._dirty = True
            try:
                for user_id in removed:
                    operator = self.store.get_operator_by_name(user_id)
                    if operator is not None and operator.active:
                        self.store.set_operator_active(operator.id, False)
            finally:
                self._persist_if_immediate_locked()

    def remove(self, user_id: str) -> bool:
        with self._mutation_lock:
            return self._remove_locked(user_id)

    def _remove_locked(self, user_id: str) -> bool:
        """立刻摘掉一个用户的投影（revision 与 epoch 一起）。

        迁移把账号切走时用：控制面不等源节点下一次心跳，直接让它的旧节点票作废 ——
        ``projection_revision`` 返回 None，``authenticate`` 立刻以
        ``auth_assignment_stale`` 拒绝。没有这一步，源节点在心跳对账前还会继续
        接受旧票（实测可达 ~25s），重连的客户端会挂在空跑在源站上。
        """
        with self._lock:
            if self._entries.pop(user_id, None) is None:
                self._persist_if_immediate_locked()
                return False
            self._dirty = True
            try:
                operator = self.store.get_operator_by_name(user_id)
                if operator is not None and operator.active:
                    self.store.set_operator_active(operator.id, False)
            finally:
                self._persist_if_immediate_locked()
            return True

    def upsert(self, payload: dict[str, Any]) -> Operator:
        # Serialize metadata and authorization mutations separately from readers.
        with self._mutation_lock:
            user_id = str(payload.get("user_id") or payload.get("id") or "").strip()
            revision = int(payload.get("assignment_revision") or 0)
            epoch = int(payload.get("session_epoch") or 0)
            with self._lock:
                current = self._entries.get(user_id)
                if current and (revision < current["revision"] or epoch < current["epoch"]):
                    raise NodeOpsError("stale user projection", "auth_assignment_stale")
            return self._upsert_locked(payload)

    def _upsert_locked(self, payload: dict[str, Any]) -> Operator:
        user_id = str(payload.get("user_id") or payload.get("id") or "").strip()
        username = str(payload.get("username") or "").strip()
        revision = int(payload.get("assignment_revision") or 0)
        session_epoch = int(payload.get("session_epoch") or 0)
        if not user_id or not username or revision < 1 or session_epoch < 1:
            raise NodeOpsError(
                "user_id, username, positive assignment_revision and session_epoch are required",
                "bad_params",
            )
        if username in {".", ".."} or "/" in username or "\\" in username:
            raise NodeOpsError("invalid username path", "bad_params")
        operators_root = self.store.operators_root.resolve()
        personal_root = (operators_root / username).resolve()
        try:
            personal_root.relative_to(operators_root)
        except ValueError as error:
            raise NodeOpsError("invalid username path", "bad_params") from error
        if personal_root.parent != operators_root:
            raise NodeOpsError("invalid username path", "bad_params")
        display_name = str(
            payload.get("display_name") or username or payload.get("name") or user_id
        ).strip()
        active = bool(payload.get("active", True))
        lifecycle = str(payload.get("lifecycle") or ("active" if active else "suspended"))
        operator = self.store.get_operator_by_name(user_id)
        if lifecycle not in {"active", "suspended", "archived"}:
            raise NodeOpsError("invalid user lifecycle", "bad_params")
        if lifecycle == "archived":
            existing = self.store.get_operator_by_name(user_id)
            if existing is None:
                raise NodeOpsError("archived_unprojected", "archived_unprojected")
            operator = existing
        elif operator is None:
            operator = self.store.create_operator(
                user_id,
                display_name,
                personal_root=personal_root,
                unix_user=derive_unix_user(
                    username,
                    user_id,
                    taken={o.unix_user for o in self.store.list_operators() if o.unix_user},
                ),
                home_dir=str(personal_root / "home"),
            )
        if display_name and display_name != operator.display_name:
            operator = self.store.update_operator(operator.id, display_name=display_name) or operator
        if operator.lifecycle != lifecycle:
            operator = self.store.set_operator_lifecycle(operator.id, lifecycle) or operator
        elif operator.active != active:
            operator = self.store.set_operator_active(operator.id, active) or operator
        model_group_id = payload.get("model_group_id") or None
        if model_group_id is not None:
            model_group_id = str(model_group_id).strip() or None
        if model_group_id != operator.model_group_id:
            operator = self.store.set_operator_model_group(operator.id, model_group_id) or operator
        with self._lock:
            entry = {"revision": revision, "epoch": session_epoch}
            if self._entries.get(user_id) != entry:
                self._entries[user_id] = entry
                self._dirty = True
            self._persist_if_immediate_locked()
        return operator


class NodeOperations:
    SETTINGS_PATCH_KEYS = {
        "auth_mode",
        "gateway_base_url", "gateway_api_key", "clear_gateway_api_key",
        "model_overrides",
        # {engine: {模型 id: 探测结果}}；档位真值由控制面探测后经 runtime.config 推下来，
        # 节点只读（节点侧 platform_settings.effort_probe() 读它）。
        "effort_probes",
        # {分组 id: [模型 id]}；CP 的分组表是事实，这里是推给节点的副本。
        "model_groups",
        # 没挂组的账号落到哪个分组；空 = 不兜底 = 全放行。
        "default_model_group_id",
        "gitlab_base_url", "gitlab_project_path", "gitlab_token", "clear_gitlab_token",
        # 会话策略:引擎中立的空闲时长,Claude 与 Codex 共用,由节点定时回收。旧键
        # 仍在 RUNTIME_CONFIG_KEYS 里被接受一段时间(旧控制面推的老 wire),
        # 但 apply_patch 只认新键。
        "sessions_idle_ms",
        "upload_max_bytes",
        # ssh:// 项目的文件树能不能往远端机器写文件；默认关。
        "upload_ssh_enabled",
        "workspace_quota_enabled",
        "workspace_quota_bytes",
        # 没单独配额度的账号，每档 5 小时的默认 token 上限；0 = 不限。
        "token_quota_5h",
    }
    RUNTIME_CONFIG_KEYS = SETTINGS_PATCH_KEYS | {
        "auth_mode",
        # Codex 的认证模式单独一维：不进 apply_patch（那是 Claude 的键表），只在
        # runtime_config_apply 里被 pop 出来交给 engine_auth_set(engine=codex)。
        "codex_auth_mode",
        "public_base_url",
        # 退役的会话策略键。滚动升级期旧控制面仍会推它们,收下后在
        # runtime_config_apply 里翻译(ccmgr_session_idle_ms → sessions_idle_ms)或
        # 丢弃(条数上限、回收间隔已删),避免当未知字段报警。新控制面不再发这些键。
        "ccmgr_max_live_sessions",
        "sessions_max_live",
        "ccmgr_session_idle_ms",
        "ccmgr_idle_reap_interval_ms",
    }

    #: 旧会话策略键 → 新的引擎中立键。滚动升级期翻译用。
    _LEGACY_SESSION_KEYS = {
        "ccmgr_session_idle_ms": "sessions_idle_ms",
    }
    #: 已删除的策略键：旧控制面仍在推的话，收下但不落库。
    _RETIRED_SESSION_KEYS = {
        "ccmgr_max_live_sessions",
        "sessions_max_live",
        "ccmgr_idle_reap_interval_ms",
        "sessions_reap_interval_ms",
    }

    @classmethod
    def filter_runtime_settings(cls, settings: dict[str, Any]) -> dict[str, Any]:
        """Drop retired keys such as isolation_default_mode before apply/push."""
        return {key: value for key, value in settings.items() if key in cls.RUNTIME_CONFIG_KEYS}

    def __init__(
        self,
        store: Store,
        *,
        projections: UserProjectionStore,
        resources: Any,
        ccmgr: Any,
        codex: Any,
        settings: Any,
        admin: AdminService | None = None,
    ) -> None:
        self.store = store
        self.projections = projections
        self.resources = resources
        self.ccmgr = ccmgr
        self.codex = codex
        self.settings = settings
        self.admin = admin or AdminService(
            store,
            public_base_url=str(getattr(settings, "public_base_url", "") or ""),
            settings=settings,
            ccmgr=ccmgr,
            codex=codex,
        )
        self.engine_updates = (
            EngineRuntimeManager(Path(settings.data_dir))
            if EngineRuntimeManager is not Any
            else None
        )
        self.explicit_engine_binaries: set[str] = set()
        self._engine_progress: dict[str, dict[str, Any]] = {}
        self._provision_retry: set[str] = set()

    def dispatch(self, method: str, params: dict[str, Any] | None) -> Any:
        values = params or {}
        handlers = {
            "user_projection_upsert": self.user_projection_upsert,
            "node_status": self.node_status,
            "claude_status": self.claude_status,
            "session_list": self.session_list,
            "session_stop": lambda p: self.session_stop(str(p.get("session_id") or "")),
            "resource_snapshot": self.resource_snapshot,
            "subscription_status": self.claude_status,
            "ccmgr_status": self.ccmgr_status,
            "codex_status": self.codex_status,
            "client_log_list": self.client_log_list,
            "log_export_day": self.log_export_day,
            "log_day_list": self.log_day_list,
            "log_file_download": self.log_file_download,
            "settings_get": self.settings_get,
            "settings_patch": self.settings_patch,
            "runtime_config_apply": self.runtime_config_apply,
            "engine_update_status": self.engine_update_status,
            "engine_update_apply": self.engine_update_apply,
            "engine_update_rollback": self.engine_update_rollback,
            "usage_overview": self.usage_overview,
            "compliance_overview": self.compliance_overview,
            "model_catalog_refresh": lambda p: self.admin.model_catalog_refresh(
                engine=str(p.get("engine") or "claude")
            ),
            "model_connection_test": self.model_connection_test,
            "effort_probe": self.effort_probe,
            "effort_probe_clear": self.effort_probe_clear,
            "model_override_set": self.admin.model_override_set,
            "model_override_delete": self.admin.model_override_delete,
            "claude_credential_status": lambda p: self._claude_credential_call(p, "status"),
            "claude_credential_sync": lambda p: self._claude_credential_call(p, "sync"),
            "claude_credential_verify": lambda p: self._claude_credential_call(p, "verify"),
            "claude_credential_clear": lambda p: self._claude_credential_call(p, "clear"),
            "claude_usage": self.claude_usage,
            "codex_credential_status": lambda p: self._codex_credential_call(p, "status"),
            "codex_credential_sync": lambda p: self._codex_credential_call(p, "sync"),
            "codex_credential_verify": lambda p: self._codex_credential_call(p, "verify"),
            "codex_credential_clear": lambda p: self._codex_credential_call(p, "clear"),
            "codex_usage": self.codex_usage,
            "user_detail": self.user_detail,
            "user_workspace_list": self.user_workspace_list,
            "user_workspace_create": self.user_workspace_create,
            "user_quota_set": self.user_quota_set,
            "user_quota_list": lambda p: self.admin.list_operator_quotas(),
            "user_doctor": self.user_doctor,
            "user_provision": self.user_provision,
            "user_runtime_stop": self.user_runtime_stop,
            "user_projection_remove": lambda p: self.user_projection_remove(p),
            "user_lifecycle_set": self.user_lifecycle_set,
            "user_usage": self.user_usage,
            "user_data_cleanup": self.user_data_cleanup,
            "user_delete": self.user_delete,
            "orphan_cleanup": self.orphan_cleanup,
            "user_data_size": self.user_data_size,
            "user_data_export": self.user_data_export,
            "user_data_import": self.user_data_import,
            "user_data_export_cleanup": self.user_data_export_cleanup,
        }
        handler = handlers.get(method)
        if handler is None:
            raise NodeOpsError(f"unknown node operation {method}", "unknown_method")
        try:
            return handler(values)
        except NodeOpsError:
            raise
        except ValueError as error:
            raise NodeOpsError(str(error), "bad_params") from error

    def _stop_engine_for_update(self, engine: str) -> dict[str, Any]:
        host = self.ccmgr if engine == ENGINE_CLAUDE else self.codex
        stopped = host.stop_for_update(list(self.store.list_operators()))
        return {"stopped_daemons": stopped}

    def _activate_engine_binary(self, engine: str, binary: Path) -> None:
        env_name = "AWB_CLAUDE_BIN" if engine == ENGINE_CLAUDE else "AWB_CODEX_BIN"
        os.environ[env_name] = str(binary)
        from awb_common.engine import models
        models._resolve_absolute_cache.clear()
        if engine == ENGINE_CODEX:
            models._codex_version_cache.clear()
        else:
            from awb_common.engine import engine_auth
            with engine_auth._lock:
                engine_auth._claude_code_version = None
                engine_auth._claude_code_version_probed = False

    def _engine_update_error(self, error: Exception) -> NodeOpsError:
        return NodeOpsError(str(error), getattr(error, "code", "engine_update_failed"))

    def engine_update_status(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.engine_updates is None:
            raise NodeOpsError("engine updater unavailable", "unsupported")
        return {**self.engine_updates.status(), "running_versions": self._running_engine_versions()}

    @staticmethod
    def _running_engine_versions() -> dict[str, str | None]:
        from awb_common.engine import models
        return {ENGINE_CLAUDE: models._claude_code_version(), ENGINE_CODEX: models._codex_version()}

    def engine_update_progress(self) -> dict[str, dict[str, Any]]:
        """每个引擎最近一次更新的进度，随心跳上报；控制面按 task_id 认领当前这一轮。"""
        return {engine: dict(entry) for engine, entry in self._engine_progress.items()}

    def engine_update_apply(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.engine_updates is None:
            raise NodeOpsError("engine updater unavailable", "unsupported")
        engine = str(params.get("engine") or "").strip().lower()
        version = str(params.get("version") or "").strip()
        task_id = str(params.get("task_id") or "").strip() or None
        if engine not in (ENGINE_CLAUDE, ENGINE_CODEX) or not version:
            raise NodeOpsError("engine and version are required", "bad_params")
        entry: dict[str, Any] = {"task_id": task_id, "target_version": version, "state": "downloading", "error": None}
        self._engine_progress[engine] = entry

        def takeover(name: str) -> dict[str, Any]:
            entry["state"] = "takeover"
            return self._stop_engine_for_update(name)

        try:
            if engine in self.explicit_engine_binaries:
                raise NodeOpsError("engine binary is explicitly managed on this node", "engine_binary_overridden")
            # 在用的已是目标版本（常见于镜像自带版本）就不装，免得白停一轮任务。
            if self._running_engine_versions().get(engine) == version.lstrip("v") and not self.engine_updates.incomplete(engine):
                result = {"ok": True, "engine": engine, "version": version, "state": "applied", "idempotent": True}
            else:
                result = self.engine_updates.apply(
                    engine, version, task_id=task_id, takeover=takeover, activate=self._activate_engine_binary,
                )
        except Exception as error:  # noqa: BLE001
            entry.update(state="failed", error=str(error)[:2000])
            if isinstance(error, NodeOpsError):
                raise
            raise self._engine_update_error(error) from error
        entry["state"] = "applied"
        return result

    def engine_update_rollback(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.engine_updates is None:
            raise NodeOpsError("engine updater unavailable", "unsupported")
        engine = str(params.get("engine") or "").strip().lower()
        if engine in self.explicit_engine_binaries:
            raise NodeOpsError("engine binary is explicitly managed on this node", "engine_binary_overridden")
        try:
            return self.engine_updates.rollback(
                engine, takeover=self._stop_engine_for_update,
                activate=self._activate_engine_binary,
            )
        except Exception as error:  # noqa: BLE001
            raise self._engine_update_error(error) from error

    def user_projection_batch(self, projections: list[dict[str, Any]]) -> None:
        active_user_ids: set[str] = set()
        with self.projections.batch():
            for projection in projections:
                if not isinstance(projection, dict):
                    continue
                user_id = str(projection.get("user_id") or "")
                if user_id:
                    active_user_ids.add(user_id)
                try:
                    self.user_projection_upsert(projection)
                except Exception as error:  # noqa: BLE001
                    log.warning("user projection upsert failed for %s: %s", user_id or "unknown", error)
            self.user_projection_reconcile(active_user_ids)

    def user_projection_reconcile(self, active_user_ids: set[str]) -> None:
        removed = set(self.projections.user_ids()) - active_user_ids
        try:
            for user_id in removed:
                operator = self.store.get_operator_by_name(user_id)
                if operator is not None and operator.active:
                    self.admin._stop_operator_runtime(operator)
        finally:
            self.projections.reconcile(active_user_ids)

    def _needs_os_provision(self, operator: Operator) -> bool:
        if operator.lifecycle == "archived":
            return False
        if operator.id in self._provision_retry:
            return True
        if not operator.unix_user or operator.unix_uid is None or operator.unix_gid is None:
            return True
        if not self.admin.operator_tree_repair_current(operator):
            return True
        return self.store.get_workspace(operator, "default") is None

    def user_projection_upsert(self, params: dict[str, Any]) -> dict[str, Any]:
        user_id = str(params.get("user_id") or params.get("id") or "").strip()
        lifecycle = str(params.get("lifecycle") or ("active" if params.get("active", True) else "suspended"))
        if lifecycle == "archived" and self.store.get_operator_by_name(user_id) is None:
            return {
                "operator_id": None,
                "name": user_id,
                "skipped": "archived_unprojected",
                "provision": None,
                "default_workspace": None,
            }
        operator = self.projections.upsert(params)
        provision: dict[str, Any] | None = None
        if os.name == "posix" and operator.lifecycle != "archived" and self._needs_os_provision(operator):
            provision = self.admin.provision_operator(operator.id)
            if not provision.get("ok"):
                self._provision_retry.add(operator.id)
                raise NodeOpsError(
                    str(provision.get("error") or "operator provision failed"),
                    str(provision.get("code") or "isolation_error"),
                )
            self._provision_retry.discard(operator.id)
            operator = self.store.get_operator(operator.id) or operator
        default_workspace = None
        if operator.lifecycle != "archived":
            default_workspace = self.admin.ensure_default_workspace(operator)
        return {
            "operator_id": operator.id,
            "name": operator.name,
            "display_name": operator.display_name,
            "active": operator.active,
            "provision": provision,
            "default_workspace": default_workspace,
        }

    def node_status(self, params: dict[str, Any]) -> dict[str, Any]:
        return {
            "ok": True,
            "role": "execution-node",
            "node_id": str(getattr(self.settings, "node_id", "") or ""),
            "node_name": str(getattr(self.settings, "node_name", "") or ""),
            "public_url": str(getattr(self.settings, "node_public_url", "") or ""),
            "ccmgr": self.ccmgr.status(),
            "codex": self.codex.status(),
            # 账号跨节点迁移的预检要拿它比两节点的 operators_root：路径必须一致，
            # 否则 Claude transcript / Codex rollout 的按 cwd 编码目录会对不上，
            # 续聊静默断掉。只给管理端看，不是敏感信息。
            "operators_root": str(self.store.operators_root),
            "data_dir": str(getattr(self.settings, "data_dir", "") or ""),
            # 迁移预检查磁盘用：归档与解包暂存落在 data_dir，最终落盘在 operators_root。
            "data_dir_free_bytes": _free_bytes(getattr(self.settings, "data_dir", "") or ""),
            "operators_root_free_bytes": _free_bytes(self.store.operators_root),
        }

    def claude_status(self, params: dict[str, Any]) -> Any:
        from awb_common.engine import engine_auth
        status = engine_auth.status()
        return status.to_public() if hasattr(status, "to_public") else status

    def session_list(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params, required=False)
        operator_name = operator.name if operator else None
        limit_raw = params.get("limit")
        limit = max(1, min(int(limit_raw), 200)) if limit_raw is not None else None
        offset = max(0, int(params.get("offset") or 0))
        # 默认只列真实会话：sessions 表里混着建行后没发过消息的占位行、`/clear` 解绑行、
        # 旧版用量记账行，它们既不可续聊也没在跑，摆给管理员看只是噪声。排障要确认某行
        # 为什么存在时传 include_placeholders=true 看全量。
        real_only = not bool(params.get("include_placeholders"))
        sessions = self.store.list_sessions_all(
            operator_name, limit=limit, offset=offset, real_only=real_only
        )
        total = (
            self.store.count_sessions_all(operator_name, real_only=real_only)
            if limit is not None
            else len(sessions)
        )
        return {"sessions": sessions, "total": total}

    def session_stop(self, session_id: str) -> dict[str, Any]:
        session = self.store.get_session_any(session_id)
        if session is None:
            raise NodeOpsError("session not found", "not_found")
        operator_id = str(session.get("operator_id") or "")
        engine = str(session.get("engine") or "claude")
        # resume_id 按引擎存：Claude 是 SDK session uuid，Codex 是 app-server threadId。
        resume_id = str(session.get("resume_id") or "").strip()
        notified = 0
        codex_daemons_not_notified = 0
        if engine == "codex":
            # Codex 的中断是 app-server 协议里的 turn/interrupt（要 threadId + 一次 WS
            # 往返），不是进程级的 stop_daemon —— 后者会连带停掉该 operator 的**所有**
            # codex 会话，比不停更糟。拿得到 threadId（存在 resume_id）就精确停这一个：
            # 先 turn/interrupt 中断在跑的那轮，再 thread/archive 释放内存。archive
            # 之后同一线程下次发送会先 unarchive 再 resume（桌面侧已容忍），所以停掉
            # 不等于删历史。
            codex_notified = self._codex_stop_session(operator_id, resume_id)
            if codex_notified:
                notified += 1
            else:
                codex_daemons_not_notified = sum(
                    1 for daemon in self.codex.status().get("daemons", []) if daemon.get("alive")
                )
                if codex_daemons_not_notified:
                    log.warning(
                        "session_stop: codex daemon 未能按会话停止（threadId 缺失或终止失败），"
                        "session_id=%s；会话已标记 interrupted，但 daemon 内的该轮可能仍在跑",
                        session_id,
                    )
        else:
            # Claude 与 Codex 同一口径:按会话行的 operator 锁定**唯一** daemon 单发,
            # 不再遍历全部 daemon 广播 session/kill 靠别的 daemon 自拒——daemon 请求数
            # 恒为 1。daemon 不在或单发失败只如实记 notified=0,状态照常落 interrupted。
            if operator_id:
                try:
                    self.ccmgr.request(operator_id, "session/kill", {"sessionId": session_id})
                    notified += 1
                except Exception:
                    log.warning(
                        "session_stop: cc-mgr 单发 kill 失败 operator=%s session_id=%s",
                        operator_id, session_id, exc_info=True,
                    )
        self.store.update_session(session_id, status="interrupted", operator_id=operator_id or None)
        return {
            "ok": True,
            "session_id": session_id,
            "engine": engine,
            "notified_daemons": notified,
            "codex_daemons_not_notified": codex_daemons_not_notified,
        }

    def _codex_stop_session(self, operator_id: str, thread_id: str) -> bool:
        """停一个 Codex 会话：先 turn/interrupt 在跑轮次，再 thread/archive 释放内存。

        返回是否确实作用到了 daemon 上的这个 thread。threadId 缺失（老行没写 resume_id）
        或任一 RPC 失败都返回 False，让调用方如实报告缺口而不是假装成功。
        """
        if not operator_id or not thread_id:
            return False
        # 取当前在跑的 turnId：turn/interrupt 需要它。thread/read 带 includeTurns
        # 时 turns 只含最近若干轮，挑那一轮 status=inProgress 的即可（已实测）。
        active_turn_id = ""
        try:
            state = self.codex.request(
                operator_id,
                "thread/read",
                {"threadId": thread_id, "includeTurns": True},
                timeout=3.0,
            )
            thread = (state or {}).get("thread") if isinstance(state, dict) else None
            turns = thread.get("turns") if isinstance(thread, dict) else None
            for turn in turns or []:
                if isinstance(turn, dict) and turn.get("status") == "inProgress":
                    active_turn_id = str(turn.get("id") or "")
                    break
        except Exception:  # noqa: BLE001 — 读不到就退化为 archive 尽力而为
            active_turn_id = ""
        if active_turn_id:
            try:
                self.codex.request(
                    operator_id,
                    "turn/interrupt",
                    {"threadId": thread_id, "turnId": active_turn_id},
                    timeout=3.0,
                )
            except Exception:  # noqa: BLE001 — interrupt 失败仍继续尝试 archive
                log.warning("session_stop: codex turn/interrupt failed", exc_info=True)
        try:
            self.codex.request(operator_id, "thread/archive", {"threadId": thread_id}, timeout=5.0)
            return True
        except Exception:  # noqa: BLE001
            log.warning("session_stop: codex thread/archive failed", exc_info=True)
            return False

    def resource_snapshot(self, params: dict[str, Any]) -> Any:
        return self.resources.snapshot(refresh=bool(params.get("refresh")))

    def ccmgr_status(self, params: dict[str, Any]) -> Any:
        return self.ccmgr.status()

    def codex_status(self, params: dict[str, Any]) -> Any:
        return self.codex.status()

    def client_log_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """本节点收到的客户端日志上报（管理端「日志」页按编号找它）。

        上报落在**收到它的那个节点**上,所以这里只报本节点的;跨节点汇总由控制面扇出。
        正文按天取，走「日志」页的文件下载（``log_file_download``），不再有单独的读取接口。
        """
        from pathlib import Path as _Path

        from awb_common.admin import client_logs

        limit = max(1, min(int(params.get("limit") or 200), 500))
        return {
            "uploads": client_logs.list_uploads(
                _Path(self.settings.data_dir),
                limit=limit,
                operator=params.get("operator"),
                code=params.get("code"),
            )
        }

    def _log_scope(self, params: dict[str, Any]) -> tuple[bool, list[Any], frozenset[str] | None]:
        """把 ``scope`` 解析成 ``(要服务日志吗, 要哪些账号的 daemon, 客户端上报按哪些 id 筛)``。

        ``scope`` 四选一（同一个面：都是「这份日志归谁」）：

        - ``service``：本节点的**进程日志**（节点自己写的那些）；
        - ``all``：进程日志 + 本节点上**每个账号**的 daemon 与客户端上报；
        - ``operator``：``user_id`` 那个账号的 daemon 与客户端上报（账号必须在本节点上）；
        - ``client``：只要该账号的**客户端上报**。上报落在收到它的节点，账号不一定在本节点
          注册——所以这一档只按 ``user_id`` 筛目录，不要求 operator 行存在。

        账号的 daemon 只跑在归属节点上；客户端上报可能落在任意节点，控制面对两者用不同
        scope 分别扇出（见 ``awb_cp._log_scope``）。
        """
        scope = str(params.get("scope") or "").strip().lower()
        if not scope:
            # 兼容旧调用方：给了 user_id 就是账号范围，否则服务范围。
            if params.get("user_id") or params.get("operator") or params.get("name"):
                scope = "operator"
            else:
                scope = "service"
        if scope == "client":
            client_id = str(params.get("user_id") or "").strip()
            if not client_id:
                raise NodeOpsError("user_id required", "bad_params")
            return False, [], frozenset({client_id})
        if scope == "operator":
            operator = self._operator(params)
            # 客户端上报落盘时存的归属是 ``ctx.operator.name``（= 控制面 user_id），**不是**
            # 节点侧主键 ``.id``（那是个 op_ 前缀的本地 id）。按 id 筛会一行都匹配不到。
            return False, [operator], frozenset({str(operator.name)})
        if scope == "all":
            operators = list(self.store.list_operators())
            return True, operators, None
        return True, [], frozenset()

    def log_export_day(self, params: dict[str, Any]) -> dict[str, Any]:
        """收集本节点某一天的原始日志文件（base64），供控制面打包成 zip 下载。

        范围由 ``scope`` 决定（见 :meth:`_log_scope`），只认指定日期——与页面「按天看」
        同一把尺子。文件名在 :mod:`operator_diagnostics` 里换成规范名，zip 里用的就是它。
        """
        from awb_common.admin import operator_diagnostics as diag

        date = str(params.get("date") or "").strip()
        if not date:
            raise NodeOpsError("date required", "bad_params")
        service, operators, operator_ids = self._log_scope(params)
        files = diag.collect_day_files(
            self.settings,
            date=date,
            service=service,
            operator_rows=operators,
            operator_ids=operator_ids,
        )
        return {
            "date": date,
            "node_id": str(getattr(self.settings, "node_id", "") or ""),
            "files": files,
        }

    def log_day_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """列出本节点某一天的日志**文件**（不含正文），给管理端「日志」页的文件清单。"""
        from awb_common.admin import operator_diagnostics as diag

        date = str(params.get("date") or "").strip()
        if not date:
            raise NodeOpsError("date required", "bad_params")
        service, operators, operator_ids = self._log_scope(params)
        return {
            "date": date,
            "node_id": str(getattr(self.settings, "node_id", "") or ""),
            "node_name": str(getattr(self.settings, "node_name", "") or ""),
            "files": diag.list_day_files(
                self.settings,
                date=date,
                service=service,
                operator_rows=operators,
                operator_ids=operator_ids,
            ),
        }

    def log_file_download(self, params: dict[str, Any]) -> dict[str, Any]:
        """取本节点某一天某个日志文件的原始字节（``rel`` 来自 :meth:`log_day_list`）。

        管理端**不做预览**——日志是文件，看完要留底，所以一次给全量原始字节由控制面回成
        附件；大文件（超 :data:`operator_diagnostics.EXPORT_MAX_BYTES_PER_FILE`）在这里就
        报错，而不是把几百 MB 塞进 RPC 响应。
        """
        from awb_common.admin import operator_diagnostics as diag

        date = str(params.get("date") or "").strip()
        rel = str(params.get("rel") or "").strip()
        if not date or not rel:
            raise NodeOpsError("date and rel required", "bad_params")
        service, operators, operator_ids = self._log_scope(params)
        result = diag.read_day_file_bytes(
            self.settings,
            date=date,
            rel=rel,
            service=service,
            operator_rows=operators,
            operator_ids=operator_ids,
        )
        if result is None:
            raise NodeOpsError("log file not found or too large", "not_found")
        return result

    def _operator(self, params: dict[str, Any], *, required: bool = True) -> Operator | None:
        identifier = str(
            params.get("user_id")
            or params.get("operator_id")
            or params.get("operator")
            or params.get("name")
            or ""
        ).strip()
        if not identifier:
            if required:
                raise NodeOpsError("user_id required", "bad_params")
            return None
        operator = self.store.get_operator(identifier) or self.store.get_operator_by_name(identifier)
        if operator is None:
            raise NodeOpsError("user not found", "not_found")
        return operator

    def settings_get(self, params: dict[str, Any]) -> dict[str, Any]:
        return self.admin.platform_settings_get(
            refresh_subscription=bool(params.get("refresh_subscription"))
        )

    def settings_patch(self, params: dict[str, Any]) -> dict[str, Any]:
        unknown = set(params) - self.SETTINGS_PATCH_KEYS
        if unknown:
            fields = ", ".join(sorted(unknown))
            raise NodeOpsError(f"unsupported settings fields: {fields}", "bad_params")
        return self.admin.platform_settings_set(params)

    def runtime_config_apply(self, params: dict[str, Any]) -> dict[str, Any]:
        from awb_common.admin import platform_settings as platset

        values = dict(params)
        values.pop("public_base_url", None)
        unknown = set(values) - self.RUNTIME_CONFIG_KEYS
        if unknown:
            log.warning("ignoring unknown runtime config fields: %s", ", ".join(sorted(unknown)))
            for key in unknown:
                values.pop(key, None)
        auth_mode = values.pop("auth_mode", None)
        # Codex 的认证模式是独立一维：Claude 走订阅、Codex 走网关要能同时成立。
        # `auth_mode` 仍是 Claude 那一份（老 wire 只有它，旧节点照旧只改 Claude）。
        codex_auth_mode = values.pop("codex_auth_mode", None)
        # 旧控制面的会话策略键名 → 引擎中立新键。新键优先(同一次 patch 里两者都在
        # 时以新键为准)。已删除的条数上限、回收间隔键直接丢弃。
        for retired in self._RETIRED_SESSION_KEYS:
            values.pop(retired, None)
        for legacy, current in self._LEGACY_SESSION_KEYS.items():
            if legacy in values:
                values.setdefault(current, values.pop(legacy))
        tombstones: list[str] = []
        if values.get("gateway_base_url") is None:
            values.pop("gateway_base_url", None)
            tombstones.append(platset.KEY_GATEWAY_BASE)
        if values.get("gateway_api_key") is None:
            values.pop("gateway_api_key", None)
            tombstones.append(platset.KEY_GATEWAY_KEY)
        if values.get("gitlab_base_url") is None:
            values.pop("gitlab_base_url", None)
            tombstones.append(platset.KEY_GITLAB_BASE)
        if values.get("gitlab_project_path") is None:
            values.pop("gitlab_project_path", None)
            tombstones.append(platset.KEY_GITLAB_PROJECT)
        if values.get("gitlab_token") is None:
            values.pop("gitlab_token", None)
            tombstones.append(platset.KEY_GITLAB_TOKEN)
        if auth_mode is not None:
            self.admin.engine_auth_set(str(auth_mode), engine=ENGINE_CLAUDE)
        if codex_auth_mode is not None:
            self.admin.engine_auth_set(str(codex_auth_mode), engine=ENGINE_CODEX)
        self.admin.platform_settings_set(values)
        for key in tombstones:
            platset._write(key, None, actor="control-plane")
        if tombstones:
            platset.apply_to_environ()
            platset.apply_live(settings=self.settings, admin=self.admin)
        return self.admin.platform_settings_get()

    def usage_overview(self, params: dict[str, Any]) -> dict[str, Any]:
        allowed = {"days", "start_date", "end_date"}
        unknown = set(params) - allowed
        if unknown:
            raise NodeOpsError("unsupported usage fields: " + ", ".join(sorted(unknown)), "bad_params")
        return self.store.usage_overview(
            days=int(params.get("days") or 30),
            start_date=params.get("start_date"),
            end_date=params.get("end_date"),
        )

    def compliance_overview(self, params: dict[str, Any]) -> dict[str, Any]:
        allowed = {"days", "limit"}
        unknown = set(params) - allowed
        if unknown:
            raise NodeOpsError(
                "unsupported compliance fields: " + ", ".join(sorted(unknown)), "bad_params"
            )
        raw_days = params.get("days")
        return self.store.compliance_overview(
            # days=0 是「全部」，不能用 `or 7` 兜底——0 会被当成没传。
            days=int(7 if raw_days is None else raw_days),
            limit=int(params.get("limit") or 200),
        )

    def model_connection_test(self, params: dict[str, Any]) -> dict[str, Any]:
        allowed = {"model_id", "engine"}
        if set(params) - allowed or not isinstance(params.get("model_id"), str):
            raise NodeOpsError("params must contain string model_id (engine optional)", "bad_params")
        from awb_common.admin import platform_settings as platset

        try:
            model_id = platset._normalize_model(params["model_id"], field="model_id")
        except ValueError as error:
            raise NodeOpsError(str(error), "bad_params") from error
        engine = str(params.get("engine") or ENGINE_CLAUDE).strip().lower()
        if engine not in (ENGINE_CLAUDE, ENGINE_CODEX):
            raise NodeOpsError(f"unknown engine: {engine}", "bad_params")
        return self.admin.model_connection_test(model_id, engine=engine)

    def effort_probe(self, params: dict[str, Any]) -> dict[str, Any]:
        """探一批模型在该引擎下真实支持的档位（结果写 platform_settings）。"""
        allowed = {"models", "engine"}
        if set(params) - allowed:
            raise NodeOpsError("effort_probe accepts only models / engine", "bad_params")
        raw_models = params.get("models")
        models: list[str] | None = None
        if raw_models is not None:
            if not isinstance(raw_models, list) or any(not isinstance(m, str) for m in raw_models):
                raise NodeOpsError("models must be a list of model ids", "bad_params")
            models = [m.strip() for m in raw_models if m.strip()]
        engine = str(params.get("engine") or ENGINE_CLAUDE).strip().lower()
        if engine not in (ENGINE_CLAUDE, ENGINE_CODEX):
            raise NodeOpsError(f"unknown engine: {engine}", "bad_params")
        return self.admin.effort_probe(models, engine=engine)

    def effort_probe_clear(self, params: dict[str, Any]) -> dict[str, Any]:
        """清掉某引擎的档位探测结果，回落到网关上报 / 启发式。"""
        if set(params) - {"engine"}:
            raise NodeOpsError("effort_probe_clear accepts only engine", "bad_params")
        engine = str(params.get("engine") or ENGINE_CLAUDE).strip().lower()
        if engine not in (ENGINE_CLAUDE, ENGINE_CODEX):
            raise NodeOpsError(f"unknown engine: {engine}", "bad_params")
        return self.admin.effort_probe_clear(engine=engine)

    def claude_usage(self, params: dict[str, Any]) -> dict[str, Any]:
        """节点共享 Claude 订阅余量(只读,不含 token)。force 时绕过缓存重新代查。"""
        unknown = set(params) - {"force"}
        if unknown:
            raise NodeOpsError("claude_usage accepts only force", "bad_params")
        from awb_common.engine import engine_auth

        return engine_auth.subscription_usage_snapshot(force=params.get("force") is True)

    def _claude_credential_call(self, params: dict[str, Any], action: str) -> dict[str, Any]:
        if params:
            raise NodeOpsError("claude credential operations do not accept credential payloads", "bad_params")
        handlers = {
            "status": self.admin.engine_auth_get,
            "sync": self.admin.claude_auth_sync_host,
            "verify": self.admin.claude_auth_verify,
            "clear": self.admin.claude_auth_clear,
        }
        return handlers[action]()

    def _codex_credential_call(self, params: dict[str, Any], action: str) -> dict[str, Any]:
        if params:
            raise NodeOpsError("codex credential operations do not accept credential payloads", "bad_params")
        handlers = {
            "status": self.admin.codex_auth_status,
            "sync": self.admin.codex_auth_sync_host,
            "verify": self.admin.codex_auth_verify,
            "clear": self.admin.codex_auth_clear,
        }
        return handlers[action]()

    def codex_usage(self, params: dict[str, Any]) -> dict[str, Any]:
        """节点共享 Codex（ChatGPT）订阅余量，``wham/usage`` 同形（只读，不含 token）。"""
        if params:
            raise NodeOpsError("codex_usage accepts no params", "bad_params")
        from awb_common.engine import ENGINE_CODEX, codex_auth, engine_auth

        if engine_auth.get_mode(ENGINE_CODEX) != engine_auth.MODE_SUBSCRIPTION:
            return {"available": False, "reason": "gateway_mode_no_subscription"}
        usage = codex_auth.usage_snapshot()
        if usage is None:
            return {"available": False, "reason": "codex_usage_unavailable"}
        return {"available": True, **usage}

    def user_detail(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        result = self.admin.get_operator(operator.id)
        if result is None:
            raise NodeOpsError("user not found", "not_found")
        return result

    def user_workspace_list(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        return {"workspaces": self.store.list_workspaces_all(operator.name)}

    def user_workspace_create(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        name = str(params.get("workspace_name") or params.get("name") or "").strip()
        if not name:
            raise NodeOpsError("workspace_name required", "bad_params")
        return self.admin.create_workspace(operator.name, name)

    def user_quota_set(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        if "workspace_quota_bytes" not in params and "token_quota_5h" not in params:
            raise NodeOpsError(
                "workspace_quota_bytes or token_quota_5h required", "bad_params"
            )
        value: int | None | object = params.get("workspace_quota_bytes", UNCHANGED)
        tokens: int | None | object = params.get("token_quota_5h", UNCHANGED)
        result = self.admin.update_operator(
            operator.id, workspace_quota_bytes=value, token_quota_5h=tokens
        )
        if result is None:
            raise NodeOpsError("user not found", "not_found")
        return result

    def user_doctor(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        return self.admin.operator_doctor(operator.id)

    def user_provision(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        result = self.admin.provision_operator(operator.id)
        if not result.get("ok") and result.get("code") == "isolation_unix_user_missing":
            rebound = self.admin.rebind_operator_unix(operator.id)
            if not rebound.get("ok"):
                return rebound
            result = self.admin.provision_operator(operator.id)
            result["rebound"] = rebound
        if not result.get("ok") and result.get("code") == "not_found":
            raise NodeOpsError("user not found", "not_found")
        return result

    def user_usage(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        days = max(1, min(int(params.get("days") or 30), 280))
        return self.store.operator_usage(operator.name, days=days)

    def user_delete(self, params: dict[str, Any]) -> dict[str, Any]:
        """控制面删号时先调这里：停运行时、删 Linux 用户、个人目录和本节点的账号记录。

        本节点上没有这个账号（从没登录过、已经删过）算删完了，控制面照常删自己那一行。
        """
        try:
            operator = self._operator(params)
        except NodeOpsError as error:
            if error.code != "not_found":
                raise
            return {"ok": True, "removed": False}
        result = self.admin.delete_operator(operator.id)
        if not result.get("ok"):
            raise NodeOpsError(str(result.get("error") or "user delete failed"), "node_operation_failed")
        return {**result, "removed": True}

    def orphan_cleanup(self, params: dict[str, Any]) -> dict[str, Any]:
        """清掉控制面早已删除、却还留在本节点的账号（旧版删号只删控制面那一行）。

        只动两个条件同时满足的：本节点已不把它当在册账号（active=0），且控制面给的在册账号清单
        （id 和用户名）里没有它。迁到别的节点的账号在控制面仍在册，不会被误删。
        """
        known = {str(item) for item in params.get("known") or [] if str(item).strip()}
        if not known:
            raise NodeOpsError("known user list required", "bad_params")
        removed: list[str] = []
        failed: list[dict[str, str]] = []
        for operator in self.store.list_operators():
            if operator.active or operator.id in known or operator.name in known:
                continue
            result = self.admin.delete_operator(operator.id)
            if result.get("ok"):
                removed.append(operator.name)
            else:
                failed.append({"name": operator.name, "error": str(result.get("error") or "")})
        return {"ok": not failed, "removed": removed, "failed": failed}

    def user_data_cleanup(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        scopes_raw = params.get("scopes")
        if not isinstance(scopes_raw, list):
            raise NodeOpsError("scopes must be a list", "bad_params")
        scopes = {str(scope) for scope in scopes_raw}
        allowed = {"runtime", "sessions", "workspaces", "isolation"}
        if not scopes or scopes - allowed:
            raise NodeOpsError("unsupported or empty cleanup scopes", "bad_params")
        stopped = self.admin._stop_operator_runtime(operator) if "runtime" in scopes or scopes & {"sessions", "workspaces"} else {}
        deleted: dict[str, Any] = {}
        if "workspaces" in scopes:
            deleted.update(self.store.clear_operator_workspaces(operator))
        elif "sessions" in scopes:
            deleted.update(self.store.clear_operator_sessions(operator))
        isolation: dict[str, Any] | None = None
        if "isolation" in scopes:
            userdel_ok = True
            if operator.unix_user:
                from awb_common.isolation import remove_unix_user

                userdel_ok = remove_unix_user(operator.unix_user)
            updated = self.store.set_operator_os_binding(
                operator.id,
                unix_user=None,
                unix_uid=None,
                unix_gid=None,
                home_dir=str(Path(operator.personal_root) / "home"),
                created_unix=False,
            )
            isolation = {
                "userdel_ok": userdel_ok,
                "binding_cleared": updated is not None,
            }
        return {
            "ok": True,
            "user_id": operator.name,
            "scopes": sorted(scopes),
            "stopped": stopped,
            "deleted": deleted,
            "isolation": isolation,
        }

    def _transfer(self) -> Any:
        from awb_common.admin.operator_transfer import OperatorTransfer

        return OperatorTransfer(self.store, self.settings, self.admin)

    def user_data_size(self, params: dict[str, Any]) -> dict[str, Any]:
        """该账号个人目录的总字节数，迁移预检据此估三处磁盘够不够。"""
        from awb_common.quota.disk import usage_bytes

        operator = self._operator(params)
        return {"ok": True, "bytes": usage_bytes(operator.personal_root)}

    def user_data_export(self, params: dict[str, Any]) -> dict[str, Any]:
        """把一个 operator 的落盘数据 + 账本行打成本机归档，供控制面取走。

        调用方（控制面编排）负责先停该用户的运行时再调它，快照才是一致的。
        """
        operator = self._operator(params)
        archive_name = params.get("archive_name")
        return self._transfer().export(
            operator,
            archive_name=str(archive_name) if archive_name else None,
        )

    def user_data_export_cleanup(self, params: dict[str, Any]) -> dict[str, Any]:
        archive_path = str(params.get("archive_path") or "").strip()
        if not archive_path:
            raise NodeOpsError("archive_path required", "bad_params")
        return self._transfer().cleanup_export(archive_path)

    def user_data_import(self, params: dict[str, Any]) -> dict[str, Any]:
        """把归档落回本节点上的这个 operator：账本行 + 文件树 + 属主 + 一致性修复。

        目标 operator 由控制面投影先建好（拿到本节点的 uid/gid），这里只落数据。
        """
        operator = self._operator(params)
        archive_path = str(params.get("archive_path") or "").strip()
        if not archive_path:
            raise NodeOpsError("archive_path required", "bad_params")
        sha256 = params.get("sha256")
        source_root = params.get("source_root")
        try:
            return self._transfer().import_archive(
                operator,
                archive_path=archive_path,
                sha256=str(sha256) if sha256 else None,
                source_root=str(source_root) if source_root else None,
            )
        except Exception as error:  # noqa: BLE001 — 统一成 NodeOpsError 让控制面看到 code
            from awb_common.store.transfer import TransferError

            if isinstance(error, TransferError):
                raise NodeOpsError(str(error), error.code) from error
            raise

    def user_projection_remove(self, params: dict[str, Any]) -> dict[str, Any]:
        """立即把一个用户从本节点摘除：停运行时 + 撤投影，旧节点票随即失效。

        迁移 flip 之后控制面靠它驱逐源节点，不必等下一次心跳对账。
        """
        operator = self._operator(params)
        stopped = self.admin._stop_operator_runtime(operator)
        removed = self.projections.remove(operator.name)
        return {
            "ok": True,
            "user_id": operator.name,
            "operator_id": operator.id,
            "projection_removed": removed,
            "stopped": stopped,
        }

    def user_lifecycle_set(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        lifecycle = str(params.get("lifecycle") or "").strip().lower()
        if lifecycle == "suspended":
            return self.admin.suspend_operator(operator.id, reason=str(params.get("reason") or ""))
        if lifecycle == "archived":
            return self.admin.archive_operator(operator.id)
        if lifecycle == "active":
            if operator.lifecycle == "archived":
                provision = self.admin.provision_operator(operator.id)
                if not provision.get("ok"):
                    raise NodeOpsError(str(provision.get("error") or "user provision failed"), str(provision.get("code") or "node_operation_failed"))
            return self.admin.resume_operator(operator.id)
        raise NodeOpsError("lifecycle must be active, suspended, or archived", "bad_params")

    def user_runtime_stop(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        stopped = self.admin._stop_operator_runtime(operator)
        return {
            "ok": True,
            "user_id": operator.name,
            "operator_id": operator.id,
            "stopped": stopped,
        }
