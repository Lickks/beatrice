from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from awb_common.config import Settings
from awb_common.roles import (
    CONTROL_PLANE_ROLES,
    EXECUTION_NODE_ROLES,
    normalize_role,
    route_available,
)


class RpcBody(BaseModel):
    method: str
    params: dict[str, Any] | None = Field(default=None)


class LoginBody(BaseModel):
    username: str
    password: str


class NodeBody(BaseModel):
    node_id: str
    public_url: str | None = None
    management_url: str | None = None
    server_version: str | None = None
    metadata: dict[str, Any] | None = None
    resources: dict[str, Any] | None = None
    subscription: dict[str, Any] | None = None
    live_sessions: list[dict[str, Any]] | None = None
    config_revision: int | None = None
    config_sync_status: str | None = None
    config_sync_error: str | None = None
    usage: dict[str, Any] | None = None


def _bearer(authorization: str | None) -> str:
    if not authorization:
        return ""
    parts = authorization.split(None, 1)
    return parts[1].strip() if len(parts) == 2 and parts[0].lower() == "bearer" else ""


def _control_plane_readiness(
    store: Any, key_path: Path, public_key_path: Path | None
) -> tuple[bool, dict[str, bool]]:
    dependencies = {
        "database": False,
        "signing_private_key": key_path.is_file() and os.access(key_path, os.R_OK),
        "signing_public_key": public_key_path is None or public_key_path.is_file(),
    }
    try:
        dependencies["database"] = bool(store.ping())
    except Exception:
        pass
    return all(dependencies.values()), dependencies


