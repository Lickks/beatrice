from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import Body, Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from awb_node.workspace import fs as fsmod
from awb_common.quota import disk as quota_mod
from awb_common.quota import token as token_quota
from awb_common.admin.admin_service import AdminService
from awb_common.auth import AuthContext, authenticate, extract_bearer, require_operator, secrets_equal
from awb_node.session.ccmgr import CcMgrError, CcMgrHost
from awb_node.session.codex_host import CodexError, CodexHost
from awb_node.session.reclaim import SessionReclaimer
from awb_common.config import Settings
from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_node.workspace.fs_watch import FsWatchError, WorkspaceWatchHost
from awb_common.engine.gateway_proxy import start_from_env as start_gateway_proxy
from awb_common.isolation import harden_data_dir, probe_host_sandbox, set_gateway_proxy
from awb_common.log_context import bind as bind_log_context
from awb_node.agent import NodeAgent
from awb_common.node_ops import NodeOperations, NodeOpsError, UserProjectionStore
from awb_common.node_tokens import NodeTokenError, NodeTokenVerifier
from awb_node.session.process_registry import ProcessRegistry
from awb_node.resources import ResourceSnapshotService
from awb_node.rpc import RpcError, RpcRouter
from awb_node.secret_filter import redact_text
from awb_common.store.base import Store
from awb_node.session.term import TermError, TermHost


class RpcBody(BaseModel):
    method: str
    params: dict[str, Any] | None = Field(default=None)


class OAuthRefreshBody(BaseModel):
    staleToken: str | None = None
    stale_token: str | None = None


_WS_CLOSE_REASON_MAX_BYTES = 123

#: Worker count for the dedicated SSH RPC executor. SSH calls block for the
#: whole remote round trip (up to a per-op budget of minutes), so they must
#: not occupy the default thread pool that serves every other RPC on this
#: node — one tenant's SSH load would otherwise stall unrelated operators.
SSH_RPC_EXECUTOR_WORKERS = 4


def _is_ssh_rpc_method(method: str) -> bool:
    """True for every helper-backed method.

    All SSH methods are ``ssh_host_*`` / ``ssh_project_*`` / ``ssh_target_*``
    / ``ssh_fs_*``; the prefix is the single marker, so a new SSH method needs
    no second list updated.
    """
    return method.startswith("ssh_")


async def _dispatch_rpc(
    router: Any,
    ctx: Any,
    method: str,
    params: Any,
    *,
    ssh_executor: Any,
) -> Any:
    """Run one RPC on the pool its blocking profile belongs to.

    ``router.dispatch`` is synchronous in both branches; this helper is the
    only place that decides where it runs. SSH methods go to the bounded
    ``ssh_executor`` so a slow remote op cannot starve the default thread pool
    that carries every other RPC.
    """
    if _is_ssh_rpc_method(method):
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(
            ssh_executor, router.dispatch, ctx, method, params
        )
    return await asyncio.to_thread(router.dispatch, ctx, method, params)


def _safe_ccmgr_close_reason(error: CcMgrError | CodexError) -> str:
    """Redact + single-line + utf8-bounded close reason for an agent-daemon
    startup error. Engine-agnostic despite the name (shared by /cc-mgr and
    /codex-app-server) — the name stays as-is to avoid an unrelated rename."""
    reason = re.sub(r"\s+", " ", redact_text(str(error))).strip()
    if not reason:
        reason = "agent daemon startup failed"
    encoded = reason.encode("utf-8")
    if len(encoded) <= _WS_CLOSE_REASON_MAX_BYTES:
        return reason
    return encoded[:_WS_CLOSE_REASON_MAX_BYTES].decode("utf-8", errors="ignore").rstrip()


def _node_token_verifier(settings: Settings) -> NodeTokenVerifier | None:
    pem = str(getattr(settings, "control_signing_public_key", "") or "").strip()
    path = getattr(settings, "control_signing_public_key_path", None)
    if not pem and path and Path(path).is_file():
        pem = Path(path).read_text(encoding="utf-8")
    return NodeTokenVerifier.from_pem(pem) if pem else None


