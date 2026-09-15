from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from awb_cp.control_store import (
    AuthenticationError,
    ConflictError,
    ControlStore,
    NotFoundError,
    hash_secret,
    iso_utc,
    new_opaque_token,
)
from awb_common.config import Settings
from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES
from awb_common.node_tokens import NodeTokenSigner

ROLE_CONTROL_PLANE = "control-plane"
ROLE_EXECUTION_NODE = "execution-node"
VALID_ROLES = frozenset({ROLE_CONTROL_PLANE, ROLE_EXECUTION_NODE})
VALID_NODE_STATUSES = frozenset({"offline", "online", "disabled"})

#: 管理端字段名 → model_overrides 表列名。表里显示名分两列：探测上报的和管理员覆盖的。
#: 档位不在其中（不再人工配置，真值来自档位探测）。``manual`` 是「手工添加模型」标记。
MODEL_FIELD_COLUMNS = {
    "display_name": "display_name_override",
    "context_window": "context_window",
    "oneshot": "is_oneshot",
    "manual": "is_manual",
}

#: 覆盖/分组都按引擎存，缺省引擎跟着全局目录口径走。
DEFAULT_MODEL_ENGINE = DEFAULT_ENGINE


def _migrate_session_policy_keys(settings: dict[str, Any]) -> dict[str, Any]:
    """把存量 runtime.config 里的旧会话策略键 ccmgr_* 改名成引擎中立的 sessions_*。

    会话上限/空闲阈值改成跨引擎共享后键名变了（见 platform_settings 的同名说明）。
    存量部署的 runtime.config 里还留着旧键，读新键读不到会让管理端三项显示为空、
    节点也拿不到值。新键已存在时以新键为准，旧键一律删掉，不留两份。
    """
    legacy = {
        "ccmgr_max_live_sessions": "sessions_max_live",
        "ccmgr_session_idle_ms": "sessions_idle_ms",
        "ccmgr_idle_reap_interval_ms": "sessions_reap_interval_ms",
    }
    out = dict(settings)
    for old, new in legacy.items():
        if old in out:
            value = out.pop(old)
            out.setdefault(new, value)
    return out


def _model_engine(params: dict[str, Any]) -> str:
    """从管理端参数里取引擎；没传按 claude（既有调用方行为）。

    传了不认识的值直接报错，不静默落回 claude —— 那会让管理端拼错引擎名时把 Codex
    的配置写进 Claude，页面上还显示保存成功。
    """
    raw = params.get("engine")
    if raw is None or str(raw).strip() == "":
        return DEFAULT_MODEL_ENGINE
    engine = str(raw).strip().lower()
    if engine not in VALID_ENGINES:
        raise ControlPlaneError(f"unknown engine: {raw}")
    return engine


def _group_models_param(params: dict[str, Any]) -> dict[str, list[str]] | None:
    """取分组绑定的入参；没传返回 None（= 不动绑定）。

    新形状 ``models``：``{engine: [model_id]}``。也吃旧的 ``model_ids: [model_id]``
    （engine 维度上线前 admin-ui / 运维脚本发的），一律当 claude。
    """
    if params.get("models") is not None:
        return dict(params["models"] or {})
    if params.get("model_ids") is not None:
        return {DEFAULT_MODEL_ENGINE: list(params["model_ids"] or [])}
    return None


def operator_identifier(params: dict[str, Any]) -> str:
    """管理端指账号的三种写法：user_id / id / name（后者是用户名）。"""
    return str(params.get("user_id") or params.get("id") or params.get("name") or "")


class ControlPlaneError(RuntimeError):
    code = "control_plane_error"


class ValidationError(ControlPlaneError):
    code = "validation_error"


class ImmutableUsernameError(ControlPlaneError):
    code = "username_immutable"


class LoginError(ControlPlaneError):
    code = "login_failed"