def create_control_plane_app(settings: Settings) -> FastAPI:
    from awb_cp.service import ControlPlaneError, ControlPlaneService
    from awb_cp.control_store import (
        AuthenticationError,
        ConflictError,
        ControlStore,
        ControlStoreError,
        NotFoundError,
        iso_utc,
    )
    from awb_common.node_tokens import NodeTokenSigner, load_or_create_private_key
    from awb_common.engine import ENGINE_CODEX
    from awb_cp.model_catalog import ModelCatalogSnapshotManager
    from awb_cp.client_release import (
        ClientReleaseError,
        ClientReleaseService,
        content_type,
        file_etag,
        iter_file,
        json_etag,
        parse_single_range,
    )

    key_path = getattr(settings, "control_signing_key_path", None)
    if key_path is None:
        raise RuntimeError("control_signing_key_path is required")
    store = ControlStore(settings.control_mysql_config())
    signer = NodeTokenSigner(load_or_create_private_key(key_path))
    public_key_path = getattr(settings, "control_signing_public_key_path", None)
    if public_key_path is not None:
        public_key_path = Path(public_key_path)
        public_key_path.parent.mkdir(parents=True, exist_ok=True)
        public_key_path.write_text(signer.public_key_pem, encoding="utf-8")
        try:
            public_key_path.chmod(0o644)
        except OSError:
            pass
    service = ControlPlaneService(
        store,
        signer,
        control_session_ttl_seconds=settings.control_session_ttl_sec,
        node_access_ttl_seconds=settings.node_access_token_ttl_sec,
        node_admin_ttl_seconds=settings.node_admin_token_ttl_sec,
    )
    saved_control_settings = store.get_platform_setting("control.settings")
    if isinstance(saved_control_settings, dict):
        service.control_session_ttl_seconds = int(
            saved_control_settings.get("control_session_ttl_sec")
            or service.control_session_ttl_seconds
        )
        service.node_access_ttl_seconds = int(
            saved_control_settings.get("node_access_token_ttl_sec")
            or service.node_access_ttl_seconds
        )
        service.node_admin_ttl_seconds = int(
            saved_control_settings.get("node_admin_token_ttl_sec")
            or service.node_admin_ttl_seconds
        )

    def _runtime_config() -> dict[str, Any]:
        from awb_common.node_ops import NodeOperations

        saved = store.get_platform_setting("runtime.config")
        if isinstance(saved, dict) and isinstance(saved.get("settings"), dict):
            filtered = NodeOperations.filter_runtime_settings(dict(saved["settings"]))
            if filtered != saved["settings"]:
                saved = {**saved, "settings": filtered}
                store.set_platform_setting("runtime.config", saved, updated_by="sanitize")
            return saved
        settings_payload = {
            "public_base_url": str(settings.public_base_url or "").rstrip("/"),
            "auth_mode": os.environ.get("AWB_ENGINE_AUTH_MODE") or "gateway",
            "gateway_base_url": (os.environ.get("ANTHROPIC_BASE_URL") or "").rstrip("/") or None,
            "gateway_api_key": os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN") or None,
            "model_overrides": {},
            "model_groups": {},
            "default_model_group_id": "",
            "ccmgr_max_live_sessions": int(os.environ.get("AWB_CC_MGR_MAX_LIVE_SESSIONS") or 5),
            "ccmgr_session_idle_ms": int(os.environ.get("AWB_CC_MGR_SESSION_IDLE_MS") or 1_800_000),
            "ccmgr_idle_reap_interval_ms": int(os.environ.get("AWB_CC_MGR_IDLE_REAP_INTERVAL_MS") or 60_000),
            "upload_max_bytes": int(getattr(settings, "upload_max_bytes", 500 * 1024 * 1024)),
            "workspace_quota_enabled": bool(settings.workspace_quota_enabled),
            "workspace_quota_bytes": int(settings.workspace_quota_bytes or 0),
            "token_quota_5h": int(os.environ.get("AWB_TOKEN_QUOTA_5H") or 0),
            "gitlab_base_url": (os.environ.get("AWB_GITLAB_BASE_URL") or "").rstrip("/"),
            "gitlab_project_path": (os.environ.get("AWB_GITLAB_PROJECT_PATH") or "").strip("/"),
            "gitlab_token": os.environ.get("AWB_GITLAB_TOKEN") or None,
        }
        initial = {"revision": 1, "settings": settings_payload, "updated_at": None}
        store.set_platform_setting("runtime.config", initial, updated_by="bootstrap")
        return initial

    _runtime_config()
    bootstrap_raw = os.environ.get("AWB_BOOTSTRAP_NODES_JSON", "").strip()
    if bootstrap_raw:
        try:
            bootstrap_nodes = json.loads(bootstrap_raw)
            if not isinstance(bootstrap_nodes, list):
                raise ValueError("bootstrap nodes must be an array")
            for item in bootstrap_nodes:
                if not isinstance(item, dict):
                    raise ValueError("bootstrap node must be an object")
                service.bootstrap_node(
                    node_id=str(item.get("node_id") or ""),
                    name=str(item.get("name") or ""),
                    public_url=str(item.get("public_url") or ""),
                    credential=str(item.get("credential") or ""),
                )
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"invalid AWB_BOOTSTRAP_NODES_JSON: {exc}") from exc
    client_releases = ClientReleaseService(
        store,
        settings.data_dir,
        max_upload_bytes=500 * 1024 * 1024,
    )
    app = FastAPI(title="Beatrice Control Plane", version="0.1.0")
    app.state.role = "control-plane"
    app.state.settings = settings
    app.state.control_store = store
    app.state.control_plane = service
    app.state.client_releases = client_releases

    def _result(call: Any) -> Any:
        try:
            return {"result": call()}
        except AuthenticationError as e:
            return JSONResponse(status_code=401, content={"error": str(e), "code": "auth_invalid"})
        except NotFoundError as e:
            return JSONResponse(status_code=404, content={"error": str(e), "code": e.code})
        except ConflictError as e:
            return JSONResponse(status_code=409, content={"error": str(e), "code": e.code})
        except ClientReleaseError as e:
            return JSONResponse(status_code=e.status, content={"error": e.message, "code": e.code})
        except ControlStoreError as e:
            return JSONResponse(status_code=400, content={"error": str(e), "code": e.code})
        except ControlPlaneError as e:
            return JSONResponse(status_code=400, content={"error": str(e), "code": e.code})

    def _require_admin(authorization: str | None) -> None:
        from awb_common.auth import secrets_equal

        if not secrets_equal(_bearer(authorization), settings.admin_token):
            raise HTTPException(status_code=401, detail={"error": "admin token required", "code": "auth_admin_required"})

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "service": "awb-control-plane", "role": "control-plane"}

    @app.get("/ready")
    def ready() -> Response:
        ready_now, dependencies = _control_plane_readiness(
            store, Path(key_path), public_key_path
        )
        return JSONResponse(
            status_code=200 if ready_now else 503,
            content={
                "status": "ready" if ready_now else "not_ready",
                "service": "awb-control-plane",
                "role": "control-plane",
                "dependencies": dependencies,
            },
        )

    @app.post("/auth/login")
    def login(body: LoginBody) -> Any:
        return _result(lambda: service.password_login(username=body.username, password=body.password))

    @app.post("/auth/node-token")
    def refresh_node_token(authorization: str | None = Header(default=None)) -> Any:
        return _result(lambda: service.refresh_node_token(_bearer(authorization)))

    @app.post("/auth/logout")
    def logout(authorization: str | None = Header(default=None)) -> Any:
        return _result(lambda: service.logout(_bearer(authorization)))

    def _node_metadata(body: NodeBody) -> dict[str, Any] | None:
        metadata = dict(body.metadata or {})
        if body.management_url:
            metadata["management_url"] = body.management_url.rstrip("/")
        if body.resources is not None:
            metadata["resources"] = body.resources
        if body.subscription is not None:
            metadata["subscription"] = body.subscription
        if body.live_sessions is not None:
            metadata["live_sessions"] = body.live_sessions
        return metadata or None

    def _node_sync_payload(body: NodeBody, result: dict[str, Any]) -> dict[str, Any]:
        desired = _runtime_config()
        revision = int(desired["revision"])
        reported_revision = max(0, int(body.config_revision or 0))
        status = str(body.config_sync_status or ("applied" if reported_revision == revision else "pending"))
        if reported_revision == revision and status == "applied":
            service.store.update_node(
                body.node_id,
                desired_config_revision=revision,
                applied_config_revision=reported_revision,
                config_sync_status="applied",
                config_sync_error=None,
                config_applied_at=iso_utc(),
            )
        elif status == "failed":
            service.store.update_node(
                body.node_id,
                desired_config_revision=revision,
                applied_config_revision=reported_revision,
                config_sync_status="failed",
                config_sync_error=str(body.config_sync_error or "runtime config apply failed")[:2000],
            )
        else:
            service.store.update_node(
                body.node_id,
                desired_config_revision=revision,
                applied_config_revision=reported_revision,
                config_sync_status="pending",
                config_sync_error=None,
            )
        result["runtime_config"] = desired
        result["config_sync"] = {
            "desired_revision": revision,
            "applied_revision": reported_revision,
            "status": status,
            "error": body.config_sync_error,
        }
        return result

    @app.post("/node/register")
    def node_register(body: NodeBody, authorization: str | None = Header(default=None)) -> Any:
        def register() -> dict[str, Any]:
            result = service.register_node(
                node_id=body.node_id,
                credential=_bearer(authorization),
                public_url=body.public_url,
                server_version=body.server_version,
                metadata=_node_metadata(body),
            )
            result["control_signing_public_key"] = signer.public_key_pem
            result["user_projections"] = store.list_user_projections(body.node_id)
            return _node_sync_payload(body, result)

        return _result(register)

    @app.post("/node/heartbeat")
    def node_heartbeat(body: NodeBody, authorization: str | None = Header(default=None)) -> Any:
        def heartbeat() -> dict[str, Any]:
            result = service.heartbeat_node(
                node_id=body.node_id,
                credential=_bearer(authorization),
                server_version=body.server_version,
                metadata=_node_metadata(body),
            )
            result["user_projections"] = store.list_user_projections(body.node_id)
            return _node_sync_payload(body, result)

        return _result(heartbeat)

    def _user(identifier: str) -> dict[str, Any]:
        user = store.get_user(identifier) or store.get_user_by_username(identifier)
        if user is None:
            raise NotFoundError(f"user not found: {identifier}")
        assignment = store.get_user_assignment(user["id"])
        node = service.get_node(assignment["node_id"]) if assignment else None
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
            **store.user_session_summary(user["id"]),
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
                (store.get_model_group(str(user["model_group_id"])) or {}).get("name")
                if user.get("model_group_id")
                else None
            ),
        }

    def _nodes() -> list[dict[str, Any]]:
        from datetime import datetime, timezone

        users = store.list_users()
        counts: dict[str, int] = {}
        for user in users:
            node_id = user.get("home_node_id")
            if node_id:
                counts[node_id] = counts.get(node_id, 0) + 1
        result: list[dict[str, Any]] = []
        for node in service.list_nodes():
            status = node.get("status") or "offline"
            heartbeat = node.get("last_heartbeat_at")
            if heartbeat and status == "online":
                try:
                    age = (datetime.now(timezone.utc) - datetime.fromisoformat(str(heartbeat))).total_seconds()
                    if age > settings.node_offline_after_sec:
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

    def _identifier(params: dict[str, Any]) -> str:
        return str(params.get("user_id") or params.get("id") or params.get("name") or "")

    def _projection_payload(user: dict[str, Any]) -> dict[str, Any]:
        assignment = store.get_user_assignment(user["id"])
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

    def _push_user_projection(node_id: str, user: dict[str, Any]) -> dict[str, Any] | None:
        try:
            return _node_admin_call(
                node_id,
                "user_projection_upsert",
                _projection_payload(user),
                timeout=45,
            )
        except ControlPlaneError as error:
            return {"ok": False, "error": str(error), "code": "projection_push_failed"}

    def _create_operator(params: dict[str, Any]) -> dict[str, Any]:
        node_id = str(params.get("home_node_id") or params.get("node_id") or "")
        if not node_id:
            raise ControlPlaneError("home_node_id is required")
        result = service.create_user(
            username=str(params.get("username") or params.get("name") or ""),
            display_name=params.get("display_name"),
            node_id=node_id,
            active=bool(params.get("active", True)),
        )
        projection = _push_user_projection(node_id, result["user"])
        warnings = list(result.get("warnings") or [])
        if isinstance(projection, dict) and projection.get("ok") is False:
            warnings.append("node_projection_pending")
        return {
            "operator": _user(result["user"]["id"]),
            "initial_password": result["initial_password"],
            "warnings": warnings,
            "projection": projection,
        }

    def _update_operator(params: dict[str, Any]) -> dict[str, Any]:
        current = _user(_identifier(params))
        requested_username = params.get("username")
        if requested_username is not None and str(requested_username).strip() != current["username"]:
            raise ControlPlaneError("username cannot be changed")
        result = service.update_user(
            current["id"],
            username=params.get("username"),
            display_name=params.get("display_name"),
            password=params.get("password"),
            active=params.get("active"),
            node_id=params.get("home_node_id") or params.get("node_id"),
        )
        return {"operator": _user(result["user"]["id"]), "warnings": result.get("warnings", [])}

    def _assign_operator(params: dict[str, Any]) -> dict[str, Any]:
        current = _user(_identifier(params))
        previous_node_id = str(current.get("home_node_id") or "")
        target_node_id = str(params.get("home_node_id") or params.get("node_id") or "")
        result = service.assign_user(current["id"], target_node_id)
        if previous_node_id and previous_node_id != target_node_id:
            try:
                _node_admin_call(
                    previous_node_id,
                    "user_runtime_stop",
                    {"user_id": current["id"]},
                )
            except ControlPlaneError:
                pass
        user = store.get_user(current["id"]) or current
        projection = _push_user_projection(target_node_id, user)
        warnings = list(result.get("warnings") or [])
        if isinstance(projection, dict) and projection.get("ok") is False:
            warnings.append("node_projection_pending")
        return {
            "operator": _user(current["id"]),
            "warnings": warnings,
            "projection": projection,
        }

    def _reset_password(params: dict[str, Any]) -> dict[str, Any]:
        import secrets

        current = _user(_identifier(params))
        password = secrets.token_urlsafe(12)
        service.update_user(current["id"], password=password)
        return {"operator": current["username"], "password": password, "initial_password": password}

    def _set_active(params: dict[str, Any]) -> dict[str, Any]:
        current = _user(_identifier(params))
        result = service.update_user(current["id"], active=bool(params.get("active")))
        return {"operator": _user(result["user"]["id"]), "warnings": result.get("warnings", [])}

    def _set_lifecycle(params: dict[str, Any], lifecycle: str) -> dict[str, Any]:
        current = _user(_identifier(params))
        node_result = _operator_node_call(
            {"id": current["id"], "lifecycle": lifecycle, "reason": params.get("reason")},
            "user_lifecycle_set",
        )
        user = store.update_user(current["id"], lifecycle=lifecycle)
        if lifecycle != "active":
            store.revoke_user_control_sessions(current["id"])
        return {"operator": _user(user["id"]), "node": node_result}

    def _delete_operator(params: dict[str, Any]) -> dict[str, Any]:
        current = _user(_identifier(params))
        return {"deleted": store.delete_user(current["id"]), "name": current["username"]}

    def _node_admin_call(
        node_id: str,
        method: str,
        params: dict[str, Any],
        *,
        timeout: float = 10,
    ) -> Any:
        node_id = str(node_id or "").strip()
        if not node_id:
            raise ControlPlaneError("node_id is required")
        node = service.get_node(node_id)
        token, _ = signer.issue_admin_token(
            node_id=node_id,
            ttl_seconds=int(service.node_admin_ttl_seconds),
        )
        metadata = node.get("metadata") or {}
        management_url = str(metadata.get("management_url") or node["public_url"]).rstrip("/")
        request = urllib.request.Request(
            f"{management_url}/internal/admin",
            data=json.dumps({"method": method, "params": params}, separators=(",", ":")).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                payload = json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as exc:
            raise ControlPlaneError(f"execution node returned HTTP {exc.code}") from exc
        except urllib.error.URLError as exc:
            raise ControlPlaneError(f"execution node unavailable: {exc.reason}") from exc
        if not isinstance(payload, dict):
            raise ControlPlaneError("execution node returned invalid JSON")
        if payload.get("error"):
            raise ControlPlaneError(str(payload["error"]))
        return payload.get("result", payload)

    def _runtime_applied_model_nodes() -> list[dict[str, Any]]:
        desired = int(_runtime_config()["revision"])
        eligible = []
        for node in _nodes():
            if node.get("status") == "disabled":
                continue
            if str(node.get("config_sync_status") or "") != "applied":
                continue
            if int(node.get("applied_config_revision") or 0) != desired:
                continue
            eligible.append(node)
        return sorted(
            eligible,
            key=lambda node: (node.get("status") != "online", str(node.get("id") or "")),
        )

    def _register_probed_models(catalog: Any) -> None:
        """把一次探测到的模型并进 models 登记表。

        登记表只增不删：分组绑定挂在它上面，网关探不到时删行会把管理员配好的分组
        一起清掉。探不到的行留着，last_seen_at 表达「最近没见到」。
        """
        if not isinstance(catalog, dict):
            return
        entries = catalog.get("models")
        if not isinstance(entries, list):
            return
        mode = str(catalog.get("auth_mode") or "gateway")
        origin = "subscription" if mode == "claude_subscription" else "gateway"
        try:
            store.sync_models([m for m in entries if isinstance(m, dict)], origin=origin)
        except Exception as error:  # noqa: BLE001 — 登记失败不该让目录刷新整个失败
            import logging

            logging.getLogger("awb.control").warning("model registry sync failed: %s", error)

    def _fetch_model_catalog_snapshot() -> tuple[Any, str]:
        failures: list[str] = []
        nodes = _runtime_applied_model_nodes()
        if not nodes:
            raise ControlPlaneError(
                "no execution node has applied the current runtime config for model catalog refresh"
            )
        for node in nodes:
            node_id = str(node.get("id") or "")
            try:
                result = _node_admin_call(node_id, "model_catalog_refresh", {})
                catalog = result.get("catalog", result) if isinstance(result, dict) else result
                _register_probed_models(catalog)
                return catalog, node_id
            except ControlPlaneError as error:
                failures.append(f"{node_id}: {error}")
        raise ControlPlaneError(
            "no execution node accepted model catalog refresh"
            + (": " + "; ".join(failures) if failures else "")
        )

    def _fetch_codex_model_catalog_snapshot() -> tuple[Any, str]:
        # 与 _fetch_model_catalog_snapshot 平行——唯一区别是 model_catalog_refresh
        # 这条节点 RPC 多传一个 engine=codex(node_ops.py 已按这个键转发给
        # AdminService.model_catalog_refresh),节点侧返回的目录本身已经带
        # engine="codex" 标注(_list_codex_models),ModelCatalogSnapshotManager
        # 靠这个标注分桶,不需要在这里另做区分。
        failures: list[str] = []
        nodes = _runtime_applied_model_nodes()
        if not nodes:
            raise ControlPlaneError(
                "no execution node has applied the current runtime config for model catalog refresh"
            )
        for node in nodes:
            node_id = str(node.get("id") or "")
            try:
                result = _node_admin_call(node_id, "model_catalog_refresh", {"engine": ENGINE_CODEX})
                catalog = result.get("catalog", result) if isinstance(result, dict) else result
                _register_probed_models(catalog)
                return catalog, node_id
            except ControlPlaneError as error:
                failures.append(f"{node_id}: {error}")
        raise ControlPlaneError(
            "no execution node accepted codex model catalog refresh"
            + (": " + "; ".join(failures) if failures else "")
        )

    model_catalog_snapshots = ModelCatalogSnapshotManager(
        store,
        _fetch_model_catalog_snapshot,
        current_mode=lambda: str((_runtime_config()["settings"] or {}).get("auth_mode") or "gateway"),
    )
    # 独立实例、独立桶(见 model_catalog.py 顶部 ENGINE_* 注释)——两个引擎同时跑,
    # 一份 codex 目录刷新绝不能覆盖 Claude 那份,反之亦然。
    codex_model_catalog_snapshots = ModelCatalogSnapshotManager(
        store,
        _fetch_codex_model_catalog_snapshot,
        current_mode=lambda: str((_runtime_config()["settings"] or {}).get("auth_mode") or "gateway"),
        engine=ENGINE_CODEX,
    )
    app.state.model_catalog_snapshots = model_catalog_snapshots
    app.state.codex_model_catalog_snapshots = codex_model_catalog_snapshots

    def _node_proxy(method: str):
        return lambda params: _node_admin_call(
            str(params.get("node_id") or ""),
            method,
            {key: value for key, value in params.items() if key != "node_id"},
        )

    def _node_no_params_proxy(method: str):
        def call(params: dict[str, Any]) -> Any:
            extra = set(params) - {"node_id"}
            if extra:
                raise ControlPlaneError(f"{method} accepts only node_id")
            return _node_admin_call(str(params.get("node_id") or ""), method, {})
        return call

    def _operator_node_call(params: dict[str, Any], method: str) -> Any:
        current = _user(_identifier(params))
        node_id = str(current.get("home_node_id") or "")
        if not node_id:
            raise ControlPlaneError("user has no assigned execution node")
        identifier_key = next(
            (key for key in ("user_id", "id", "name") if params.get(key)),
            None,
        )
        node_params = {
            key: value
            for key, value in params.items()
            if key not in {"node_id", "home_node_id", "username", "operator", identifier_key}
        }
        node_params["user_id"] = current["id"]
        return _node_admin_call(node_id, method, node_params)

    def _client_log_list(params: dict[str, Any]) -> dict[str, Any]:
        """跨节点汇总客户端日志上报。

        上报落在**收到它的那个节点**上（桌面端连哪台就传哪台），管理员手里只有用户口述的
        编号，不可能先知道是哪台。所以这里对所有节点扇出，逐台失败不影响其余（一台离线不该
        让整页打不开——排障日志恰恰常在出事的那台上）。
        """
        limit = max(1, min(int(params.get("limit") or 200), 500))
        rows: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        for node in _nodes():
            node_id = str(node.get("id") or "")
            if not node_id or node.get("status") == "disabled":
                continue
            try:
                result = _node_admin_call(
                    node_id,
                    "client_log_list",
                    {
                        "limit": limit,
                        "operator": params.get("operator"),
                        "code": params.get("code"),
                    },
                )
            except ControlPlaneError as error:
                errors.append({"node_id": node_id, "error": str(error)})
                continue
            for row in (result or {}).get("uploads", []) or []:
                rows.append({**row, "node_id": node_id, "node_name": node.get("name") or node_id})
        rows.sort(key=lambda r: int(r.get("receivedAt") or 0), reverse=True)
        return {"uploads": rows[:limit], "errors": errors}

    def _token_quota_list(params: dict[str, Any]) -> dict[str, Any]:
        """跨节点汇总每个账号的 5 小时 token 额度与本档用量。

        额度存在账号归属的那台执行节点上（CP 只存平台默认值），所以按节点扇出。
        逐台失败不影响其余：一台离线不该让整张额度表打不开。还没下发到节点的账号
        照样列出来，只是没有覆盖值也没有用量。
        """
        users = store.list_users()
        by_node: dict[str, dict[str, Any]] = {}
        errors: list[dict[str, str]] = []
        resets_at: int | None = None
        for node in _nodes():
            node_id = str(node.get("id") or "")
            if not node_id or node.get("status") == "disabled":
                continue
            try:
                result = _node_admin_call(node_id, "user_quota_list", {}) or {}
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

    def _client_log_read(params: dict[str, Any]) -> Any:
        return _node_admin_call(
            str(params.get("node_id") or ""),
            "client_log_read",
            {
                "day": str(params.get("day") or ""),
                "code": str(params.get("code") or params.get("uploadCode") or ""),
            },
        )

    def _usage_overview(params: dict[str, Any]) -> dict[str, Any]:
        from datetime import date, timedelta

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
        users_by_id = {user["id"]: user["username"] for user in store.list_users()}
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

        for node in _nodes():
            node_id = str(node.get("id") or "")
            node_name = str(node.get("name") or node_id)
            node_status = str(node.get("status") or "offline")
            try:
                usage = _node_admin_call(
                    node_id,
                    "usage_overview",
                    {"start_date": start.isoformat(), "end_date": end.isoformat()},
                )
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
                    }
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

    def _runtime_settings_get() -> dict[str, Any]:
        desired = _runtime_config()
        nodes = [
            {
                "node_id": node["id"],
                "desired_revision": int(node.get("desired_config_revision") or desired["revision"]),
                "applied_revision": int(node.get("applied_config_revision") or 0),
                "status": node.get("config_sync_status") or "pending",
                "error": node.get("config_sync_error"),
                "applied_at": node.get("config_applied_at"),
            }
            for node in service.list_nodes()
        ]
        return {**desired, "sync": {"nodes": nodes, "all_applied": bool(nodes) and all(row["status"] == "applied" and row["applied_revision"] == desired["revision"] for row in nodes)}}

    def _secret_view(value: Any) -> dict[str, Any]:
        secret = str(value or "")
        return {
            "configured": bool(secret),
            "fingerprint": hashlib.sha256(secret.encode("utf-8")).hexdigest()[:12] if secret else None,
        }

    def _platform_settings_get() -> dict[str, Any]:
        from awb_common.admin.platform_settings import (
            TOKEN_QUOTA_MAX,
            WORKSPACE_QUOTA_BYTES_MAX,
            normalize_override_map,
        )

        runtime = _runtime_settings_get()
        values = runtime["settings"]
        gateway_secret = _secret_view(values.get("gateway_api_key"))
        gitlab_secret = _secret_view(values.get("gitlab_token"))
        control = _control_settings()
        overrides = normalize_override_map(store.model_override_map())
        result = {
            "revision": runtime["revision"],
            "updated_at": runtime.get("updated_at"),
            "sync": runtime["sync"],
            "public_base_url": values.get("public_base_url"),
            "auth": {
                "mode": values.get("auth_mode") or "gateway",
                "modes": ["gateway", "claude_subscription"],
            },
            "gateway": {
                "base_url": values.get("gateway_base_url"),
                "api_key_configured": gateway_secret["configured"],
                "api_key_fingerprint": gateway_secret["fingerprint"],
            },
            "ccmgr": {
                "max_live_sessions": values.get("ccmgr_max_live_sessions"),
                "session_idle_ms": values.get("ccmgr_session_idle_ms"),
                "idle_reap_interval_ms": values.get("ccmgr_idle_reap_interval_ms"),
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
            "model_overrides": overrides,
            # 辅助模型是挂在模型上的标记,这里顺手挑出来给管理端总览用。
            "oneshot": {
                "model": next((mid for mid, ov in overrides.items() if ov.get("oneshot")), None)
            },
            "control_session_ttl_sec": control["control_session_ttl_sec"],
            "node_access_token_ttl_sec": control["node_access_token_ttl_sec"],
            "node_admin_token_ttl_sec": control["node_admin_token_ttl_sec"],
        }
        result.update(model_catalog_snapshots.get())
        codex_snapshot = codex_model_catalog_snapshots.get()
        result["codex_catalog"] = codex_snapshot["catalog"]
        result["codex_catalog_meta"] = codex_snapshot["catalog_meta"]
        return result

    def _platform_settings_set(params: dict[str, Any]) -> dict[str, Any]:
        control_keys = set(_control_settings())
        control_patch = {key: value for key, value in params.items() if key in control_keys}
        runtime_patch = {key: value for key, value in params.items() if key not in control_keys}
        public_base_url = runtime_patch.pop("public_base_url", None)
        if public_base_url is not None:
            normalized = str(public_base_url).strip().rstrip("/")
            if normalized and not normalized.startswith(("http://", "https://")):
                raise ControlPlaneError("public_base_url must use http or https")
            current = _runtime_config()
            values = dict(current["settings"])
            values["public_base_url"] = normalized
            desired = {
                "revision": int(current["revision"]),
                "settings": values,
                "updated_at": iso_utc(),
            }
            store.set_platform_setting("runtime.config", desired, updated_by="admin")
        if control_patch:
            _set_control_settings(control_patch)
        if runtime_patch:
            _runtime_settings_set(runtime_patch)
        if set(params) & {
            "auth_mode", "gateway_base_url", "gateway_api_key", "clear_gateway_api_key",
            "model_overrides",
        }:
            # 网关地址/key 变了,两个引擎共用同一个 lab 网关探测结果,codex 的
            # 缓存目录同样失效——只标 Claude 那份会让管理端 codex 目录继续显示
            # 换 key 之前探到的旧数据。
            model_catalog_snapshots.mark_stale()
            codex_model_catalog_snapshots.mark_stale()
        return _platform_settings_get()

    def _global_model_call(method: str, params: dict[str, Any]) -> Any:
        failures: list[str] = []
        nodes = _runtime_applied_model_nodes()
        if not nodes:
            raise ControlPlaneError(
                "no execution node has applied the current runtime config for model operation"
            )
        for node in nodes:
            try:
                return _node_admin_call(node["id"], method, params)
            except ControlPlaneError as error:
                failures.append(f"{node['id']}: {error}")
        raise ControlPlaneError("no execution node accepted model operation: " + "; ".join(failures))

    def _global_model_catalog_refresh(params: dict[str, Any]) -> dict[str, Any]:
        refreshed = model_catalog_snapshots.refresh()
        return {**_platform_settings_get(), **refreshed}

    def _global_codex_model_catalog_refresh(params: dict[str, Any]) -> dict[str, Any]:
        refreshed = codex_model_catalog_snapshots.refresh()
        out = _platform_settings_get()
        out["codex_catalog"] = refreshed["catalog"]
        out["codex_catalog_meta"] = refreshed["catalog_meta"]
        return out

    def _runtime_settings_set(params: dict[str, Any]) -> dict[str, Any]:
        params = {key: value for key, value in params.items() if key != "node_id"}
        from awb_common.node_ops import NodeOperations
        from awb_common.admin.platform_settings import (
            EFFORT_LEVEL_IDS, MODEL_CONTEXT_MAX, MODEL_CONTEXT_MIN,
            TOKEN_QUOTA_MAX,
            UPLOAD_MAX_BYTES_MAX, UPLOAD_MAX_BYTES_MIN, WORKSPACE_QUOTA_BYTES_MAX,
            normalize_context_window,
        )

        allowed = NodeOperations.SETTINGS_PATCH_KEYS - {"clear_gateway_api_key", "clear_gitlab_token"}
        unknown = set(params) - allowed - {"clear_gateway_api_key", "clear_gitlab_token"}
        if unknown:
            raise ControlPlaneError("unsupported runtime settings: " + ", ".join(sorted(unknown)))
        current = _runtime_config()
        values = dict(current["settings"])
        values.update({key: value for key, value in params.items() if key in allowed})
        if params.get("clear_gateway_api_key"):
            values["gateway_api_key"] = None
        if params.get("clear_gitlab_token"):
            values["gitlab_token"] = None
        for key, low, high in (
            ("ccmgr_max_live_sessions", 1, 100),
            ("ccmgr_session_idle_ms", 10_000, 86_400_000),
            ("ccmgr_idle_reap_interval_ms", 1_000, 3_600_000),
            ("upload_max_bytes", UPLOAD_MAX_BYTES_MIN, UPLOAD_MAX_BYTES_MAX),
            ("workspace_quota_bytes", 0, WORKSPACE_QUOTA_BYTES_MAX),
            ("token_quota_5h", 0, TOKEN_QUOTA_MAX),
        ):
            # 老部署的 runtime.config 里没有后加的键，缺就按 0 处理（token 额度 0 = 不限）。
            number = int(values.get(key) or 0)
            if number < low or number > high:
                raise ControlPlaneError(f"{key} must be {low}-{high}")
            values[key] = number
        # model_overrides 一律从 models 表重算，忽略调用方传进来的值：表是事实，
        # 配置里那份只是推给节点的副本，留第二个写入口就会两边慢慢对不上。
        overrides = store.model_override_map()
        for model_id, override in overrides.items():
            context = override.get("context_window")
            if context is not None:
                context = int(context)
                if not MODEL_CONTEXT_MIN <= context <= MODEL_CONTEXT_MAX:
                    raise ControlPlaneError(f"model override {model_id} context_window is invalid")
                override["context_window"] = normalize_context_window(str(model_id), context)
            efforts = override.get("efforts")
            if efforts is not None and any(item not in EFFORT_LEVEL_IDS for item in efforts):
                raise ControlPlaneError(f"model override {model_id} efforts are invalid")
            default_effort = override.get("default_effort")
            if default_effort is not None and default_effort not in (efforts or EFFORT_LEVEL_IDS):
                raise ControlPlaneError(f"model override {model_id} default_effort is invalid")
        values["model_overrides"] = overrides
        groups = values.get("model_groups") or {}
        if not isinstance(groups, dict):
            raise ControlPlaneError("model_groups must be an object")
        for group_id, model_ids in groups.items():
            if not isinstance(model_ids, list) or any(not isinstance(m, str) for m in model_ids):
                raise ControlPlaneError(f"model group {group_id} must map to a list of model ids")
        values["model_groups"] = groups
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
        store.set_platform_setting("runtime.config", desired, updated_by="admin")
        for node in service.list_nodes():
            store.update_node(
                node["id"], desired_config_revision=desired["revision"],
                config_sync_status="pending", config_sync_error=None,
            )
        if "model_overrides" in params:
            model_catalog_snapshots.mark_stale()
        return _runtime_settings_get()

    def _sync_model_groups_to_nodes() -> None:
        """把分组表的当前样子推给各节点。

        表是事实，运行时配置里那份是给节点看的副本 —— 每次改完分组整体重算重推，
        不做增量，省得两边慢慢对不上（one-api 的 abilities 就是这么长出脏数据的）。
        """
        groups = {
            str(group["id"]): list(group.get("model_ids") or [])
            for group in store.list_model_groups()
        }
        patch: dict[str, Any] = {"model_groups": groups}
        # 默认分组被删掉时一起清空，否则运行时配置里会留一个指向不存在分组的 id。
        current_default = str(_runtime_config()["settings"].get("default_model_group_id") or "")
        if current_default and current_default not in groups:
            patch["default_model_group_id"] = ""
        _runtime_settings_set(patch)

    def _model_group_list(params: dict[str, Any]) -> dict[str, Any]:
        del params
        return {
            "groups": store.list_model_groups(),
            "models": store.list_model_registry(),
            "default_group_id": str(
                _runtime_config()["settings"].get("default_model_group_id") or ""
            ),
        }

    def _model_group_set_default(params: dict[str, Any]) -> dict[str, Any]:
        raw = params.get("group_id") if "group_id" in params else params.get("default_group_id")
        group_id = str(raw).strip() if raw else ""
        if group_id and store.get_model_group(group_id) is None:
            raise ControlPlaneError(f"model group not found: {group_id}")
        _sync_model_groups_to_nodes()
        _runtime_settings_set({"default_model_group_id": group_id})
        return _model_group_list({})

    def _model_group_create(params: dict[str, Any]) -> dict[str, Any]:
        name = str(params.get("name") or "").strip()
        if not name:
            raise ControlPlaneError("name is required")
        if len(name) > 128:
            raise ControlPlaneError("name too long")
        description = params.get("description")
        group = store.create_model_group(
            name=name, description=str(description).strip()[:512] if description else None
        )
        if params.get("model_ids") is not None:
            group = store.set_model_group_models(group["id"], list(params["model_ids"] or []))
        _sync_model_groups_to_nodes()
        return {"group": group, **_model_group_list({})}

    def _model_group_update(params: dict[str, Any]) -> dict[str, Any]:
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
        group = store.update_model_group(group_id, **changes)
        if params.get("model_ids") is not None:
            group = store.set_model_group_models(group_id, list(params["model_ids"] or []))
        _sync_model_groups_to_nodes()
        return {"group": group, **_model_group_list({})}

    def _model_group_delete(params: dict[str, Any]) -> dict[str, Any]:
        group_id = str(params.get("group_id") or params.get("id") or "").strip()
        if not group_id:
            raise ControlPlaneError("group_id is required")
        removed = store.delete_model_group(group_id)
        if removed:
            # 组没了，挂在它上面的用户落回「不挂组 = 全放行」，projection 要跟着推。
            for user in store.list_users():
                if user.get("home_node_id"):
                    _push_user_projection(str(user["home_node_id"]), user)
            _sync_model_groups_to_nodes()
        return {"deleted": removed, **_model_group_list({})}

    def _operator_set_model_group(params: dict[str, Any]) -> dict[str, Any]:
        user_id = _identifier(params)
        if not user_id:
            raise ControlPlaneError("user_id is required")
        raw = params.get("group_id") if "group_id" in params else params.get("model_group_id")
        group_id = str(raw).strip() if raw else None
        user = store.set_user_model_group(user_id, group_id)
        assignment = store.get_user_assignment(user_id)
        warnings: list[str] = []
        if assignment:
            pushed = _push_user_projection(str(assignment["node_id"]), user)
            if isinstance(pushed, dict) and pushed.get("ok") is False:
                warnings.append("node_projection_pending")
        return {"user": _user(user_id), "warnings": warnings}

    def _sync_model_overrides_to_nodes() -> dict[str, Any]:
        """把模型表算出来的 override 线格式推给节点。表是事实，配置里那份是副本。"""
        return _runtime_settings_set({"model_overrides": store.model_override_map()})

    #: 管理端字段名 → models 表列名。表里显示名分两列：探测上报的和管理员覆盖的。
    _MODEL_FIELD_COLUMNS = {
        "display_name": "display_name_override",
        "context_window": "context_window",
        "efforts": "efforts",
        "default_effort": "default_effort",
        "oneshot": "is_oneshot",
    }

    def _runtime_model_override_set(params: dict[str, Any]) -> dict[str, Any]:
        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ControlPlaneError("model_id is required")
        present = [key for key in _MODEL_FIELD_COLUMNS if key in params]
        if not present:
            raise ControlPlaneError("model override fields are required")
        # 只写传进来的字段：标辅助模型这种单字段调用不该顺手清掉显示名和窗口覆盖。
        # 显式传 null 仍然是「清掉这一项」；辅助模型的互斥由 store 保证。
        fields = {_MODEL_FIELD_COLUMNS[key]: params[key] for key in present}
        if fields.get("is_oneshot") is None and "oneshot" in params:
            fields["is_oneshot"] = False
        store.set_model_attributes(model_id, **fields)
        return _sync_model_overrides_to_nodes()

    def _runtime_model_override_delete(params: dict[str, Any]) -> dict[str, Any]:
        model_id = str(params.get("model_id") or params.get("id") or "").strip()
        if not model_id:
            raise ControlPlaneError("model_id is required")
        store.clear_model_attributes(model_id)
        return _sync_model_overrides_to_nodes()

    def _control_settings() -> dict[str, int]:
        return {
            "control_session_ttl_sec": int(service.control_session_ttl_seconds),
            "node_access_token_ttl_sec": int(service.node_access_ttl_seconds),
            "node_admin_token_ttl_sec": int(service.node_admin_ttl_seconds),
        }

    def _set_control_settings(params: dict[str, Any]) -> dict[str, int]:
        allowed = set(_control_settings())
        unknown = set(params) - allowed
        if unknown:
            raise ControlPlaneError(
                "unsupported control settings: " + ", ".join(sorted(unknown))
            )
        next_values = _control_settings()
        for key, value in params.items():
            parsed = int(value)
            if parsed <= 0:
                raise ControlPlaneError(f"{key} must be positive")
            next_values[key] = parsed
        service.control_session_ttl_seconds = next_values["control_session_ttl_sec"]
        service.node_access_ttl_seconds = next_values["node_access_token_ttl_sec"]
        service.node_admin_ttl_seconds = next_values["node_admin_token_ttl_sec"]
        store.set_platform_setting("control.settings", next_values, updated_by="admin")
        return next_values

    def _compliance_overview(params: dict[str, Any]) -> dict[str, Any]:
        """把各节点的引擎侧拒答记录汇成一张按人聚合的表。

        明细带 ``engine``：两个引擎的 ``category`` 取值空间和模型字段口径都不同，
        不标引擎就读不懂那一行。
        """
        raw_days = params.get("days")
        # days=0 是「全部」，不能用 `or 7` 兜底——0 会被当成没传。
        days = max(0, int(7 if raw_days is None else raw_days))
        limit = max(1, min(int(params.get("limit") or 200), 1000))
        users_by_id = {user["id"]: user["username"] for user in store.list_users()}
        per_operator: dict[str, dict[str, Any]] = {}
        hits: list[dict[str, Any]] = []
        failures: list[dict[str, str]] = []

        for node in _nodes():
            node_id = str(node.get("id") or "")
            node_name = str(node.get("name") or node_id)
            try:
                data = _node_admin_call(
                    node_id, "compliance_overview", {"days": days, "limit": limit}
                )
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

    control_methods = {
        "whoami": lambda p: {"kind": "admin", "role": "admin"},
        "admin_node_list": lambda p: {"nodes": _nodes()},
        "admin_node_create": lambda p: service.create_node(
            name=str(p.get("name") or ""),
            public_url=str(p.get("public_url") or ""),
        ),
        "admin_node_get": lambda p: next(
            node for node in _nodes() if node["id"] == str(p.get("node_id") or "")
        ),
        "admin_node_update": lambda p: service.update_node(
            str(p.get("node_id") or ""),
            name=p.get("name"),
            public_url=p.get("public_url"),
            status=p.get("status"),
        ),
        "admin_node_rotate_credential": lambda p: service.rotate_node_credential(
            str(p.get("node_id") or "")
        ),
        "admin_operator_list": lambda p: {"operators": [_user(user["id"]) for user in store.list_users()]},
        "admin_operator_get": lambda p: _user(str(p.get("user_id") or p.get("id") or p.get("name") or "")),
        "admin_operator_create": _create_operator,
        "admin_operator_update": _update_operator,
        "admin_operator_assign": _assign_operator,
        "admin_operator_reset_password": _reset_password,
        "admin_operator_suspend": lambda p: _set_lifecycle(p, "suspended"),
        "admin_operator_resume": lambda p: _set_lifecycle(p, "active"),
        "admin_operator_archive": lambda p: _set_lifecycle(p, "archived"),
        "admin_operator_set_active": _set_active,
        "admin_operator_set_model_group": _operator_set_model_group,
        "admin_operator_delete": _delete_operator,
        "admin_model_group_list": _model_group_list,
        "admin_model_group_create": _model_group_create,
        "admin_model_group_update": _model_group_update,
        "admin_model_group_delete": _model_group_delete,
        "admin_model_group_set_default": _model_group_set_default,
        "admin_usage_overview": _usage_overview,
        "admin_token_quota_list": _token_quota_list,
        "admin_compliance_overview": _compliance_overview,
        "admin_platform_settings_get": lambda p: _platform_settings_get(),
        "admin_platform_settings_set": _platform_settings_set,
        "admin_global_model_catalog_refresh": _global_model_catalog_refresh,
        "admin_global_codex_model_catalog_refresh": _global_codex_model_catalog_refresh,
        "admin_global_model_connection_test": lambda p: _global_model_call(
            "model_connection_test", {"model_id": str(p.get("model_id") or "")}
        ),
        "admin_global_model_override_set": lambda p: (
            _runtime_model_override_set(p), _platform_settings_get()
        )[1],
        "admin_global_model_override_delete": lambda p: (
            _runtime_model_override_delete(p), _platform_settings_get()
        )[1],
        "admin_control_settings_get": lambda p: _control_settings(),
        "admin_control_settings_set": _set_control_settings,
        "admin_node_runtime_snapshot": lambda p: _node_admin_call(
            str(p.get("node_id") or ""), "resource_snapshot", {"refresh": True}
        ),
        "admin_node_resource_snapshot": _node_proxy("resource_snapshot"),
        "admin_node_settings_get": _node_proxy("settings_get"),
        "admin_node_settings_patch": _runtime_settings_set,
        "admin_node_model_catalog_refresh": _node_proxy("model_catalog_refresh"),
        "admin_node_model_connection_test": _node_proxy("model_connection_test"),
        "admin_node_model_override_set": _runtime_model_override_set,
        "admin_node_model_override_delete": _runtime_model_override_delete,
        "admin_node_claude_credential_status": _node_no_params_proxy("claude_credential_status"),
        "admin_node_claude_credential_sync": _node_no_params_proxy("claude_credential_sync"),
        "admin_node_claude_credential_verify": _node_no_params_proxy("claude_credential_verify"),
        "admin_node_claude_credential_clear": _node_no_params_proxy("claude_credential_clear"),
        "admin_node_claude_usage": _node_proxy("claude_usage"),
        "admin_node_session_list": _node_proxy("session_list"),
        "admin_node_process_list": _node_proxy("process_list"),
        "admin_node_session_stop": lambda p: _node_admin_call(
            str(p.get("node_id") or ""),
            "session_stop",
            {"session_id": str(p.get("session_id") or "")},
        ),
        "admin_node_reap": lambda p: _node_admin_call(
            str(p.get("node_id") or ""),
            "orphan_reap",
            {"max_age_sec": float(p.get("max_age_sec") or settings.orphan_max_age_sec)},
        ),
        "admin_client_log_list": _client_log_list,
        "admin_client_log_read": _client_log_read,
        "admin_operator_node_detail": lambda p: _operator_node_call(p, "user_detail"),
        "admin_operator_node_workspace_list": lambda p: _operator_node_call(p, "user_workspace_list"),
        "admin_operator_node_workspace_create": lambda p: _operator_node_call(p, "user_workspace_create"),
        "admin_operator_node_quota_set": lambda p: _operator_node_call(p, "user_quota_set"),
        "admin_operator_node_doctor": lambda p: _operator_node_call(p, "user_doctor"),
        "admin_operator_node_provision": lambda p: _operator_node_call(p, "user_provision"),
        "admin_operator_node_runtime_stop": lambda p: _operator_node_call(p, "user_runtime_stop"),
        "admin_operator_node_usage": lambda p: _operator_node_call(p, "user_usage"),
        "admin_operator_node_data_cleanup": lambda p: _operator_node_call(p, "user_data_cleanup"),
        "admin_operator_node_session_list": lambda p: _operator_node_call(p, "session_list"),
        "admin_operator_node_process_list": lambda p: _operator_node_call(p, "process_list"),
        "admin_client_release_list": lambda p: client_releases.list(),
        "admin_client_release_get": lambda p: client_releases.get(p.get("version")),
        "admin_client_release_save": lambda p: client_releases.save(p),
        "admin_client_release_publish": lambda p: client_releases.publish(p.get("version")),
        "admin_client_release_withdraw": lambda p: client_releases.withdraw(p.get("version")),
    }

    @app.post("/rpc")
    def control_rpc(payload: RpcBody, authorization: str | None = Header(default=None)) -> Any:
        _require_admin(authorization)
        handler = control_methods.get(payload.method)
        if handler is None:
            return JSONResponse(
                status_code=404,
                content={"error": f"unknown control method {payload.method}", "code": "unknown_method"},
            )
        return _result(lambda: handler(payload.params or {}))

    @app.post("/admin/client-releases/assets")
    async def upload_release_asset(
        version: str = Form(...),
        platform: str = Form(...),
        file: UploadFile = File(...),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _require_admin(authorization)
        try:
            return {"result": await client_releases.upload(version, platform, file.filename, file)}
        except ClientReleaseError as exc:
            return JSONResponse(
                status_code=exc.status,
                content={"error": exc.message, "code": exc.code},
            )
        finally:
            await file.close()

    def _release_json(request: Request, loader: Any) -> Any:
        try:
            payload = loader()
        except ClientReleaseError as exc:
            return JSONResponse(
                status_code=exc.status,
                content={"error": exc.message, "code": exc.code},
            )
        etag = json_etag(payload)
        headers = {"ETag": etag, "Cache-Control": "public, max-age=60, must-revalidate"}
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        return JSONResponse(content=payload, headers=headers)

    @app.get("/client-updates/manifest-{platform}.json")
    def release_manifest(platform: str, request: Request) -> Any:
        return _release_json(request, lambda: client_releases.manifest(platform))

    @app.get("/client-updates/notice/{platform}/index.json")
    def release_notice_index(platform: str, request: Request) -> Any:
        return _release_json(request, lambda: client_releases.notice_index(platform))

    @app.get("/client-updates/notice/{platform}/{version}.json")
    def release_notice(platform: str, version: str, request: Request) -> Any:
        return _release_json(request, lambda: client_releases.notice(platform, version))

    @app.get("/client-updates/files/{path:path}")
    def release_file(path: str, request: Request) -> Any:
        try:
            target = client_releases.resolve_file(path)
            size = target.stat().st_size
            etag = file_etag(target)
            headers = {
                "ETag": etag,
                "Accept-Ranges": "bytes",
                "Cache-Control": "public, max-age=31536000, immutable",
                "Content-Disposition": f'attachment; filename="{quote(target.name)}"',
            }
            range_header = request.headers.get("range")
            if range_header and request.headers.get("if-range") not in (None, etag):
                range_header = None
            if not range_header:
                headers["Content-Length"] = str(size)
                return StreamingResponse(iter_file(target), media_type=content_type(target), headers=headers)
            start, end = parse_single_range(range_header, size)
            headers.update(
                {
                    "Content-Length": str(end - start + 1),
                    "Content-Range": f"bytes {start}-{end}/{size}",
                }
            )
            return StreamingResponse(
                iter_file(target, start, end),
                status_code=206,
                media_type=content_type(target),
                headers=headers,
            )
        except ClientReleaseError as exc:
            response = JSONResponse(
                status_code=exc.status,
                content={"error": exc.message, "code": exc.code},
            )
            if exc.status == 416:
                response.headers["Content-Range"] = f"bytes */{locals().get('size', 0)}"
            return response

    static_admin = Path(__file__).resolve().parent / "static" / "admin"
    assets = static_admin / "assets"
    if assets.is_dir():
        app.mount("/admin/assets", StaticFiles(directory=str(assets)), name="admin-assets")

    def _admin_index() -> FileResponse:
        index = static_admin / "index.html"
        if not index.is_file():
            raise HTTPException(status_code=404, detail="admin ui not built")
        return FileResponse(
            index,
            headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
        )

    @app.get("/admin")
    @app.get("/admin/")
    def admin_index() -> FileResponse:
        return _admin_index()

    @app.get("/admin/{path:path}")
    def admin_spa(path: str) -> FileResponse:
        if path.startswith("assets/") or path.startswith("client-releases/"):
            raise HTTPException(status_code=404, detail="not found")
        candidate = (static_admin / path).resolve()
        try:
            candidate.relative_to(static_admin.resolve())
        except ValueError as exc:
            raise HTTPException(status_code=404, detail="not found") from exc
        return FileResponse(candidate) if candidate.is_file() else _admin_index()

    return app
