from __future__ import annotations

import argparse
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

from .config import Settings, load_settings


CONTROL_PLANE_ROLES = {"control-plane", "control_plane", "control"}
EXECUTION_NODE_ROLES = {"execution-node", "execution_node", "execution", "node"}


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
    usage: dict[str, Any] | None = None


def normalize_role(value: object) -> str:
    role = str(value or "execution-node").strip().lower()
    if role in CONTROL_PLANE_ROLES:
        return "control-plane"
    if role in EXECUTION_NODE_ROLES:
        return "execution-node"
    raise ValueError(f"unsupported server role: {value}")


def route_available(role: str, path: str) -> bool:
    normalized = normalize_role(role)
    if normalized == "control-plane":
        return not path.startswith(("/fs", "/events", "/stream", "/cc-mgr", "/term", "/internal/admin"))
    return not path.startswith(("/admin", "/client-updates")) and path != "/auth/login"


def _bearer(authorization: str | None) -> str:
    if not authorization:
        return ""
    parts = authorization.split(None, 1)
    return parts[1].strip() if len(parts) == 2 and parts[0].lower() == "bearer" else ""


def create_control_plane_app(settings: Settings) -> FastAPI:
    from .control_plane import ControlPlaneError, ControlPlaneService
    from .control_store import (
        AuthenticationError,
        ConflictError,
        ControlStore,
        ControlStoreError,
        NotFoundError,
    )
    from .node_tokens import NodeTokenSigner, load_or_create_private_key
    from .client_release import (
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
                    maintenance=bool(item.get("maintenance", False)),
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
        from .auth import secrets_equal

        if not secrets_equal(_bearer(authorization), settings.admin_token):
            raise HTTPException(status_code=401, detail={"error": "admin token required", "code": "auth_admin_required"})

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "service": "awb-control-plane", "role": "control-plane"}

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
        if body.usage is not None:
            metadata["usage"] = body.usage
        return metadata or None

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
            return result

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
            return result

        return _result(heartbeat)

    def _user(identifier: str) -> dict[str, Any]:
        user = store.get_user(identifier) or store.get_user_by_username(identifier)
        if user is None:
            raise NotFoundError(f"user not found: {identifier}")
        assignment = store.get_user_assignment(user["id"])
        return {
            **user,
            "name": user["username"],
            "home_node_id": assignment["node_id"] if assignment else None,
            "assignment_revision": assignment["revision"] if assignment else None,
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
                int(row.get("process_count") or 0)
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
                        "active_sessions": len(metadata.get("live_sessions") or []),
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

    def _create_operator(params: dict[str, Any]) -> dict[str, Any]:
        node_id = str(params.get("home_node_id") or params.get("node_id") or "")
        if not node_id:
            raise ControlPlaneError("home_node_id is required")
        result = service.create_user(
            username=str(params.get("username") or params.get("name") or ""),
            password=str(params.get("password") or ""),
            display_name=params.get("display_name"),
            node_id=node_id,
            active=bool(params.get("active", True)),
        )
        return {"operator": _user(result["user"]["id"]), "warnings": result.get("warnings", [])}

    def _update_operator(params: dict[str, Any]) -> dict[str, Any]:
        current = _user(_identifier(params))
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
        result = service.assign_user(
            current["id"],
            str(params.get("home_node_id") or params.get("node_id") or ""),
        )
        return {"operator": _user(current["id"]), "warnings": result.get("warnings", [])}

    def _reset_password(params: dict[str, Any]) -> dict[str, Any]:
        import secrets

        current = _user(_identifier(params))
        password = secrets.token_urlsafe(12)
        service.update_user(current["id"], password=password)
        return {"operator": current["username"], "password": password}

    def _set_active(params: dict[str, Any]) -> dict[str, Any]:
        current = _user(_identifier(params))
        result = service.update_user(current["id"], active=bool(params.get("active")))
        return {"operator": _user(result["user"]["id"]), "warnings": result.get("warnings", [])}

    def _delete_operator(params: dict[str, Any]) -> dict[str, Any]:
        current = _user(_identifier(params))
        return {"deleted": store.delete_user(current["id"]), "name": current["username"]}

    def _node_admin_call(node_id: str, method: str, params: dict[str, Any]) -> Any:
        node_id = str(node_id or "").strip()
        if not node_id:
            raise ControlPlaneError("node_id is required")
        node = service.get_node(node_id)
        token, _ = signer.issue_admin_token(
            node_id=node_id,
            ttl_seconds=min(int(settings.node_admin_token_ttl_sec), 5 * 60),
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
            with urllib.request.urlopen(request, timeout=10) as response:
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
        model_map: dict[str, dict[str, Any]] = {}
        operator_map: dict[str, dict[str, Any]] = {}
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
        totals: dict[str, Any] = {field: 0 for field in total_fields}
        totals["total_cost_usd"] = 0.0
        for node in _nodes():
            usage = (node.get("metadata") or {}).get("usage") or {}
            for field in total_fields:
                totals[field] += int((usage.get("totals") or {}).get(field) or 0)
            totals["total_cost_usd"] += float((usage.get("totals") or {}).get("total_cost_usd") or 0)
            for row in usage.get("daily") or []:
                key = str(row.get("day") or "")
                day_key = key[:10]
                if not key or day_key < start.isoformat() or day_key > end.isoformat():
                    continue
                target = daily_map.setdefault(
                    key,
                    {"day": key, "input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "total_cost_usd": 0.0, "turns": 0, "sessions": 0},
                )
                for field in ("input_tokens", "output_tokens", "total_tokens", "turns", "sessions"):
                    target[field] += int(row.get(field) or 0)
                target["total_cost_usd"] += float(row.get("total_cost_usd") or 0)
            for row in usage.get("models") or []:
                key = str(row.get("model") or "unknown")
                target = model_map.setdefault(
                    key,
                    {"model": key, "input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "total_cost_usd": 0.0, "turns": 0},
                )
                for field in ("input_tokens", "output_tokens", "total_tokens", "turns"):
                    target[field] += int(row.get(field) or 0)
                target["total_cost_usd"] += float(row.get("total_cost_usd") or 0)
            for row in usage.get("per_operator") or []:
                raw_name = str(row.get("operator") or "unknown")
                name = users_by_id.get(raw_name, raw_name)
                target = operator_map.setdefault(
                    name,
                    {"operator": name, "input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "total_cost_usd": 0.0, "turns": 0, "daily": []},
                )
                for field in ("input_tokens", "output_tokens", "total_tokens", "turns"):
                    target[field] += int(row.get(field) or 0)
                target["total_cost_usd"] += float(row.get("total_cost_usd") or 0)
                target["daily"].extend(row.get("daily") or [])
        totals["operators"] = len(operator_map)
        return {
            "days": days,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "granularity": "hour" if days == 1 else "day",
            "totals": totals,
            "daily": sorted(daily_map.values(), key=lambda row: row["day"]),
            "models": sorted(model_map.values(), key=lambda row: row["total_tokens"], reverse=True),
            "per_operator": sorted(operator_map.values(), key=lambda row: row["total_tokens"], reverse=True),
        }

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

    control_methods = {
        "whoami": lambda p: {"kind": "admin", "role": "admin"},
        "admin_node_list": lambda p: {"nodes": _nodes()},
        "admin_node_create": lambda p: service.create_node(
            name=str(p.get("name") or ""),
            public_url=str(p.get("public_url") or ""),
            maintenance=bool(p.get("maintenance", False)),
        ),
        "admin_node_get": lambda p: next(
            node for node in _nodes() if node["id"] == str(p.get("node_id") or "")
        ),
        "admin_node_update": lambda p: service.update_node(
            str(p.get("node_id") or ""),
            name=p.get("name"),
            public_url=p.get("public_url"),
            status=p.get("status"),
            maintenance=p.get("maintenance"),
        ),
        "admin_node_rotate_credential": lambda p: service.rotate_node_credential(
            str(p.get("node_id") or "")
        ),
        "admin_operator_list": lambda p: {"operators": [_user(user["id"]) for user in store.list_users()]},
        "admin_operator_get": lambda p: _user(str(p.get("id") or p.get("name") or "")),
        "admin_operator_create": _create_operator,
        "admin_operator_update": _update_operator,
        "admin_operator_assign": _assign_operator,
        "admin_operator_reset_password": _reset_password,
        "admin_operator_set_active": _set_active,
        "admin_operator_delete": _delete_operator,
        "admin_usage_overview": _usage_overview,
        "admin_control_settings_get": lambda p: _control_settings(),
        "admin_control_settings_set": _set_control_settings,
        "admin_node_runtime_snapshot": lambda p: _node_admin_call(
            str(p.get("node_id") or ""), "resource_snapshot", {"refresh": True}
        ),
        "admin_node_resource_snapshot": _node_proxy("resource_snapshot"),
        "admin_node_settings_get": _node_proxy("settings_get"),
        "admin_node_settings_patch": _node_proxy("settings_patch"),
        "admin_node_model_catalog_refresh": _node_proxy("model_catalog_refresh"),
        "admin_node_model_connection_test": _node_proxy("model_connection_test"),
        "admin_node_model_override_set": _node_proxy("model_override_set"),
        "admin_node_model_override_delete": _node_proxy("model_override_delete"),
        "admin_node_claude_credential_status": _node_no_params_proxy("claude_credential_status"),
        "admin_node_claude_credential_sync": _node_no_params_proxy("claude_credential_sync"),
        "admin_node_claude_credential_verify": _node_no_params_proxy("claude_credential_verify"),
        "admin_node_claude_credential_clear": _node_no_params_proxy("claude_credential_clear"),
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
        "admin_operator_node_detail": lambda p: _operator_node_call(p, "user_detail"),
        "admin_operator_node_workspace_list": lambda p: _operator_node_call(p, "user_workspace_list"),
        "admin_operator_node_workspace_create": lambda p: _operator_node_call(p, "user_workspace_create"),
        "admin_operator_node_quota_set": lambda p: _operator_node_call(p, "user_quota_set"),
        "admin_operator_node_isolation_set": lambda p: _operator_node_call(p, "user_isolation_set"),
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


def create_app(settings: Settings) -> FastAPI:
    role = normalize_role(getattr(settings, "role", "execution-node"))
    if role == "control-plane":
        return create_control_plane_app(settings)

    from .execution_node import create_execution_node_app

    return create_execution_node_app(settings)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Beatrice Server")
    parser.add_argument("--config", default=None, help="TOML config path")
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--data-dir", default=None)
    parser.add_argument("--admin-token", default=None)
    return parser


def main(argv: list[str] | None = None) -> None:
    args = build_arg_parser().parse_args(argv)
    settings = load_settings(
        args.config,
        data_dir=args.data_dir,
        admin_token=args.admin_token,
        host=args.host,
        port=args.port,
    )
    app = create_app(settings)
    try:
        import uvicorn
    except ImportError as e:
        print("uvicorn required: pip install -r server/requirements.txt", file=sys.stderr)
        raise SystemExit(1) from e
    role = normalize_role(getattr(settings, "role", "execution-node"))
    print(
        f"beatrice {role} listening on http://{settings.host}:{settings.port} "
        f"data={settings.data_dir}",
        flush=True,
    )
    uvicorn.run(app, host=settings.host, port=settings.port, log_level="info")


if __name__ == "__main__":
    main()