@dataclass
class ControlPlaneService:
    store: ControlStore
    signer: NodeTokenSigner
    settings: Settings
    control_session_ttl_seconds: int = 30 * 24 * 60 * 60
    node_access_ttl_seconds: int = 15 * 60
    node_admin_ttl_seconds: int = 5 * 60
    #: 账号跨节点迁移的节点通信实现，由 app 层注入（见 awb_cp.operator_migration）。
    #: 编排逻辑只认这个协议，测试传假的即可覆盖阶段机而不用起节点。
    migration_transport: Any | None = None

    def __post_init__(self) -> None:
        # 管理端改过的 TTL 存在库里，重启后要盖掉 env/默认值，否则改完一重启就回弹。
        saved = self.store.get_platform_setting("control.settings")
        if not isinstance(saved, dict):
            return
        self.control_session_ttl_seconds = int(
            saved.get("control_session_ttl_sec") or self.control_session_ttl_seconds
        )
        self.node_access_ttl_seconds = int(
            saved.get("node_access_token_ttl_sec") or self.node_access_ttl_seconds
        )
        self.node_admin_ttl_seconds = int(
            saved.get("node_admin_token_ttl_sec") or self.node_admin_ttl_seconds
        )

    def ping(self) -> bool:
        return self.store.ping()

    def create_node(self, *, name: str, public_url: str) -> dict[str, Any]:
        node, credential = self.store.create_node(
            name=self._required(name, "name"),
            public_url=self._url(public_url),
        )
        return {"node": node, "credential": credential, "warnings": self._node_warnings(node)}

    def bootstrap_node(
        self,
        *,
        node_id: str,
        name: str,
        public_url: str,
        credential: str,
    ) -> dict[str, Any]:
        """Idempotently pre-register a development node with an explicit secret."""
        clean_id = self._required(node_id, "node_id")
        clean_name = self._required(name, "name")
        clean_credential = self._required(credential, "credential")
        existing_by_id = self.store.get_node(clean_id)
        existing_by_name = next(
            (node for node in self.store.list_nodes() if node["name"] == clean_name), None
        )
        if existing_by_id is not None or existing_by_name is not None:
            if (
                existing_by_id is None
                or existing_by_name is None
                or existing_by_id["id"] != existing_by_name["id"]
            ):
                raise ConflictError(f"bootstrap node id/name mismatch: {clean_id}/{clean_name}")
            if not self.store.authenticate_node_credential(clean_id, clean_credential):
                raise ConflictError(f"bootstrap credential mismatch for node: {clean_id}")
            return {
                "node": existing_by_id,
                "created": False,
                "warnings": self._node_warnings(existing_by_id),
            }
        node, _ = self.store.create_node(
            node_id=clean_id,
            name=clean_name,
            public_url=self._url(public_url),
            credential=clean_credential,
        )
        return {"node": node, "created": True, "warnings": self._node_warnings(node)}

    def list_nodes(self) -> list[dict[str, Any]]:
        return self.store.list_nodes()

    def get_node(self, node_id: str) -> dict[str, Any]:
        node = self.store.get_node(node_id)
        if node is None:
            raise NotFoundError(f"node not found: {node_id}")
        return node

    def update_node(
        self,
        node_id: str,
        *,
        name: str | None = None,
        public_url: str | None = None,
        status: str | None = None,
    ) -> dict[str, Any]:
        changes: dict[str, Any] = {}
        if name is not None:
            changes["name"] = self._required(name, "name")
        if public_url is not None:
            changes["public_url"] = self._url(public_url)
        if status is not None:
            if status not in VALID_NODE_STATUSES:
                raise ValidationError(f"invalid node status: {status}")
            changes["status"] = status
        node = self.store.update_node(node_id, **changes)
        return {"node": node, "warnings": self._node_warnings(node)}

    def rotate_node_credential(self, node_id: str) -> dict[str, Any]:
        return {"node_id": node_id, "credential": self.store.rotate_node_credential(node_id)}

    def register_node(
        self,
        *,
        node_id: str,
        credential: str,
        public_url: str | None = None,
        server_version: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._require_node_credential(node_id, credential)
        changes: dict[str, Any] = {}
        if public_url is not None:
            changes["public_url"] = self._url(public_url)
        if server_version is not None:
            changes["server_version"] = self._required(server_version, "server_version")
        if metadata is not None:
            changes["metadata"] = metadata
        node = self.store.register_node(node_id, **changes)
        admin_token, expires_at = self.signer.issue_admin_token(
            node_id=node_id, ttl_seconds=self.node_admin_ttl_seconds
        )
        return {
            "node": node,
            "node_admin_token": admin_token,
            "node_admin_token_expires_at": self._timestamp(expires_at),
            "warnings": self._node_warnings(node),
            "control_signing_public_key": self.signer.public_key_pem,
            "user_projections": self.store.list_user_projections(node_id),
        }

    def heartbeat_node(
        self,
        *,
        node_id: str,
        credential: str,
        server_version: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._require_node_credential(node_id, credential)
        changes: dict[str, Any] = {}
        if server_version is not None:
            changes["server_version"] = self._required(server_version, "server_version")
        if metadata is not None:
            changes["metadata"] = metadata
        node = self.store.heartbeat_node(node_id, **changes)
        return {
            "node": node,
            "warnings": self._node_warnings(node),
            "user_projections": self.store.list_user_projections(node_id),
        }

    def create_user(
        self,
        *,
        username: str,
        password: str | None = None,
        display_name: str | None = None,
        node_id: str | None = None,
        active: bool = True,
    ) -> dict[str, Any]:
        initial_password = password or new_opaque_token("")[:16]
        user = self.store.create_user(
            username=self._required(username, "username"),
            password=self._password(initial_password),
            display_name=display_name.strip() if display_name and display_name.strip() else None,
            active=active,
        )
        warnings: list[str] = []
        assignment = None
        if node_id is not None:
            assigned = self.assign_user(user["id"], node_id)
            assignment = assigned["assignment"]
            warnings = assigned["warnings"]
        return {
            "user": user,
            "assignment": assignment,
            "warnings": warnings,
            "initial_password": initial_password,
        }

    def update_user(
        self,
        user_id: str,
        *,
        username: str | None = None,
        display_name: str | None = None,
        password: str | None = None,
        active: bool | None = None,
        node_id: str | None = None,
    ) -> dict[str, Any]:
        changes: dict[str, Any] = {}
        if username is not None:
            current = self.store.get_user(user_id)
            if current is None:
                raise NotFoundError(f"user not found: {user_id}")
            requested_username = self._required(username, "username")
            if requested_username != current["username"]:
                raise ImmutableUsernameError("username cannot be changed")
        if display_name is not None:
            changes["display_name"] = self._required(display_name, "display_name")
        if password is not None:
            changes["password"] = self._password(password)
        if active is not None:
            changes["active"] = active
        user = self.store.update_user(user_id, **changes)
        revoked_sessions = self.store.revoke_user_control_sessions(user_id) if password is not None else 0
        assignment = self.store.get_user_assignment(user_id)
        warnings: list[str] = []
        if node_id is not None:
            assigned = self.assign_user(user_id, node_id)
            assignment = assigned["assignment"]
            warnings = assigned["warnings"]
        elif assignment:
            node = self.store.get_node(assignment["node_id"])
            warnings = self._node_warnings(node) if node else ["assigned_node_missing"]
        return {
            "user": user,
            "assignment": assignment,
            "warnings": warnings,
            "revoked_control_sessions": revoked_sessions,
        }

    def assign_user(self, user_id: str, node_id: str) -> dict[str, Any]:
        if self.store.get_user(user_id) is None:
            raise NotFoundError(f"user not found: {user_id}")
        node = self.store.get_node(node_id)
        if node is None:
            raise NotFoundError(f"node not found: {node_id}")
        assignment = self.store.assign_user(user_id, node_id)
        return {"assignment": assignment, "warnings": self._node_warnings(node)}

    def password_login(self, *, username: str, password: str) -> dict[str, Any]:
        user = self.store.authenticate_user(username, password)
        if user is None:
            raise LoginError("invalid username or password")
        assignment = self.store.get_user_assignment(user["id"])
        if assignment is None:
            raise LoginError("user has no assigned execution node")
        node = self.store.get_node(assignment["node_id"])
        if node is None:
            raise LoginError("assigned execution node does not exist")
        control_token, control_expires_at = self._new_control_session(user["id"])
        node_token, node_expires_at = self.signer.issue_access_token(
            user_id=user["id"],
            node_id=node["id"],
            assignment_revision=int(assignment["revision"]),
            ttl_seconds=self.node_access_ttl_seconds,
        )
        return self._login_response(
            user=user,
            node=node,
            control_token=control_token,
            control_expires_at=control_expires_at,
            node_token=node_token,
            node_expires_at=node_expires_at,
            assignment_revision=int(assignment["revision"]),
        )

    def logout(self, control_token: str) -> dict[str, Any]:
        return {"logged_out": self.store.revoke_control_session(hash_secret(control_token))}

    # Admin UI/RPC adapters. Control Plane users are presented as operators there.
    def admin_node_list(self) -> list[dict[str, Any]]:
        return self.list_nodes()

    def admin_node_get(self, node_id: str) -> dict[str, Any]:
        return self.get_node(node_id)

    def admin_node_update(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self.update_node(node_id, **changes)

    def admin_node_rotate_credential(self, node_id: str) -> dict[str, Any]:
        return self.rotate_node_credential(node_id)

    def admin_operator_create(self, **params: Any) -> dict[str, Any]:
        return self.create_user(**params)

    def admin_operator_update(self, user_id: str, **changes: Any) -> dict[str, Any]:
        return self.update_user(user_id, **changes)

    def admin_operator_assign(self, user_id: str, node_id: str) -> dict[str, Any]:
        return self.assign_user(user_id, node_id)

    def refresh_node_token(self, control_token: str) -> dict[str, Any]:
        old_hash = hash_secret(control_token)
        session = self._active_session(old_hash)
        user = self.store.get_user(session["user_id"])
        if user is None or not user["active"]:
            raise AuthenticationError("control session user is inactive")
        assignment = self.store.get_user_assignment(user["id"])
        if assignment is None:
            raise AuthenticationError("control session user has no assigned node")
        node = self.store.get_node(assignment["node_id"])
        if node is None:
            raise AuthenticationError("assigned execution node does not exist")
        new_control_token = new_opaque_token("cps_")
        control_expires_at = self._future_iso(self.control_session_ttl_seconds)
        self.store.refresh_control_session(
            old_token_hash=old_hash,
            new_token_hash=hash_secret(new_control_token),
            expires_at=control_expires_at,
        )
        node_token, node_expires_at = self.signer.issue_access_token(
            user_id=user["id"],
            node_id=node["id"],
            assignment_revision=int(assignment["revision"]),
            ttl_seconds=self.node_access_ttl_seconds,
        )
        return self._login_response(
            user=user,
            node=node,
            control_token=new_control_token,
            control_expires_at=control_expires_at,
            node_token=node_token,
            node_expires_at=node_expires_at,
            assignment_revision=int(assignment["revision"]),
        )

    # ---- runtime config -------------------------------------------------

    def runtime_config(self) -> dict[str, Any]:
        """当前要下发给节点的运行时配置；库里还没有就按进程环境写一份初始值。

        存量配置里可能留着早就退役的键（``isolation_default_mode`` 之类），每次读
        都过一遍白名单并回写，否则它们会一直跟着 revision 漂到节点上。
        """
        from awb_common.node_ops import NodeOperations

        saved = self.store.get_platform_setting("runtime.config")
        if isinstance(saved, dict) and isinstance(saved.get("settings"), dict):
            filtered = NodeOperations.filter_runtime_settings(dict(saved["settings"]))
            # 会话策略键名引擎中立化后的迁移：存量 runtime.config 里是旧的 ccmgr_*，
            # 改成 sessions_* 并删掉旧键，否则 platform_settings() 读新键读不到、
            # 管理端三项显示为空。只迁一次，迁完与 filtered 一起回写。
            filtered = _migrate_session_policy_keys(filtered)
            if filtered != saved["settings"]:
                saved = {**saved, "settings": filtered}
                self.store.set_platform_setting("runtime.config", saved, updated_by="sanitize")
            return saved
        settings_payload = {
            "public_base_url": str(self.settings.public_base_url or "").rstrip("/"),
            "auth_mode": os.environ.get("AWB_ENGINE_AUTH_MODE") or "gateway",
            # Codex 的认证模式单独一维；缺省与 Claude 同源（旧部署只有一个开关）。
            "codex_auth_mode": (
                os.environ.get("AWB_CODEX_AUTH_MODE")
                or os.environ.get("AWB_ENGINE_AUTH_MODE")
                or "gateway"
            ),
            "gateway_base_url": (os.environ.get("ANTHROPIC_BASE_URL") or "").rstrip("/") or None,
            "gateway_api_key": os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN") or None,
            "model_overrides": {},
            "model_groups": {},
            "default_model_group_id": "",
            "sessions_max_live": int(
                os.environ.get("AWB_SESSION_MAX_LIVE")
                or os.environ.get("AWB_CC_MGR_MAX_LIVE_SESSIONS")
                or 5
            ),
            "sessions_idle_ms": int(
                os.environ.get("AWB_SESSION_IDLE_MS")
                or os.environ.get("AWB_CC_MGR_SESSION_IDLE_MS")
                or 1_800_000
            ),
            "sessions_reap_interval_ms": int(
                os.environ.get("AWB_SESSION_REAP_INTERVAL_MS")
                or os.environ.get("AWB_CC_MGR_IDLE_REAP_INTERVAL_MS")
                or 60_000
            ),
            "upload_max_bytes": int(getattr(self.settings, "upload_max_bytes", 500 * 1024 * 1024)),
            "workspace_quota_enabled": bool(self.settings.workspace_quota_enabled),
            "workspace_quota_bytes": int(self.settings.workspace_quota_bytes or 0),
            "token_quota_5h": int(os.environ.get("AWB_TOKEN_QUOTA_5H") or 0),
            "gitlab_base_url": (os.environ.get("AWB_GITLAB_BASE_URL") or "").rstrip("/"),
            "gitlab_project_path": (os.environ.get("AWB_GITLAB_PROJECT_PATH") or "").strip("/"),
            "gitlab_token": os.environ.get("AWB_GITLAB_TOKEN") or None,
        }
        initial = {"revision": 1, "settings": settings_payload, "updated_at": None}
        self.store.set_platform_setting("runtime.config", initial, updated_by="bootstrap")
        return initial

    def runtime_settings(self) -> dict[str, Any]:
        desired = self.runtime_config()
        nodes = [
            {
                "node_id": node["id"],
                "desired_revision": int(node.get("desired_config_revision") or desired["revision"]),
                "applied_revision": int(node.get("applied_config_revision") or 0),
                "status": node.get("config_sync_status") or "pending",
                "error": node.get("config_sync_error"),
                "applied_at": node.get("config_applied_at"),
            }
            for node in self.list_nodes()
        ]
        return {**desired, "sync": {"nodes": nodes, "all_applied": bool(nodes) and all(row["status"] == "applied" and row["applied_revision"] == desired["revision"] for row in nodes)}}

    def update_runtime_settings(self, params: dict[str, Any]) -> dict[str, Any]:
        params = {key: value for key, value in params.items() if key != "node_id"}
        from awb_common.node_ops import NodeOperations
        from awb_common.admin.platform_settings import (
            MODEL_CONTEXT_MAX, MODEL_CONTEXT_MIN,
            TOKEN_QUOTA_MAX,
            UPLOAD_MAX_BYTES_MAX, UPLOAD_MAX_BYTES_MIN, WORKSPACE_QUOTA_BYTES_MAX,
            normalize_context_window,
        )

        allowed = NodeOperations.SETTINGS_PATCH_KEYS - {"clear_gateway_api_key", "clear_gitlab_token"}
        # 两个引擎的认证模式各一维（下发给节点时 cp 侧只搬值，真正的模式切换在节点）。
        allowed = allowed | {"auth_mode", "codex_auth_mode"}
        unknown = set(params) - allowed - {"clear_gateway_api_key", "clear_gitlab_token"}
        if unknown:
            raise ControlPlaneError("unsupported runtime settings: " + ", ".join(sorted(unknown)))
        current = self.runtime_config()
        values = dict(current["settings"])
        values.update({key: value for key, value in params.items() if key in allowed})
        if params.get("clear_gateway_api_key"):
            values["gateway_api_key"] = None
        if params.get("clear_gitlab_token"):
            values["gitlab_token"] = None
        for key, low, high in (
            ("sessions_max_live", 1, 100),
            ("sessions_idle_ms", 10_000, 86_400_000),
            ("sessions_reap_interval_ms", 1_000, 3_600_000),
            ("upload_max_bytes", UPLOAD_MAX_BYTES_MIN, UPLOAD_MAX_BYTES_MAX),
            ("workspace_quota_bytes", 0, WORKSPACE_QUOTA_BYTES_MAX),
            ("token_quota_5h", 0, TOKEN_QUOTA_MAX),
        ):
            # 老部署的 runtime.config 里没有后加的键，缺就按 0 处理（token 额度 0 = 不限）。
            number = int(values.get(key) or 0)
            if number < low or number > high:
                raise ControlPlaneError(f"{key} must be {low}-{high}")
            values[key] = number
        # model_overrides 一律从覆盖表重算，忽略调用方传进来的值：表是事实，
        # 配置里那份只是推给节点的副本，留第二个写入口就会两边慢慢对不上。
        # wire 形状 {engine: {model_id: {...}}}，两个引擎各一份。
        overrides: dict[str, dict[str, dict[str, Any]]] = {}
        for engine in VALID_ENGINES:
            per_engine: dict[str, dict[str, Any]] = {}
            for model_id, override in self.store.model_override_map(engine=engine).items():
                context = override.get("context_window")
                if context is not None:
                    context = int(context)
                    if not MODEL_CONTEXT_MIN <= context <= MODEL_CONTEXT_MAX:
                        raise ControlPlaneError(
                            f"model override {engine}/{model_id} context_window is invalid"
                        )
                    override["context_window"] = normalize_context_window(str(model_id), context)
                per_engine[model_id] = override
            overrides[engine] = per_engine
        values["model_overrides"] = overrides
        # 档位探测结果：CP 是事实源，原样下发（探测由执行节点跑完再回推到这里）。
        # 不做二次校验——它是上游实测，值域由探测模块按引擎裁剪过。
        probes = values.get("effort_probes")
        if not isinstance(probes, dict):
            values["effort_probes"] = {}
        groups = values.get("model_groups") or {}
        if not isinstance(groups, dict):
            raise ControlPlaneError("model_groups must be an object")
        normalized_groups: dict[str, dict[str, list[str]]] = {}
        for group_id, per_engine in groups.items():
            if isinstance(per_engine, list):
                # 升级前写进去的旧形状 {gid: [model_id]}：那时两个引擎共享同一份
                # 分组，就地补成两个引擎都有，别让它把这次写入整个挡下来。
                ids = [m for m in per_engine if isinstance(m, str)]
                normalized_groups[str(group_id)] = {eng: list(ids) for eng in VALID_ENGINES}
                continue
            if not isinstance(per_engine, dict):
                raise ControlPlaneError(f"model group {group_id} must map to {{engine: [model ids]}}")
            per_engine_out: dict[str, list[str]] = {}
            for engine, model_ids in per_engine.items():
                if engine not in VALID_ENGINES:
                    raise ControlPlaneError(f"model group {group_id} has unknown engine {engine}")
                if not isinstance(model_ids, list) or any(not isinstance(m, str) for m in model_ids):
                    raise ControlPlaneError(
                        f"model group {group_id}/{engine} must map to a list of model ids"
                    )
                per_engine_out[str(engine)] = list(model_ids)
            normalized_groups[str(group_id)] = per_engine_out
        values["model_groups"] = normalized_groups
        groups = normalized_groups
        default_group = values.get("default_model_group_id") or ""
        if not isinstance(default_group, str):
            raise ControlPlaneError("default_model_group_id must be a string")
        if default_group and default_group not in groups:
            raise ControlPlaneError(f"unknown default model group: {default_group}")
        values["default_model_group_id"] = default_group
        desired = {
            "revision": int(current["revision"]) + 1,
            "settings": values,
            "updated_at": iso_utc(),
        }
        self.store.set_platform_setting("runtime.config", desired, updated_by="admin")
        for node in self.list_nodes():
            self.store.update_node(
                node["id"], desired_config_revision=desired["revision"],
                config_sync_status="pending", config_sync_error=None,
            )
        return self.runtime_settings()

    def record_node_config_sync(
        self,
        *,
        node_id: str,
        reported_revision: int | None,
        status: str | None,
        error: str | None,
    ) -> dict[str, Any]:
        """按节点上报的 revision / 状态记一次配置同步，并回带该发给它的配置。"""
        desired = self.runtime_config()
        revision = int(desired["revision"])
        reported = max(0, int(reported_revision or 0))
        resolved = str(status or ("applied" if reported == revision else "pending"))
        if reported == revision and resolved == "applied":
            self.store.update_node(
                node_id,
                desired_config_revision=revision,
                applied_config_revision=reported,
                config_sync_status="applied",
                config_sync_error=None,
                config_applied_at=iso_utc(),
            )
        elif resolved == "failed":
            self.store.update_node(
                node_id,
                desired_config_revision=revision,
                applied_config_revision=reported,
                config_sync_status="failed",
                config_sync_error=str(error or "runtime config apply failed")[:2000],
            )
        else:
            self.store.update_node(
                node_id,
                desired_config_revision=revision,
                applied_config_revision=reported,
                config_sync_status="pending",
                config_sync_error=None,
            )
        return {
            "runtime_config": desired,
            "config_sync": {
                "desired_revision": revision,
                "applied_revision": reported,
                "status": resolved,
                "error": error,
            },
        }

    # ---- nodes ----------------------------------------------------------

    def list_nodes_with_user_counts(self) -> list[dict[str, Any]]:
        """管理端节点表：心跳过期算离线，心跳里的资源快照摊平，带上归属账号数。"""
        counts: dict[str, int] = {}
        for user in self.store.list_users():
            node_id = user.get("home_node_id")
            if node_id:
                counts[node_id] = counts.get(node_id, 0) + 1
        result: list[dict[str, Any]] = []
        for node in self.list_nodes():
            status = node.get("status") or "offline"
            heartbeat = node.get("last_heartbeat_at")
            if heartbeat and status == "online":
                try:
                    age = (datetime.now(timezone.utc) - datetime.fromisoformat(str(heartbeat))).total_seconds()
                    if age > self.settings.node_offline_after_sec:
                        status = "offline"
                except ValueError:
                    status = "offline"
            metadata = node.get("metadata") or {}
            resources = metadata.get("resources") or {}
            system = resources.get("system") if isinstance(resources, dict) else {}
            system = system if isinstance(system, dict) else {}
            cpu = system.get("cpu") if isinstance(system.get("cpu"), dict) else {}
            memory = system.get("memory") if isinstance(system.get("memory"), dict) else {}
            disk = system.get("disk") if isinstance(system.get("disk"), dict) else {}
            memory_total = int(memory.get("total_bytes") or 0)
            memory_used = int(memory.get("used_bytes") or 0)
            disk_total = int(disk.get("total_bytes") or 0)
            disk_used = int(disk.get("used_bytes") or 0)
            operators = resources.get("operators") if isinstance(resources, dict) else []
            process_count = sum(
                int(
                    row.get("process_count")
                    or ((row.get("claude") or {}).get("process_count") if isinstance(row.get("claude"), dict) else 0)
                    or 0
                )
                for row in (operators if isinstance(operators, list) else [])
                if isinstance(row, dict)
            )
            active_sessions = sum(
                int(
                    row.get("active_sessions")
                    or (
                        ((row.get("claude") or {}).get("live_sessions") or {}).get("count")
                        if isinstance((row.get("claude") or {}).get("live_sessions"), dict)
                        else 0
                    )
                    or 0
                )
                for row in (operators if isinstance(operators, list) else [])
                if isinstance(row, dict)
            )
            result.append(
                {
                    **node,
                    "status": status,
                    "version": node.get("server_version"),
                    "users_count": counts.get(node["id"], 0),
                    "resource": {
                        "cpu_percent": cpu.get("usage_percent"),
                        "memory_used_bytes": memory_used or None,
                        "memory_total_bytes": memory_total or None,
                        "memory_percent": round(memory_used / memory_total * 100, 1) if memory_total else None,
                        "disk_used_bytes": disk_used or None,
                        "disk_total_bytes": disk_total or None,
                        "disk_percent": round(disk_used / disk_total * 100, 1) if disk_total else None,
                        "active_sessions": active_sessions or len(metadata.get("live_sessions") or []),
                        "process_count": process_count,
                        "collected_at": resources.get("cached_at") if isinstance(resources, dict) else None,
                        "raw": resources,
                    },
                    "subscription": metadata.get("subscription") or {},
                }
            )
        return result

    # ---- operators ------------------------------------------------------

    def operator_view(self, identifier: str) -> dict[str, Any]:
        """管理端账号视图：库里的账号 + 归属节点心跳里报上来的那份运行时资源。"""
        user = self.store.get_user(identifier) or self.store.get_user_by_username(identifier)
        if user is None:
            raise NotFoundError(f"user not found: {identifier}")
        assignment = self.store.get_user_assignment(user["id"])
        node = self.get_node(assignment["node_id"]) if assignment else None
        resource_user: dict[str, Any] = {}
        if node:
            resources = (node.get("metadata") or {}).get("resources") or {}
            operators = resources.get("operators") if isinstance(resources, dict) else []
            resource_user = next(
                (
                    row for row in (operators if isinstance(operators, list) else [])
                    if isinstance(row, dict)
                    and str(row.get("operator_id") or row.get("name") or "")
                    in {user["id"], user["username"]}
                ),
                {},
            )
        disk = resource_user.get("disk") if isinstance(resource_user.get("disk"), dict) else {}
        claude = resource_user.get("claude") if isinstance(resource_user.get("claude"), dict) else {}
        live_sessions = claude.get("live_sessions") if isinstance(claude.get("live_sessions"), dict) else {}
        return {
            **user,
            **self.store.user_session_summary(user["id"]),
            "name": user["username"],
            "home_node_id": assignment["node_id"] if assignment else None,
            "home_node_name": node.get("name") if node else None,
            "assignment_revision": assignment["revision"] if assignment else None,
            "unix_user": resource_user.get("unix_user"),
            "unix_uid": resource_user.get("unix_uid"),
            "unix_gid": resource_user.get("unix_gid"),
            "workspace_count": len(disk.get("workspaces") or []),
            "session_count": int(live_sessions.get("count") or 0),
            "last_session_at": resource_user.get("last_activity_at"),
            # 模型分组：null = 没挂组 = 目录全放行。
            "model_group_id": user.get("model_group_id") or None,
            "model_group_name": (
                (self.store.get_model_group(str(user["model_group_id"])) or {}).get("name")
                if user.get("model_group_id")
                else None
            ),
        }

    def list_operators(self) -> list[dict[str, Any]]:
        return [self.operator_view(user["id"]) for user in self.store.list_users()]

    def projection_payload(self, user: dict[str, Any]) -> dict[str, Any]:
        assignment = self.store.get_user_assignment(user["id"])
        if assignment is None:
            raise ControlPlaneError("user has no assigned execution node")
        return {
            "user_id": user["id"],
            "username": user["username"],
            "display_name": user.get("display_name") or user["username"],
            "active": bool(user.get("active", True)),
            "lifecycle": str(user.get("lifecycle") or "active"),
            "model_group_id": user.get("model_group_id") or None,
            "assignment_revision": int(assignment["revision"]),
        }

    def create_operator(
        self, params: dict[str, Any], push_projection: Callable[[str, dict[str, Any]], Any]
    ) -> dict[str, Any]:
        node_id = str(params.get("home_node_id") or params.get("node_id") or "")
        if not node_id:
            raise ControlPlaneError("home_node_id is required")
        result = self.create_user(
            username=str(params.get("username") or params.get("name") or ""),
            display_name=params.get("display_name"),
            node_id=node_id,
            active=bool(params.get("active", True)),
        )
        projection = push_projection(node_id, result["user"])
        warnings = list(result.get("warnings") or [])
        if isinstance(projection, dict) and projection.get("ok") is False:
            warnings.append("node_projection_pending")
        return {
            "operator": self.operator_view(result["user"]["id"]),
            "initial_password": result["initial_password"],
            "warnings": warnings,
            "projection": projection,
        }

    def assign_operator(
        self,
        params: dict[str, Any],
        push_projection: Callable[[str, dict[str, Any]], Any],
        stop_runtime: Callable[[str, str], Any],
    ) -> dict[str, Any]:
        current = self.operator_view(operator_identifier(params))
        previous_node_id = str(current.get("home_node_id") or "")
        target_node_id = str(params.get("home_node_id") or params.get("node_id") or "")
        result = self.assign_user(current["id"], target_node_id)
        if previous_node_id and previous_node_id != target_node_id:
            # 旧节点上的运行时停不掉不该拦住迁移：账号已经挂到新节点了。
            try:
                stop_runtime(previous_node_id, current["id"])
            except ControlPlaneError:
                pass
        user = self.store.get_user(current["id"]) or current
        projection = push_projection(target_node_id, user)
        warnings = list(result.get("warnings") or [])
        if isinstance(projection, dict) and projection.get("ok") is False:
            warnings.append("node_projection_pending")
        return {
            "operator": self.operator_view(current["id"]),
            "warnings": warnings,
            "projection": projection,
        }

    def operator_migration_plan(self, params: dict[str, Any]) -> dict[str, Any]:
        """迁移预检：只读，返回 blockers/warnings 供管理端确认后再动手。"""
        from awb_cp.operator_migration import build_plan

        if self.migration_transport is None:
            raise ControlPlaneError("migration transport is not configured")
        return build_plan(self, params)

    def start_operator_migration(self, params: dict[str, Any]) -> dict[str, Any]:
        """启动一次迁移（后台线程跑）。返回作业行，管理端按 id 轮询进度。"""
        import threading

        from awb_cp.operator_migration import MIGRATIONS_DIR, build_plan, run_migration

        if self.migration_transport is None:
            raise ControlPlaneError("migration transport is not configured")
        plan = build_plan(self, params)
        if plan["blockers"]:
            raise ControlPlaneError(
                "migration blocked: " + ", ".join(plan["blockers"])
            )
        user_id = plan["user_id"]
        existing = self.store.active_migration_for_user(user_id)
        if existing is not None:
            raise ControlPlaneError(
                f"a migration is already running for this user: {existing['id']}"
            )
        migration = self.store.create_migration(
            user_id, plan["source_node_id"], plan["target_node_id"]
        )
        local_dir = Path(self.settings.data_dir) / MIGRATIONS_DIR

        def _run() -> None:
            try:
                run_migration(self, self.store, migration, local_dir=local_dir)
            except Exception:  # noqa: BLE001 — 线程里绝不能让异常逃逸
                import logging

                logging.getLogger("awb.cp.migration").exception(
                    "migration thread crashed: %s", migration["id"]
                )
                self.store.update_migration(
                    migration["id"],
                    state="failed",
                    error_text="migration thread crashed",
                )

        threading.Thread(
            target=_run, name=f"migration-{migration['id']}", daemon=True
        ).start()
        return {"migration": migration, "plan": plan}

    def operator_migration_status(self, params: dict[str, Any]) -> dict[str, Any]:
        migration_id = str(
            params.get("migration_id") or params.get("id") or ""
        ).strip()
        if migration_id:
            migration = self.store.get_migration(migration_id)
            if migration is None:
                raise NotFoundError(f"migration not found: {migration_id}")
            return {"migration": migration}
        user_id = operator_identifier(params)
        if not user_id:
            raise ControlPlaneError("migration_id or user_id is required")
        return {
            "migration": self.store.latest_migration_for_user(user_id),
        }

    def cleanup_migrated_source(self, params: dict[str, Any]) -> dict[str, Any]:
        """清掉源节点上某用户的数据（迁移成功后的显式收尾，给回滚窗口留够再说）。

        只在「该用户当前已不在这个节点上」时允许，避免误删正在用的数据。
        """
        if self.migration_transport is None:
            raise ControlPlaneError("migration transport is not configured")
        user_id = operator_identifier(params)
        migration_id = str(params.get("migration_id") or "").strip()
        if migration_id:
            migration = self.store.get_migration(migration_id)
            if migration is None:
                raise NotFoundError(f"migration not found: {migration_id}")
            if migration["state"] != "succeeded":
                raise ControlPlaneError("only a succeeded migration can be cleaned up")
            user_id = migration["user_id"]
            source_node_id = migration["source_node_id"]
        else:
            source_node_id = str(
                params.get("source_node_id") or params.get("node_id") or ""
            ).strip()
        current = self.operator_view(user_id)
        if not source_node_id:
            raise ControlPlaneError("source_node_id is required")
        if str(current.get("home_node_id") or "") == source_node_id:
            raise ControlPlaneError("user is still assigned to that node; refusing cleanup")
        result = self.migration_transport.clear_user_data(source_node_id, user_id)
        return {"user_id": user_id, "source_node_id": source_node_id, "cleanup": result}

    def set_operator_lifecycle(        self,
        identifier: str,
        lifecycle: str,
        *,
        reason: Any,
        notify_node: Callable[[dict[str, Any]], Any],
    ) -> dict[str, Any]:
        current = self.operator_view(identifier)
        node_result = notify_node(
            {"id": current["id"], "lifecycle": lifecycle, "reason": reason}
        )
        user = self.store.update_user(current["id"], lifecycle=lifecycle)
        if lifecycle != "active":
            self.store.revoke_user_control_sessions(current["id"])
        return {"operator": self.operator_view(user["id"]), "node": node_result}

    def delete_operator(self, identifier: str) -> dict[str, Any]:
        current = self.operator_view(identifier)
        return {"deleted": self.store.delete_user(current["id"]), "name": current["username"]}

    def set_operator_model_group(
        self, params: dict[str, Any], push_projection: Callable[[str, dict[str, Any]], Any]
    ) -> dict[str, Any]:
        user_id = operator_identifier(params)
        if not user_id:
            raise ControlPlaneError("user_id is required")
        raw = params.get("group_id") if "group_id" in params else params.get("model_group_id")
        group_id = str(raw).strip() if raw else None
        user = self.store.set_user_model_group(user_id, group_id)
        assignment = self.store.get_user_assignment(user_id)
        warnings: list[str] = []
        if assignment:
            pushed = push_projection(str(assignment["node_id"]), user)
            if isinstance(pushed, dict) and pushed.get("ok") is False:
                warnings.append("node_projection_pending")
        return {"user": self.operator_view(user_id), "warnings": warnings}

    # ---- models ---------------------------------------------------------

    def model_group_overview(self) -> dict[str, Any]:
        """分组页要的全部数据。

        **没有「登记表」了**：哪些模型可用由当期目录回答，模型页会按引擎/模式把它算
        出来。这里只出分组、覆盖（含 ``manual`` 标记）与默认分组。
        """
        return {
            "groups": self.store.list_model_groups(),
            "overrides": {
                engine: self.store.model_override_map(engine=engine)
                for engine in VALID_ENGINES
            },
            "default_group_id": str(
                self.runtime_config()["settings"].get("default_model_group_id") or ""
            ),
        }

    def create_model_group(self, params: dict[str, Any]) -> dict[str, Any]:
        name = str(params.get("name") or "").strip()
        if not name:
            raise ControlPlaneError("name is required")
        if len(name) > 128:
            raise ControlPlaneError("name too long")
        description = params.get("description")
        group = self.store.create_model_group(
            name=name, description=str(description).strip()[:512] if description else None
        )
        models_param = _group_models_param(params)
        if models_param is not None:
            group = self.store.set_model_group_models(group["id"], models_param)
        self._sync_model_groups_to_nodes()
        return {"group": group, **self.model_group_overview()}

    def update_model_group(self, params: dict[str, Any]) -> dict[str, Any]:
        group_id = str(params.get("group_id") or params.get("id") or "").strip()
        if not group_id:
            raise ControlPlaneError("group_id is required")
        changes: dict[str, Any] = {}
        if params.get("name") is not None:
            name = str(params["name"]).strip()
            if not name or len(name) > 128:
                raise ControlPlaneError("name is required")
            changes["name"] = name
        if "description" in params:
            description = params["description"]
            changes["description"] = str(description).strip()[:512] if description else None
        group = self.store.update_model_group(group_id, **changes)
        models_param = _group_models_param(params)
        if models_param is not None:
            group = self.store.set_model_group_models(group_id, models_param)
        self._sync_model_groups_to_nodes()
        return {"group": group, **self.model_group_overview()}

    def delete_model_group(
        self, params: dict[str, Any], push_projection: Callable[[str, dict[str, Any]], Any]
    ) -> dict[str, Any]:
        group_id = str(params.get("group_id") or params.get("id") or "").strip()
        if not group_id:
            raise ControlPlaneError("group_id is required")
        removed = self.store.delete_model_group(group_id)
        if removed:
            # 组没了，挂在它上面的用户落回「不挂组 = 全放行」，projection 要跟着推。
            for user in self.store.list_users():
                if user.get("home_node_id"):
                    push_projection(str(user["home_node_id"]), user)
            self._sync_model_groups_to_nodes()
        return {"deleted": removed, **self.model_group_overview()}

    def set_default_model_group(self, params: dict[str, Any]) -> dict[str, Any]:
        raw = params.get("group_id") if "group_id" in params else params.get("default_group_id")
        group_id = str(raw).strip() if raw else ""
        if group_id and self.store.get_model_group(group_id) is None:
            raise ControlPlaneError(f"model group not found: {group_id}")
        self._sync_model_groups_to_nodes()
        self.update_runtime_settings({"default_model_group_id": group_id})
        return self.model_group_overview()

    def set_model_override(self, params: dict[str, Any]) -> dict[str, Any]:
        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ControlPlaneError("model_id is required")
        engine = _model_engine(params)
        present = [key for key in MODEL_FIELD_COLUMNS if key in params]
        if not present:
            raise ControlPlaneError("model override fields are required")
        # 只写传进来的字段：标辅助模型这种单字段调用不该顺手清掉显示名和窗口覆盖。
        # 显式传 null 仍然是「清掉这一项」；辅助模型的互斥由 store 按引擎保证。
        fields = {MODEL_FIELD_COLUMNS[key]: params[key] for key in present}
        if fields.get("is_oneshot") is None and "oneshot" in params:
            fields["is_oneshot"] = False
        # 「手工添加模型」现在没有登记表可写：它就是这个引擎下的一份覆盖，带 is_manual
        # 标记。该标记让目录把它列出来（上游没报也算）。
        if fields.get("is_manual") is None and "manual" in params:
            fields["is_manual"] = bool(params["manual"])
        self.store.set_model_attributes(model_id, engine=engine, **fields)
        return self._sync_model_overrides_to_nodes()

    def clear_model_override(self, params: dict[str, Any]) -> dict[str, Any]:
        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ControlPlaneError("model_id is required")
        engine = _model_engine(params)
        self.store.clear_model_attributes(model_id, engine=engine)
        return self._sync_model_overrides_to_nodes()

    def _sync_model_groups_to_nodes(self) -> None:
        """把分组表的当前样子推给各节点。

        表是事实，运行时配置里那份是给节点看的副本 —— 每次改完分组整体重算重推，
        不做增量，省得两边慢慢对不上（one-api 的 abilities 就是这么长出脏数据的）。

        wire 形状是 ``{group_id: {engine: [model_id]}}``：绑定按引擎分，节点侧据此
        按会话引擎过滤。
        """
        groups = {
            str(group["id"]): dict(group.get("model_ids") or {})
            for group in self.store.list_model_groups()
        }
        patch: dict[str, Any] = {"model_groups": groups}
        # 默认分组被删掉时一起清空，否则运行时配置里会留一个指向不存在分组的 id。
        current_default = str(self.runtime_config()["settings"].get("default_model_group_id") or "")
        if current_default and current_default not in groups:
            patch["default_model_group_id"] = ""
        self.update_runtime_settings(patch)

    def _sync_model_overrides_to_nodes(self) -> dict[str, Any]:
        """把覆盖表算出来的 override 线格式推给节点。

        wire 形状是 ``{engine: {model_id: {...}}}``：两个引擎各一份，节点按会话引擎
        取自己那一份。表是事实，配置里那份是副本。
        """
        overrides = {
            engine: self.store.model_override_map(engine=engine) for engine in VALID_ENGINES
        }
        return self.update_runtime_settings({"model_overrides": overrides})

    # ---- platform settings ----------------------------------------------

    def control_settings(self) -> dict[str, int]:
        return {
            "control_session_ttl_sec": int(self.control_session_ttl_seconds),
            "node_access_token_ttl_sec": int(self.node_access_ttl_seconds),
            "node_admin_token_ttl_sec": int(self.node_admin_ttl_seconds),
        }

    def set_control_settings(self, params: dict[str, Any]) -> dict[str, int]:
        allowed = set(self.control_settings())
        unknown = set(params) - allowed
        if unknown:
            raise ControlPlaneError(
                "unsupported control settings: " + ", ".join(sorted(unknown))
            )
        next_values = self.control_settings()
        for key, value in params.items():
            parsed = int(value)
            if parsed <= 0:
                raise ControlPlaneError(f"{key} must be positive")
            next_values[key] = parsed
        self.control_session_ttl_seconds = next_values["control_session_ttl_sec"]
        self.node_access_ttl_seconds = next_values["node_access_token_ttl_sec"]
        self.node_admin_ttl_seconds = next_values["node_admin_token_ttl_sec"]
        self.store.set_platform_setting("control.settings", next_values, updated_by="admin")
        return next_values

    def platform_settings(self) -> dict[str, Any]:
        """管理端设置页的全部内容，模型目录快照除外（那份由 app 层的快照管理器补上）。"""
        from awb_common.admin.platform_settings import (
            TOKEN_QUOTA_MAX,
            WORKSPACE_QUOTA_BYTES_MAX,
            normalize_override_map,
        )

        runtime = self.runtime_settings()
        values = runtime["settings"]
        gateway_secret = self._secret_view(values.get("gateway_api_key"))
        gitlab_secret = self._secret_view(values.get("gitlab_token"))
        control = self.control_settings()
        return {
            "revision": runtime["revision"],
            "updated_at": runtime.get("updated_at"),
            "sync": runtime["sync"],
            "public_base_url": values.get("public_base_url"),
            "auth": {
                # 顶层保留 Claude 那份（既有调用方读它）；两个引擎的模式都在 engines 里。
                "mode": values.get("auth_mode") or "gateway",
                "modes": ["gateway", "claude_subscription"],
                "engines": {
                    engine: (values.get("auth_mode") if engine == DEFAULT_MODEL_ENGINE
                             else values.get("codex_auth_mode"))
                    or "gateway"
                    for engine in VALID_ENGINES
                },
            },
            "gateway": {
                "base_url": values.get("gateway_base_url"),
                "api_key_configured": gateway_secret["configured"],
                "api_key_fingerprint": gateway_secret["fingerprint"],
            },
            "session_policy": {
                "max_live": values.get("sessions_max_live"),
                "idle_ms": values.get("sessions_idle_ms"),
                "reap_interval_ms": values.get("sessions_reap_interval_ms"),
                "scope": "claude+codex",
            },
            "upload": {
                "max_bytes": values.get("upload_max_bytes"),
                "ssh_enabled": bool(values.get("upload_ssh_enabled")),
            },
            "workspace": {
                "quota_enabled": values.get("workspace_quota_enabled"),
                "quota_bytes": values.get("workspace_quota_bytes"),
                "quota_min_bytes": 0,
                "quota_max_bytes": WORKSPACE_QUOTA_BYTES_MAX,
            },
            "token_quota": {
                "quota_5h": values.get("token_quota_5h"),
                "quota_max": TOKEN_QUOTA_MAX,
            },
            "isolation": {"default_mode": "os_user_sandbox"},
            "gitlab": {
                "base_url": values.get("gitlab_base_url"),
                "project_path": values.get("gitlab_project_path"),
                "token_configured": gitlab_secret["configured"],
                "token_fingerprint": gitlab_secret["fingerprint"],
                "configured": bool(values.get("gitlab_base_url") and values.get("gitlab_project_path") and gitlab_secret["configured"]),
            },
            "model_overrides": {
                engine: normalize_override_map(self.store.model_override_map(engine=engine))
                for engine in VALID_ENGINES
            },
            # 档位探测结果（上游实测），管理端据此显示每模型真实支持的档位。
            "effort_probes": {
                engine: dict((values.get("effort_probes") or {}).get(engine) or {})
                for engine in VALID_ENGINES
            },
            # 辅助模型是挂在模型上的标记,每个引擎各一个,这里挑出来给管理端总览用。
            "oneshot": {
                engine: next(
                    (
                        mid
                        for mid, ov in self.store.model_override_map(engine=engine).items()
                        if ov.get("oneshot")
                    ),
                    None,
                )
                for engine in VALID_ENGINES
            },
            "control_session_ttl_sec": control["control_session_ttl_sec"],
            "node_access_token_ttl_sec": control["node_access_token_ttl_sec"],
            "node_admin_token_ttl_sec": control["node_admin_token_ttl_sec"],
        }

    def apply_platform_settings(self, params: dict[str, Any]) -> None:
        """把设置页一次提交拆成三摊：控制面 TTL、public_base_url、其余运行时配置。"""
        control_keys = set(self.control_settings())
        control_patch = {key: value for key, value in params.items() if key in control_keys}
        runtime_patch = {key: value for key, value in params.items() if key not in control_keys}
        public_base_url = runtime_patch.pop("public_base_url", None)
        if public_base_url is not None:
            normalized = str(public_base_url).strip().rstrip("/")
            if normalized and not normalized.startswith(("http://", "https://")):
                raise ControlPlaneError("public_base_url must use http or https")
            current = self.runtime_config()
            values = dict(current["settings"])
            values["public_base_url"] = normalized
            self.store.set_platform_setting(
                "runtime.config",
                {
                    "revision": int(current["revision"]),
                    "settings": values,
                    "updated_at": iso_utc(),
                },
                updated_by="admin",
            )
        if control_patch:
            self.set_control_settings(control_patch)
        if runtime_patch:
            self.update_runtime_settings(runtime_patch)

    # ---- cross-node rollups ---------------------------------------------

    def quota_overview(self, fetch_quota: Callable[[str], Any]) -> dict[str, Any]:
        """跨节点汇总每个账号的 5 小时 token 额度与本档用量。

        额度存在账号归属的那台执行节点上（CP 只存平台默认值），所以按节点扇出。
        逐台失败不影响其余：一台离线不该让整张额度表打不开。还没下发到节点的账号
        照样列出来，只是没有覆盖值也没有用量。
        """
        users = self.store.list_users()
        by_node: dict[str, dict[str, Any]] = {}
        errors: list[dict[str, str]] = []
        resets_at: int | None = None
        for node in self.list_nodes_with_user_counts():
            node_id = str(node.get("id") or "")
            if not node_id or node.get("status") == "disabled":
                continue
            try:
                result = fetch_quota(node_id) or {}
            except ControlPlaneError as error:
                errors.append(
                    {"node_id": node_id, "node_name": str(node.get("name") or node_id), "error": str(error)}
                )
                continue
            resets_at = resets_at or result.get("resets_at")
            for row in result.get("operators") or []:
                if isinstance(row, dict) and row.get("name"):
                    by_node.setdefault(node_id, {})[str(row["name"])] = row

        rows: list[dict[str, Any]] = []
        for user in users:
            node_id = str(user.get("home_node_id") or "")
            node_row = by_node.get(node_id, {}).get(str(user["id"]))
            rows.append(
                {
                    "user_id": user["id"],
                    "username": user.get("username") or user["id"],
                    "lifecycle": user.get("lifecycle") or "active",
                    "node_id": node_id,
                    "node_missing": node_row is None,
                    "token_quota_5h": (node_row or {}).get("token_quota_5h"),
                    "token_quota_limit": (node_row or {}).get("token_quota_limit"),
                    "token_quota_used": (node_row or {}).get("token_quota_used") or 0,
                    "token_quota_used_percent": (node_row or {}).get("token_quota_used_percent"),
                }
            )
        rows.sort(key=lambda r: (-(r["token_quota_used_percent"] or 0), -r["token_quota_used"], r["username"]))
        return {"operators": rows, "resets_at": resets_at, "errors": errors}

    def usage_overview(
        self, params: dict[str, Any], fetch_usage: Callable[[str, str, str], Any]
    ) -> dict[str, Any]:
        end = date.fromisoformat(str(params.get("end_date") or date.today().isoformat()))
        start = date.fromisoformat(
            str(
                params.get("start_date")
                or (end - timedelta(days=max(1, int(params.get("days") or 30)) - 1)).isoformat()
            )
        )
        if start > end:
            raise ControlPlaneError("start_date must not be after end_date")
        days = (end - start).days + 1
        users_by_id = {user["id"]: user["username"] for user in self.store.list_users()}
        daily_map: dict[str, dict[str, Any]] = {}
        model_map: dict[tuple[str, str], dict[str, Any]] = {}
        operator_map: dict[str, dict[str, Any]] = {}
        operator_nodes: dict[str, set[str]] = {}
        per_node: list[dict[str, Any]] = []
        total_fields = (
            "input_tokens",
            "output_tokens",
            "total_tokens",
            "cache_read_tokens",
            "cache_creation_tokens",
            "turns",
            "turns_with_usage",
            "sessions",
        )
        empty_totals: dict[str, Any] = {field: 0 for field in total_fields}
        empty_totals["total_cost_usd"] = 0.0
        empty_totals["operators"] = 0
        totals: dict[str, Any] = dict(empty_totals)
        failures: list[dict[str, str]] = []

        def _empty_totals() -> dict[str, Any]:
            return dict(empty_totals)

        def _remap_operators(rows: list[Any]) -> list[dict[str, Any]]:
            mapped: list[dict[str, Any]] = []
            for row in rows or []:
                if not isinstance(row, dict):
                    continue
                raw_name = str(row.get("operator") or "unknown")
                name = users_by_id.get(raw_name, raw_name)
                daily_rows = []
                for daily_row in row.get("daily") or []:
                    if not isinstance(daily_row, dict):
                        continue
                    bucket = str(daily_row.get("day") or "")
                    if not bucket:
                        continue
                    daily_rows.append(
                        {
                            "day": bucket,
                            "total_tokens": int(daily_row.get("total_tokens") or 0),
                            "total_cost_usd": float(daily_row.get("total_cost_usd") or 0),
                        }
                    )
                mapped.append(
                    {
                        "operator": name,
                        "operator_id": raw_name if raw_name in users_by_id else "",
                        "input_tokens": int(row.get("input_tokens") or 0),
                        "output_tokens": int(row.get("output_tokens") or 0),
                        "cache_read_tokens": int(row.get("cache_read_tokens") or 0),
                        "cache_creation_tokens": int(row.get("cache_creation_tokens") or 0),
                        "total_tokens": int(row.get("total_tokens") or 0),
                        "total_cost_usd": float(row.get("total_cost_usd") or 0),
                        "turns": int(row.get("turns") or 0),
                        "daily": sorted(daily_rows, key=lambda item: item["day"]),
                    }
                )
            mapped.sort(key=lambda item: item["total_tokens"], reverse=True)
            return mapped

        def _copy_daily(rows: list[Any]) -> list[dict[str, Any]]:
            copied: list[dict[str, Any]] = []
            for row in rows or []:
                if not isinstance(row, dict):
                    continue
                key = str(row.get("day") or "")
                day_key = key[:10]
                if not key or day_key < start.isoformat() or day_key > end.isoformat():
                    continue
                copied.append(
                    {
                        "day": key,
                        "input_tokens": int(row.get("input_tokens") or 0),
                        "output_tokens": int(row.get("output_tokens") or 0),
                        "cache_read_tokens": int(row.get("cache_read_tokens") or 0),
                        "cache_creation_tokens": int(row.get("cache_creation_tokens") or 0),
                        "total_tokens": int(row.get("total_tokens") or 0),
                        "total_cost_usd": float(row.get("total_cost_usd") or 0),
                        "turns": int(row.get("turns") or 0),
                        "sessions": int(row.get("sessions") or 0),
                    }
                )
            copied.sort(key=lambda item: item["day"])
            return copied

        def _copy_models(rows: list[Any]) -> list[dict[str, Any]]:
            copied: list[dict[str, Any]] = []
            for row in rows or []:
                if not isinstance(row, dict):
                    continue
                copied.append(
                    {
                        "engine": str(row.get("engine") or ""),
                        "model": str(row.get("model") or "unknown"),
                        "input_tokens": int(row.get("input_tokens") or 0),
                        "output_tokens": int(row.get("output_tokens") or 0),
                        "cache_read_tokens": int(row.get("cache_read_tokens") or 0),
                        "cache_creation_tokens": int(row.get("cache_creation_tokens") or 0),
                        "total_tokens": int(row.get("total_tokens") or 0),
                        "total_cost_usd": float(row.get("total_cost_usd") or 0),
                        "turns": int(row.get("turns") or 0),
                    }
                )
            copied.sort(key=lambda item: item["total_tokens"], reverse=True)
            return copied

        for node in self.list_nodes_with_user_counts():
            node_id = str(node.get("id") or "")
            node_name = str(node.get("name") or node_id)
            node_status = str(node.get("status") or "offline")
            try:
                usage = fetch_usage(node_id, start.isoformat(), end.isoformat())
            except ControlPlaneError as error:
                message = str(error)
                failures.append({"node_id": node_id, "name": node_name, "error": message})
                per_node.append(
                    {
                        "node_id": node_id,
                        "name": node_name,
                        "status": node_status,
                        "error": message,
                        "totals": _empty_totals(),
                        "daily": [],
                        "models": [],
                        "per_operator": [],
                    }
                )
                continue
            if not isinstance(usage, dict):
                usage = {}
            node_totals = _empty_totals()
            raw_totals = usage.get("totals") or {}
            if not isinstance(raw_totals, dict):
                raw_totals = {}
            for field in total_fields:
                node_totals[field] = int(raw_totals.get(field) or 0)
                totals[field] += node_totals[field]
            node_totals["total_cost_usd"] = float(raw_totals.get("total_cost_usd") or 0)
            totals["total_cost_usd"] += node_totals["total_cost_usd"]
            node_daily = _copy_daily(usage.get("daily") or [])
            node_models = _copy_models(usage.get("models") or [])
            node_operators = _remap_operators(usage.get("per_operator") or [])
            node_totals["operators"] = len(node_operators)
            per_node.append(
                {
                    "node_id": node_id,
                    "name": node_name,
                    "status": node_status,
                    "totals": node_totals,
                    "daily": node_daily,
                    "models": node_models,
                    "per_operator": node_operators,
                }
            )
            for row in node_daily:
                key = str(row["day"])
                target = daily_map.setdefault(
                    key,
                    {
                        "day": key,
                        "input_tokens": 0,
                        "output_tokens": 0,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                        "total_tokens": 0,
                        "total_cost_usd": 0.0,
                        "turns": 0,
                        "sessions": 0,
                    },
                )
                for field in (
                    "input_tokens",
                    "output_tokens",
                    "cache_read_tokens",
                    "cache_creation_tokens",
                    "total_tokens",
                    "turns",
                    "sessions",
                ):
                    target[field] += int(row.get(field) or 0)
                target["total_cost_usd"] += float(row.get("total_cost_usd") or 0)
            for row in node_models:
                # 跨节点合并的键带上引擎：同名模型不会跨引擎，但空模型名（codex
                # 协议不回模型）会，按 model 单键合并会把两个引擎的量堆成一条。
                key = (str(row["engine"]), str(row["model"]))
                target = model_map.setdefault(
                    key,
                    {
                        "engine": key[0],
                        "model": key[1],
                        "input_tokens": 0,
                        "output_tokens": 0,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                        "total_tokens": 0,
                        "total_cost_usd": 0.0,
                        "turns": 0,
                    },
                )
                for field in (
                    "input_tokens",
                    "output_tokens",
                    "cache_read_tokens",
                    "cache_creation_tokens",
                    "total_tokens",
                    "turns",
                ):
                    target[field] += int(row.get(field) or 0)
                target["total_cost_usd"] += float(row.get("total_cost_usd") or 0)
            for row in node_operators:
                name = str(row["operator"])
                target = operator_map.setdefault(
                    name,
                    {
                        "operator": name,
                        "operator_id": str(row.get("operator_id") or ""),
                        "input_tokens": 0,
                        "output_tokens": 0,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                        "total_tokens": 0,
                        "total_cost_usd": 0.0,
                        "turns": 0,
                        "daily": [],
                    },
                )
                if row.get("operator_id") and not target.get("operator_id"):
                    target["operator_id"] = str(row["operator_id"])
                operator_nodes.setdefault(name, set()).add(node_id)
                for field in (
                    "input_tokens",
                    "output_tokens",
                    "cache_read_tokens",
                    "cache_creation_tokens",
                    "total_tokens",
                    "turns",
                ):
                    target[field] += int(row.get(field) or 0)
                target["total_cost_usd"] += float(row.get("total_cost_usd") or 0)
                daily_values = target.setdefault("_daily", {})
                for daily_row in row.get("daily") or []:
                    bucket = str(daily_row.get("day") or "")
                    if not bucket:
                        continue
                    point = daily_values.setdefault(
                        bucket, {"day": bucket, "total_tokens": 0, "total_cost_usd": 0.0}
                    )
                    point["total_tokens"] += int(daily_row.get("total_tokens") or 0)
                    point["total_cost_usd"] += float(daily_row.get("total_cost_usd") or 0)
        totals["operators"] = len(operator_map)
        for target in operator_map.values():
            name = str(target["operator"])
            target["daily"] = sorted(target.pop("_daily", {}).values(), key=lambda row: row["day"])
            target["node_count"] = len(operator_nodes.get(name) or [])
        per_node.sort(key=lambda row: int((row.get("totals") or {}).get("total_tokens") or 0), reverse=True)
        return {
            "days": days,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "granularity": "hour" if days == 1 else "day",
            "totals": totals,
            "daily": sorted(daily_map.values(), key=lambda row: row["day"]),
            "models": sorted(model_map.values(), key=lambda row: row["total_tokens"], reverse=True),
            "per_operator": sorted(operator_map.values(), key=lambda row: row["total_tokens"], reverse=True),
            "per_node": per_node,
            "node_failures": failures,
            "complete": not failures,
        }

    def compliance_overview(
        self, params: dict[str, Any], fetch_compliance: Callable[[str, int, int], Any]
    ) -> dict[str, Any]:
        """把各节点的引擎侧拒答记录汇成一张按人聚合的表。

        明细带 ``engine``：两个引擎的 ``category`` 取值空间和模型字段口径都不同，
        不标引擎就读不懂那一行。
        """
        raw_days = params.get("days")
        # days=0 是「全部」，不能用 `or 7` 兜底——0 会被当成没传。
        days = max(0, int(7 if raw_days is None else raw_days))
        limit = max(1, min(int(params.get("limit") or 200), 1000))
        users_by_id = {user["id"]: user["username"] for user in self.store.list_users()}
        per_operator: dict[str, dict[str, Any]] = {}
        hits: list[dict[str, Any]] = []
        failures: list[dict[str, str]] = []

        for node in self.list_nodes_with_user_counts():
            node_id = str(node.get("id") or "")
            node_name = str(node.get("name") or node_id)
            try:
                data = fetch_compliance(node_id, days, limit)
            except ControlPlaneError as error:
                failures.append({"node_id": node_id, "name": node_name, "error": str(error)})
                continue
            if not isinstance(data, dict):
                continue
            for row in data.get("per_operator") or []:
                if not isinstance(row, dict):
                    continue
                raw = str(row.get("operator") or "unknown")
                name = users_by_id.get(raw, raw)
                agg = per_operator.setdefault(
                    name,
                    {
                        "operator": name,
                        "operator_id": raw if raw in users_by_id else "",
                        "total_hits": 0,
                        "recent_hits": 0,
                        "last_hit_at": "",
                    },
                )
                agg["total_hits"] += int(row.get("total_hits") or 0)
                agg["recent_hits"] += int(row.get("recent_hits") or 0)
                last = str(row.get("last_hit_at") or "")
                if last > agg["last_hit_at"]:
                    agg["last_hit_at"] = last
            for row in data.get("hits") or []:
                if not isinstance(row, dict):
                    continue
                raw = str(row.get("operator") or "unknown")
                hits.append(
                    {
                        "id": str(row.get("id") or ""),
                        "operator": users_by_id.get(raw, raw),
                        "node": node_name,
                        "session_id": str(row.get("session_id") or ""),
                        "engine": str(row.get("engine") or ""),
                        "category": str(row.get("category") or ""),
                        "explanation": str(row.get("explanation") or ""),
                        "model": str(row.get("model") or ""),
                        "created_at": str(row.get("created_at") or ""),
                    }
                )

        rows = sorted(
            per_operator.values(),
            key=lambda item: (item["recent_hits"], item["last_hit_at"]),
            reverse=True,
        )
        hits.sort(key=lambda item: item["created_at"], reverse=True)
        return {
            "days": days,
            "per_operator": rows,
            "hits": hits[:limit],
            "failures": failures,
        }

    @staticmethod
    def _secret_view(value: Any) -> dict[str, Any]:
        import hashlib

        secret = str(value or "")
        return {
            "configured": bool(secret),
            "fingerprint": hashlib.sha256(secret.encode("utf-8")).hexdigest()[:12] if secret else None,
        }

    def _new_control_session(self, user_id: str) -> tuple[str, str]:
        token = new_opaque_token("cps_")
        expires_at = self._future_iso(self.control_session_ttl_seconds)
        self.store.create_control_session(
            user_id=user_id, token_hash=hash_secret(token), expires_at=expires_at
        )
        return token, expires_at

    def _active_session(self, token_hash: str) -> dict[str, Any]:
        session = self.store.get_control_session(token_hash)
        if session is None or session["revoked_at"] is not None:
            raise AuthenticationError("control session is invalid")
        try:
            expires_at = datetime.fromisoformat(session["expires_at"])
        except (TypeError, ValueError) as exc:
            raise AuthenticationError("control session expiry is invalid") from exc
        if expires_at <= datetime.now(timezone.utc):
            raise AuthenticationError("control session has expired")
        return session

    def _require_node_credential(self, node_id: str, credential: str) -> None:
        if not self.store.authenticate_node_credential(node_id, credential):
            raise AuthenticationError("invalid node credential")

    @staticmethod
    def _node_warnings(node: dict[str, Any] | None) -> list[str]:
        if node is None:
            return ["assigned_node_missing"]
        warnings: list[str] = []
        if node["status"] != "online":
            warnings.append("node_offline")
        return warnings

    @staticmethod
    def _login_response(
        *,
        user: dict[str, Any],
        node: dict[str, Any],
        control_token: str,
        control_expires_at: str,
        node_token: str,
        node_expires_at: int,
        assignment_revision: int,
    ) -> dict[str, Any]:
        return {
            "control_token": control_token,
            "control_token_expires_at": control_expires_at,
            "node": {
                "id": node["id"],
                "url": node["public_url"],
                "status": node["status"],
                "assignment_revision": assignment_revision,
            },
            "node_token": node_token,
            "node_token_expires_at": ControlPlaneService._timestamp(node_expires_at),
            "user": user,
            "warnings": ControlPlaneService._node_warnings(node),
        }

    @staticmethod
    def _required(value: str, name: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValidationError(f"{name} is required")
        return cleaned

    @staticmethod
    def _password(value: str) -> str:
        if len(value) < 8:
            raise ValidationError("password must contain at least 8 characters")
        return value

    @staticmethod
    def _url(value: str) -> str:
        cleaned = value.strip().rstrip("/")
        parsed = urlparse(cleaned)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValidationError("public_url must be an absolute HTTP(S) URL")
        return cleaned

    @staticmethod
    def _future_iso(ttl_seconds: int) -> str:
        return iso_utc(datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds))

    @staticmethod
    def _timestamp(value: int) -> str:
        return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="seconds")