#: 每个引擎跑得起来需要哪些探针全为真（``_engine_probes`` 的 key）。
#: cc-mgr 是 Node daemon + Claude CLI 两件套，codex 只有一个 standalone 二进制。
_ENGINE_REQUIRED_PROBES = {
    "claude-code": ("cc_mgr_bundle", "claude_binary"),
    "codex": ("codex_binary",),
}


def _engine_probes(settings: Settings) -> dict[str, bool]:
    """两个引擎在本节点的运行时探针。``/ready`` 与心跳同用一份，别各写各的。"""
    bundle = getattr(settings, "cc_mgr_bundle", None)
    claude_bin = os.environ.get("AWB_CLAUDE_BIN") or "claude"
    # codex-rs managed_install 硬约束的路径(契约 §1);字面量与
    # session/codex_host.py 的 _DEFAULT_CODEX_BIN 重复,是刻意的一行常量,不为
    # 它单开一个跨模块依赖(该探针要能像 claude_binary 一样直接 patch
    # awb_node.app.shutil.which 来测)。
    codex_bin = os.environ.get("AWB_CODEX_BIN") or "/opt/awb/codex/packages/standalone/current/codex"
    return {
        "cc_mgr_bundle": bool(
            getattr(settings, "cc_mgr_enabled", False)
            and bundle
            and Path(bundle).is_file()
        ),
        "claude_binary": shutil.which(claude_bin) is not None,
        "codex_binary": Path(codex_bin).is_file() or shutil.which(codex_bin) is not None,
    }


def _engine_readiness(settings: Settings) -> dict[str, dict[str, Any]]:
    """每个引擎在本节点能不能跑（心跳的 ``engines`` 字段）。

    心跳只带 ``subscription``（Claude 的凭证状态）的话，控制面分不清哪台节点装了
    codex —— 派活时只能猜。``missing`` 列的是没过的探针名，为空即就绪。
    """
    probes = _engine_probes(settings)
    return {
        engine: {
            "ready": all(probes[name] for name in required),
            "missing": [name for name in required if not probes[name]],
        }
        for engine, required in _ENGINE_REQUIRED_PROBES.items()
    }


def _execution_node_readiness(
    settings: Settings,
    store: Any,
    verifier: NodeTokenVerifier | None,
    agent: NodeAgent,
) -> tuple[bool, dict[str, Any]]:
    identity = all(
        str(getattr(settings, field, "") or "").strip()
        for field in ("node_id", "node_name", "node_public_url", "node_management_url")
    )
    dependencies: dict[str, Any] = {
        "database": False,
        "token_verifier": verifier is not None,
        "node_identity": identity,
        # codex_binary 探针存在,但**不进 required**——加进去会让所有还没配 codex
        # 的现有节点立刻变 not-ready(契约 §3.7)。
        **_engine_probes(settings),
        "node_agent": {
            "started": agent._task is not None and not agent._task.done(),
            "registered": agent.last_response is not None,
        },
    }
    try:
        dependencies["database"] = bool(store.ping())
    except Exception:
        pass
    required = (
        "database",
        "token_verifier",
        "node_identity",
        "cc_mgr_bundle",
        "claude_binary",
    )
    return all(bool(dependencies[name]) for name in required), dependencies


def create_execution_node_app(settings: Settings) -> FastAPI:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    harden_data_dir(settings)
    store = Store(settings.mysql_config(), settings.operators_root)

    from awb_common.engine import ENGINE_CLAUDE, engine_auth
    from awb_common.admin import platform_settings as platset

    engine_auth.configure(store=store, data_dir=settings.data_dir)
    platset.configure(store=store, settings=settings)
    platset.apply_to_environ()
    platset.apply_live(settings=settings)

    gateway_proxy = None
    if getattr(settings, "isolation_gateway_proxy", True):
        try:
            # 这是 Claude 的出口 proxy（把真 ANTHROPIC_API_KEY 挡在 operator 之外），
            # 按 Claude 自己的模式决定起不起 —— Codex 的出口 proxy 是 per-operator
            # 懒创建的，与这里无关。
            if engine_auth.get_mode(ENGINE_CLAUDE) != engine_auth.MODE_SUBSCRIPTION:
                gateway_proxy = start_gateway_proxy(
                    bind_host=getattr(settings, "isolation_gateway_proxy_host", "127.0.0.1"),
                    bind_port=int(getattr(settings, "isolation_gateway_proxy_port", 0) or 0),
                )
        except Exception:
            gateway_proxy = None
        set_gateway_proxy(gateway_proxy)

    procs = ProcessRegistry()
    ccmgr = CcMgrHost(settings)
    codex_host = CodexHost(settings)
    reclaimer = SessionReclaimer(ccmgr, codex_host)
    term_host = TermHost(settings, store)
    platset.apply_live(settings=settings)
    watch_host = WorkspaceWatchHost()
    router = RpcRouter(store, ccmgr=ccmgr, codex=codex_host, settings=settings)
    resources = ResourceSnapshotService(store, settings, ccmgr, codex=codex_host)
    projections = UserProjectionStore(store, settings.data_dir / "user-projections.json")
    admin = AdminService(
        store,
        public_base_url=str(getattr(settings, "public_base_url", "") or ""),
        settings=settings,
        ccmgr=ccmgr,
        codex=codex_host,
        process_registry=procs,
    )
    node_ops = NodeOperations(
        store,
        projections=projections,
        resources=resources,
        ccmgr=ccmgr,
        codex=codex_host,
        procs=procs,
        settings=settings,
        admin=admin,
    )
    verifier = _node_token_verifier(settings)
    node_id = str(getattr(settings, "node_id", "") or "")

    node_agent = NodeAgent(
        settings,
        snapshot=lambda: resources.snapshot(refresh=True),
        subscription_status=engine_auth.status,
        engine_status=lambda: _engine_readiness(settings),
        live_sessions=lambda: [row for row in store.list_sessions_all() if row.get("status") == "running"],
        usage_overview=store.usage_overview,
        apply_runtime_config=lambda payload: node_ops.dispatch("runtime_config_apply", payload),
        projection_upsert=lambda payload: node_ops.dispatch("user_projection_upsert", payload),
        projection_reconcile=node_ops.user_projection_reconcile,
    )

    app = FastAPI(title="Beatrice Execution Node", version="0.1.0")
    app.state.role = "execution-node"
    app.state.settings = settings
    app.state.store = store
    app.state.rpc = router
    app.state.node_ops = node_ops
    app.state.admin = admin
    app.state.node_agent = node_agent
    app.state.projections = projections
    app.state.procs = procs
    app.state.ccmgr = ccmgr
    app.state.codex = codex_host
    app.state.term = term_host
    app.state.gateway_proxy = gateway_proxy
    app.state.fs_watch = watch_host
    # Owned by this app instance (not module-level): the pool must die with the
    # app, and tests build many apps in one process.
    ssh_rpc_executor = ThreadPoolExecutor(
        max_workers=SSH_RPC_EXECUTOR_WORKERS,
        thread_name_prefix="ssh-rpc",
    )
    app.state.ssh_rpc_executor = ssh_rpc_executor

    def _execution_auth(authorization: str | None) -> AuthContext:
        if verifier is None or not node_id:
            raise HTTPException(status_code=503, detail={"error": "node token verifier is not configured", "code": "auth_node_unconfigured"})
        return authenticate(
            store,
            "",
            authorization,
            allow_admin=False,
            node_id=node_id,
            node_token_verifier=verifier,
            projection_revision=projections.revision,
        )

    def execution_auth(authorization: str | None = Header(default=None)) -> AuthContext:
        return _execution_auth(authorization)

    def _admin_auth(request: Request, authorization: str | None) -> dict[str, Any]:
        token = extract_bearer(authorization) or ""
        if verifier is None or not node_id:
            raise HTTPException(status_code=503, detail={"error": "node token verifier is not configured", "code": "auth_node_unconfigured"})
        try:
            return verifier.verify_admin_token(token, node_id=node_id)
        except NodeTokenError as error:
            client_host = request.client.host if request.client else ""
            if client_host in {"127.0.0.1", "::1", "localhost", "testclient"} and secrets_equal(
                token,
                str(getattr(settings, "node_credential", "") or ""),
            ):
                return {"sub": "local-node-cli", "node_id": node_id, "aud": "local-node-ops"}
            raise HTTPException(status_code=401, detail={"error": str(error), "code": "auth_node_admin_invalid"}) from error

    def _error(error: RpcError) -> JSONResponse:
        return JSONResponse(status_code=error.http_status if error.http_status >= 400 else 400, content={"error": error.message, "code": error.code})

    @app.on_event("startup")
    async def startup() -> None:
        import os

        if os.name == "posix":
            host_sandbox = await asyncio.to_thread(probe_host_sandbox)
            if not host_sandbox.get("ok"):
                raise RuntimeError(
                    f"host sandbox probe failed: {host_sandbox.get('code')}: {host_sandbox.get('detail')}"
                )
            unix_reconcile = await asyncio.to_thread(admin.reconcile_operator_unix_users)
            if not unix_reconcile.get("ok"):
                raise RuntimeError(f"operator unix-user reconciliation failed: {unix_reconcile.get('errors')}")

        async def orphan_loop() -> None:
            while True:
                await asyncio.sleep(max(5.0, settings.orphan_reap_interval_sec))
                procs.reap_orphans(max_age_sec=settings.orphan_max_age_sec)

        asyncio.create_task(orphan_loop())

        async def log_housekeep_loop() -> None:
            """日志治理：跨天归档 + 清理过期份（进程日志跨天时自管，daemon 归这里）。

            启动期先跑一次（补上容器重建期间错过的跨天），之后每小时看一次——跨天
            时刻不确定，一小时粒度足够，代价只是几次 stat。
            """
            from awb_common.admin import operator_diagnostics as diag

            retention = int(getattr(settings, "log_retention_days", 30) or 30)
            while True:
                try:
                    await asyncio.to_thread(
                        diag.housekeep_daemon_logs, store, retention_days=retention
                    )
                except Exception:  # noqa: BLE001 — 治理失败不该拖垮节点
                    logging.getLogger("awb.log_housekeep").exception("daemon log housekeeping failed")
                await asyncio.sleep(3600.0)

        asyncio.create_task(log_housekeep_loop())

        async def session_reclaim_loop() -> None:
            """周期性跨引擎会话回收(Claude+Codex 共享工作集上限)。

            同步的 socket/WS 往返放到线程里跑, 不阻塞事件循环。单轮失败只记日志,
            循环继续 —— 会话回收是尽力而为的资源护卫, 不该因一次抖动停摆。
            """
            from awb_common.admin import platform_settings as platset_local

            while True:
                try:
                    interval_ms = platset_local.sessions_reap_interval_ms()
                except Exception:  # noqa: BLE001 — 读不到就用默认间隔
                    interval_ms = 60_000
                await asyncio.sleep(max(5.0, interval_ms / 1000.0))
                try:
                    await asyncio.to_thread(reclaimer.scan_once)
                except Exception:  # noqa: BLE001
                    logging.getLogger("awb.session_reclaim").exception(
                        "session reclaim loop pass failed"
                    )

        asyncio.create_task(session_reclaim_loop())
        if str(getattr(settings, "control_plane_url", "") or ""):
            await node_agent.start()

    @app.on_event("shutdown")
    async def shutdown() -> None:
        await watch_host.stop_all()
        await node_agent.stop()
        term_host.stop_all()
        ccmgr.stop_all()
        codex_host.stop_all()
        if gateway_proxy is not None:
            gateway_proxy.stop()
            set_gateway_proxy(None)
        try:
            # Best-effort: a worker mid-call cannot be interrupted, but queued
            # SSH RPCs should not outlive the app that accepted them.
            ssh_rpc_executor.shutdown(wait=False, cancel_futures=True)
        except Exception:  # noqa: BLE001
            pass

    def _loopback_client(request: Request) -> bool:
        host = request.client.host if request.client else ""
        return host in {"127.0.0.1", "::1", "localhost", "testclient"}

    @app.post("/internal/claude/oauth/refresh")
    def claude_oauth_refresh(
        request: Request,
        payload: OAuthRefreshBody = Body(default_factory=OAuthRefreshBody),
        authorization: str | None = Header(default=None),
    ) -> Any:
        """Loopback-only 401 callback for AWB-hosted cc-mgr. Never returns refreshToken."""
        if not _loopback_client(request):
            raise HTTPException(
                status_code=403,
                detail={"error": "loopback only", "code": "oauth_refresh_forbidden"},
            )
        presented = extract_bearer(authorization) or ""
        if not secrets_equal(presented, engine_auth.oauth_refresh_secret()):
            raise HTTPException(
                status_code=401,
                detail={"error": "oauth refresh secret invalid", "code": "oauth_refresh_unauthorized"},
            )
        stale = None
        raw = payload.staleToken or payload.stale_token
        if isinstance(raw, str) and raw.strip():
            stale = raw.strip()
        token = engine_auth.get_fresh_access_token(stale)
        if not token:
            return JSONResponse(
                status_code=401,
                content={"token": None, "error": "oauth_refresh_failed", "code": "oauth_refresh_failed"},
            )
        return {"token": token}

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "service": "awb-execution-node", "role": "execution-node", "node_id": node_id}

    @app.get("/ready")
    def ready() -> JSONResponse:
        ready_now, dependencies = _execution_node_readiness(
            settings, store, verifier, node_agent
        )
        return JSONResponse(
            status_code=200 if ready_now else 503,
            content={
                "status": "ready" if ready_now else "not_ready",
                "service": "awb-execution-node",
                "role": "execution-node",
                "node_id": node_id,
                "dependencies": dependencies,
            },
        )

    @app.post("/rpc")
    async def rpc(request: Request, payload: RpcBody, ctx: AuthContext = Depends(execution_auth)) -> Any:
        try:
            result = await _dispatch_rpc(
                router,
                ctx,
                payload.method,
                payload.params,
                ssh_executor=app.state.ssh_rpc_executor,
            )
            return {"result": result}
        except RpcError as e:
            return _error(e)

    @app.get("/whoami")
    def whoami(ctx: AuthContext = Depends(execution_auth)) -> Any:
        return {"result": router.dispatch(ctx, "whoami", {})}

    @app.post("/fs/upload")
    async def fs_upload(
        request: Request,
        workspace: str = Form(...),
        path: str = Form(...),
        file: UploadFile = File(...),
        ctx: AuthContext = Depends(execution_auth),
    ) -> Any:
        try:
            root = router._workspace_root(ctx, {"workspace": workspace})
            rel = (path or "").replace("\\", "/").lstrip("/")
            if not rel or rel in (".", "/"):
                raise RpcError("path required (relative file path)", "bad_params")
            chunks: list[bytes] = []
            total = 0
            limit = platset.upload_max_bytes()
            while piece := await file.read(1024 * 1024):
                total += len(piece)
                if total > limit:
                    raise RpcError(f"file too large (max {limit} bytes)", "fs_too_large", 413)
                if ctx.operator:
                    quota_mod.ensure_can_write(ctx.operator, settings, delta=total)
                chunks.append(piece)
            op = ctx.operator
            result = fsmod.fs_write_bytes(
                root,
                rel,
                b"".join(chunks),
                owner_uid=op.unix_uid if op else None,
                owner_gid=op.unix_gid if op else None,
                personal_root=op.personal_root if op else None,
            )
            if op:
                quota_mod.invalidate(op.personal_root)
            return {"result": result}
        except RpcError as e:
            return _error(e)
        except fsmod.FsError as e:
            return JSONResponse(status_code=400, content={"error": e.message, "code": e.code})

    @app.get("/fs/download")
    def fs_download(
        request: Request,
        path: str = Query(...),
        workspace: str | None = Query(None),
        ctx: AuthContext = Depends(execution_auth),
    ) -> Any:
        try:
            if not path or path in (".", "/"):
                raise fsmod.FsError("path required", "fs_path_invalid")
            if workspace:
                root = router._workspace_root(ctx, {"workspace": workspace})
                target = fsmod.resolve_under(root, path)
                if ctx.operator:
                    fsmod.assert_not_operator_state(target, ctx.operator.personal_root)
            else:
                # 无 workspace = 工作区之外但仍属于本 operator 的绝对路径（聊天里
                # 点文件用）。归属与 state 排除都由 resolve_under_personal 判定。
                require_operator(ctx)
                assert ctx.operator is not None
                target = fsmod.resolve_under_personal(ctx.operator.personal_root, path)
            if not target.exists():
                raise fsmod.FsError("path not found", "fs_not_found")
            if not target.is_file():
                raise fsmod.FsError("not a file", "fs_not_file")
            name = "".join(ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_" for ch in target.name) or "download"
            return FileResponse(
                target,
                media_type="application/octet-stream",
                filename=name,
                headers={"Content-Disposition": f'attachment; filename="{name}"; filename*=UTF-8\'\'{quote(target.name, safe="")}'},
            )
        except RpcError as e:
            return _error(e)
        except fsmod.FsError as e:
            return JSONResponse(status_code=404 if e.code == "fs_not_found" else 400, content={"error": e.message, "code": e.code})

    async def _ws_auth(websocket: WebSocket) -> AuthContext | None:
        header = websocket.headers.get("authorization") or (f"Bearer {websocket.query_params.get('token')}" if websocket.query_params.get("token") else None)
        try:
            return _execution_auth(header)
        except HTTPException:
            await websocket.accept()
            await websocket.send_json({"error": "unauthorized", "code": "auth_required"})
            await websocket.close(code=4401)
            return None

    @app.websocket("/fs/watch")
    async def fs_watch(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        workspace = str(websocket.query_params.get("workspace") or "").strip()
        rel = str(websocket.query_params.get("path") or "").strip()
        hide_meta_files = str(websocket.query_params.get("hide_meta_files") or "1").lower() not in {
            "0",
            "false",
            "no",
        }
        if not workspace:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": "bad_params", "error": "workspace required"})
            await websocket.close(code=4400)
            return
        try:
            workspace_root = router._workspace_root(ctx, {"workspace": workspace})
            target = fsmod.resolve_under(
                workspace_root,
                rel,
                personal_root=Path(ctx.operator.personal_root),
            )
            if not target.exists() or not target.is_dir():
                raise FsWatchError("watch path is not a directory", "fs_not_dir", 4400)
        except RpcError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": error.message})
            await websocket.close(code=4400)
            return
        except fsmod.FsError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": error.message})
            await websocket.close(code=4400)
            return
        except FsWatchError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": str(error)})
            await websocket.close(code=error.close_code)
            return
        await watch_host.bridge_websocket(
            websocket,
            operator_id=ctx.operator.id,
            root=target,
            hide_meta_files=hide_meta_files,
        )

    @app.websocket("/cc-mgr")
    async def cc_mgr(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        operator = ctx.operator

        async def send_gate() -> str | None:
            """额度闸：返回拒发理由，None = 放行。

            查订阅窗口会走网络、查用量会走 MySQL，两个都是阻塞调用，
            必须扔到线程里，不能卡住桥的事件循环。
            """

            def check() -> str | None:
                # 账号信息可能被管理端改过（改额度立即生效），每次重新取。
                current = store.get_operator(operator.id) or operator
                try:
                    token_quota.ensure_can_send(current, store)
                except token_quota.TokenQuotaError as err:
                    return err.message
                return None

            return await asyncio.to_thread(check)

        async def on_refusal(hit: dict[str, str]) -> None:
            """官方分类器拒答落库。写 MySQL 是阻塞调用，扔线程里。"""
            await asyncio.to_thread(
                store.record_compliance_hit,
                operator_id=operator.id,
                session_id=hit["session_id"],
                engine=ENGINE_CLAUDE,
                category=hit["category"],
                explanation=hit["explanation"],
                model=hit["model"],
            )

        try:
            # 桥与 daemon 的生命周期日志都在这一支里产生（spawn/ready/重连/放弃），
            # 它们是排查「发消息卡住」的主线。绑定用户名，让这些行按 op=<name> 就能过滤到
            # ——bind 在 await 里同样生效，contextvar 跟着这个任务走。
            with bind_log_context(operator=operator.username):
                await ccmgr.bridge_websocket(
                    websocket, operator, send_gate=send_gate, on_refusal=on_refusal
                )
        except CcMgrError as error:
            try:
                await websocket.close(code=4410, reason=_safe_ccmgr_close_reason(error))
            except Exception:
                pass
        except WebSocketDisconnect:
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/codex-app-server")
    async def codex_app_server(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        operator = ctx.operator

        async def send_gate() -> str | None:
            """额度闸：返回拒发理由，None = 放行。对齐 /cc-mgr 的同名闭包。"""

            def check() -> str | None:
                current = store.get_operator(operator.id) or operator
                try:
                    token_quota.ensure_can_send(current, store)
                except token_quota.TokenQuotaError as err:
                    return err.message
                return None

            return await asyncio.to_thread(check)

        async def on_refusal(hit: dict[str, str]) -> None:
            """codex 结构化拒答落库。对齐 /cc-mgr 的同名闭包。"""
            await asyncio.to_thread(
                store.record_compliance_hit,
                operator_id=operator.id,
                session_id=hit["session_id"],
                engine=ENGINE_CODEX,
                category=hit["category"],
                explanation=hit["explanation"],
                model=hit["model"],
            )

        try:
            # 同 /cc-mgr：Codex 的 daemon 与桥日志在这一支里，按 op=<name> 绑定。
            with bind_log_context(operator=operator.username):
                await codex_host.bridge_websocket(
                    websocket, operator, send_gate=send_gate, on_refusal=on_refusal
                )
        except CodexError as error:
            # _safe_ccmgr_close_reason 只是"redact + 单行 + utf8 定长截断"的通用
            # 工具,名字带 ccmgr 是历史遗留,逻辑跟具体引擎无关,两个 WS 端点
            # 共用不算越界(契约:共用 WS 骨架与脱敏工具)。
            try:
                await websocket.close(code=4410, reason=_safe_ccmgr_close_reason(error))
            except Exception:
                pass
        except WebSocketDisconnect:
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/ssh-term")
    async def ssh_term(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        host = str(websocket.query_params.get("host") or "").strip()
        if not host:
            await websocket.accept()
            await websocket.send_json({"error": "host query required", "code": "bad_params"})
            await websocket.close(code=4400)
            return
        from awb_node.tools.sshhelper import SshHelperError, SshHelperHost, bridge_terminal_websocket

        helper = getattr(app.state, "ssh_helper", None)
        if helper is None:
            helper = SshHelperHost(settings)
            app.state.ssh_helper = helper
        try:
            # SSH 项目的桥也在这里跑：绑上用户名，ssh helper 的 spawn/退出日志才追得到。
            with bind_log_context(operator=ctx.operator.username):
                await bridge_terminal_websocket(
                    helper,
                    websocket,
                    ctx.operator,
                    host=host,
                    cwd=str(websocket.query_params.get("cwd") or ""),
                    cols=int(websocket.query_params.get("cols") or 80),
                    rows=int(websocket.query_params.get("rows") or 24),
                )
        except (SshHelperError, WebSocketDisconnect):
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/ssh-fs")
    async def ssh_fs(websocket: WebSocket) -> None:
        """Live file-tree watch + streaming search for SSH projects.

        The desktop has no SSH credentials of its own — the connection lives on
        the Server — so this multiplexed channel is how remote filesystem
        changes and search hits reach it. The operator comes from the auth
        context, so one operator can never observe another's events.
        """
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        from awb_node.tools.sshhelper import SshHelperError, SshHelperHost, bridge_ssh_fs_websocket

        helper = getattr(app.state, "ssh_helper", None)
        if helper is None:
            helper = SshHelperHost(settings)
            app.state.ssh_helper = helper
        try:
            with bind_log_context(operator=ctx.operator.username):
                await bridge_ssh_fs_websocket(helper, websocket, ctx.operator)
        except (SshHelperError, WebSocketDisconnect):
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/term")
    async def term(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        workspace = str(websocket.query_params.get("workspace") or "").strip()
        if not workspace:
            await websocket.accept()
            await websocket.send_json({"error": "workspace query required", "code": "bad_params"})
            await websocket.close(code=4400)
            return
        try:
            await term_host.bridge_websocket(
                websocket,
                ctx.operator,
                workspace=workspace,
                cols=int(websocket.query_params.get("cols") or 80),
                rows=int(websocket.query_params.get("rows") or 24),
            )
        except (TermError, WebSocketDisconnect):
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    def ops(method: str, params: dict[str, Any] | None = None) -> Any:
        try:
            return node_ops.dispatch(method, params)
        except NodeOpsError as e:
            status = 404 if e.code in {"not_found", "unknown_method"} else 400
            return JSONResponse(status_code=status, content={"error": str(e), "code": e.code})

    @app.get("/internal/admin/node/status")
    def node_status(request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        return ops("node_status")

    @app.get("/internal/admin/claude/status")
    def claude_status(request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        return ops("claude_status")

    @app.get("/internal/admin/codex/status")
    def codex_status(request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        return ops("codex_status")

    @app.get("/internal/admin/sessions")
    def sessions(
        request: Request,
        user_id: str | None = Query(default=None),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        return ops("session_list", {"user_id": user_id} if user_id else {})

    @app.post("/internal/admin/sessions/{session_id}/stop")
    def stop_session(session_id: str, request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        return ops("session_stop", {"session_id": session_id})

    @app.post("/internal/admin/orphans/reap")
    def reap(request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        return ops("orphan_reap")

    @app.get("/internal/admin/credential/status")
    def credential(request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        return ops("credential_status")

    @app.post("/internal/admin")
    def internal_admin(payload: RpcBody, request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        result = ops(payload.method, payload.params)
        return result if isinstance(result, JSONResponse) else {"result": result}

    # ── 账号跨节点迁移的大文件通道 ────────────────────────────────────────
    # 上面那条 /internal/admin 走 urllib + 一次性 JSON，塞不下 GB 级的账号归档。
    # 这里给归档的「取」与「收」各开一条流式路由，鉴权仍是节点 admin token。
    # 导出本身（user_data_export）和清理（user_data_export_cleanup）只回 JSON，
    # 继续走 /internal/admin。
    transfer_dir = Path(settings.data_dir) / "transfer"

    def _transfer_root() -> Path:
        transfer_dir.mkdir(parents=True, exist_ok=True)
        return transfer_dir.resolve()

    @app.get("/internal/admin/transfer/archive")
    def transfer_archive(
        request: Request,
        archive_path: str = Query(...),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        root = _transfer_root()
        try:
            target = Path(archive_path).resolve()
            target.relative_to(root)
        except (OSError, ValueError):
            return JSONResponse(
                status_code=400,
                content={"error": "archive outside transfer root", "code": "bad_params"},
            )
        if not target.is_file():
            return JSONResponse(
                status_code=404, content={"error": "archive not found", "code": "not_found"}
            )
        return FileResponse(target, media_type="application/gzip", filename=target.name)

    @app.post("/internal/admin/transfer/import")
    async def transfer_import(
        request: Request,
        user_id: str = Query(...),
        sha256: str | None = Query(default=None),
        source_root: str | None = Query(default=None),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        from awb_common.admin.operator_transfer import DEFAULT_MAX_BYTES

        root = _transfer_root()
        staged = root / f"upload-{uuid.uuid4().hex[:12]}.tar.gz"
        max_bytes = int(getattr(settings, "transfer_max_bytes", 0) or 0) or DEFAULT_MAX_BYTES
        total = 0
        try:
            with staged.open("wb") as handle:
                async for chunk in request.stream():
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > max_bytes:
                        return JSONResponse(
                            status_code=413,
                            content={
                                "error": f"uploaded archive too large (max {max_bytes} bytes)",
                                "code": "transfer_too_large",
                            },
                        )
                    handle.write(chunk)
            return ops(
                "user_data_import",
                {
                    "user_id": user_id,
                    "archive_path": str(staged),
                    "sha256": sha256,
                    "source_root": source_root,
                },
            )
        finally:
            try:
                staged.unlink()
            except OSError:
                pass

    return app
