from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import fs as fsmod
from . import quota as quota_mod
from .auth import AuthContext, auth_dependency, authenticate, extract_bearer
from .ccmgr import CcMgrError, CcMgrHost
from .config import Settings, load_settings
from .events import EventBus
from .gateway_proxy import start_from_env as start_gateway_proxy
from .isolation import harden_data_dir, set_gateway_proxy
from .process_registry import ProcessRegistry
from .rate_limit import RateLimiter
from .rpc import RpcError, RpcRouter
from .runtime_claude import TurnRuntime
from .store import Store
from .term import TermError, TermHost


def _upload_max_bytes() -> int:
    """Admin-configurable single-file upload cap; falls back to 500MB."""
    try:
        from . import platform_settings as platset

        return platset.upload_max_bytes()
    except Exception:  # noqa: BLE001 - settings not configured yet (tests/bootstrap)
        return 500 * 1024 * 1024


class RpcBody(BaseModel):
    method: str
    params: dict[str, Any] | None = Field(default=None)


class LoginBody(BaseModel):
    operator: str
    password: str


def create_app(settings: Settings) -> FastAPI:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    # Shared data dir must not be world-listable; profiles/sqlite stay 0600.
    harden_data_dir(settings)

    store = Store(settings.mysql_config(), settings.operators_root)
    # Platform engine auth (gateway | claude_subscription) — runtime switchable.
    from . import engine_auth
    from . import platform_settings as platset

    engine_auth.configure(store=store, data_dir=settings.data_dir)
    platset.configure(store=store, settings=settings)
    platset.apply_to_environ()
    platset.apply_live(settings=settings)

    # Gateway proxy: real ANTHROPIC_API_KEY stays in the supervisor; operator
    # children only see a dummy token + local proxy URL (export boundary).
    # Subscription mode does not start this proxy — Claude Code uses native OAuth.
    gateway_proxy = None
    if getattr(settings, "isolation_gateway_proxy", True):
        try:
            mode = engine_auth.get_mode()
        except Exception:  # noqa: BLE001
            mode = "gateway"
        if mode != engine_auth.MODE_SUBSCRIPTION:
            try:
                gateway_proxy = start_gateway_proxy(
                    bind_host=getattr(settings, "isolation_gateway_proxy_host", "127.0.0.1"),
                    bind_port=int(getattr(settings, "isolation_gateway_proxy_port", 0) or 0),
                )
            except Exception as e:  # pragma: no cover - bind/host dependent
                # Fail closed on the key: do not fall back to injecting the real key.
                import logging

                logging.getLogger("awb").error("gateway proxy failed to start: %s", e)
                gateway_proxy = None
        set_gateway_proxy(gateway_proxy)
    bus = EventBus()
    procs = ProcessRegistry()
    runtime = TurnRuntime(store, bus, process_registry=procs, settings=settings)
    ccmgr = CcMgrHost(settings)
    term_host = TermHost(settings, store)
    from .admin_service import AdminService

    admin_svc = AdminService(
        store,
        public_base_url=platset.public_base_url(),
        settings=settings,
        ccmgr=ccmgr,
        process_registry=procs,
    )
    from .client_release import ClientReleaseService

    client_releases = ClientReleaseService(
        store,
        settings.data_dir,
        max_upload_bytes=platset.upload_max_bytes(),
    )
    admin_svc.client_releases = client_releases
    limiter = RateLimiter(
        max_calls=platset.rate_limit_max(),
        window_sec=platset.rate_limit_window_sec(),
    )
    # 登录端点独立限流：爆破面比普通 RPC 小得多（每 IP 每分钟 10 次）。
    login_limiter = RateLimiter(max_calls=10, window_sec=60)
    admin_svc.limiter = limiter
    platset.apply_live(settings=settings, limiter=limiter, admin=admin_svc)
    try:
        repair = admin_svc.repair_duplicate_unix_uids()
        if repair.get("repaired") or repair.get("errors"):
            import logging

            logging.getLogger("awb").warning("unix uid repair: %s", repair)
        reconcile = admin_svc.reconcile_operator_unix_users()
        if not reconcile.get("ok") or reconcile.get("created"):
            import logging

            logging.getLogger("awb").info("unix user reconcile: %s", reconcile)
    except Exception as e:  # noqa: BLE001
        import logging

        logging.getLogger("awb").error("unix user reconcile failed: %s", e)
    router = RpcRouter(store, runtime, ccmgr=ccmgr, admin=admin_svc)

    app = FastAPI(title="Beatrice Server", version="0.1.0")
    app.state.settings = settings
    app.state.store = store
    app.state.admin_token = settings.admin_token
    app.state.rpc = router
    app.state.bus = bus
    app.state.runtime = runtime
    app.state.admin = admin_svc
    app.state.client_releases = client_releases
    app.state.limiter = limiter
    app.state.procs = procs
    app.state.ccmgr = ccmgr
    app.state.term = term_host
    app.state.gateway_proxy = gateway_proxy

    def _rate_key(request: Request, ctx: AuthContext) -> str:
        if ctx.kind == "admin":
            return "admin"
        if ctx.operator:
            return f"op:{ctx.operator.id}"
        # fallback: client host
        client = request.client.host if request.client else "anon"
        return f"ip:{client}"

    def _rate_allowed(request: Request, ctx: AuthContext) -> bool:
        return not settings.rate_limit_enabled or limiter.allow(_rate_key(request, ctx))

    def _download_disposition(filename: str) -> str:
        ascii_name = "".join(
            ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_"
            for ch in filename
        ) or "download"
        encoded = quote(filename, safe="")
        return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{encoded}'

    @app.on_event("startup")
    async def _startup() -> None:
        bus.bind_loop(asyncio.get_running_loop())

        async def _orphan_loop() -> None:
            while True:
                await asyncio.sleep(max(5.0, settings.orphan_reap_interval_sec))
                try:
                    procs.reap_orphans(max_age_sec=settings.orphan_max_age_sec)
                except Exception:  # pragma: no cover
                    pass

        asyncio.create_task(_orphan_loop())

    @app.on_event("shutdown")
    async def _shutdown() -> None:
        term_host.stop_all()
        ccmgr.stop_all()
        if gateway_proxy is not None:
            try:
                gateway_proxy.stop()
            except Exception:  # pragma: no cover
                pass
            set_gateway_proxy(None)

    @app.get("/health")
    def health() -> dict[str, Any]:
        gp = None
        if gateway_proxy is not None:
            gp = {
                "enabled": True,
                "listen": gateway_proxy.listen_url,
                "dummy_token": True,  # real key never exposed via health
            }
        else:
            gp = {"enabled": False}
        return {
            "status": "ok",
            "service": "awb-server",
            "alive_processes": len(procs.list_alive()),
            "ccmgr": ccmgr.status(),
            "gateway_proxy": gp,
        }

    @app.post("/rpc")
    async def rpc(
        request: Request,
        payload: RpcBody,
        ctx: AuthContext = Depends(auth_dependency),
    ) -> Any:
        if not _rate_allowed(request, ctx):
            return JSONResponse(
                status_code=429,
                content={"error": "rate limit exceeded", "code": "rate_limited"},
            )
        try:
            result = router.dispatch(ctx, payload.method, payload.params)
            return {"result": result}
        except HTTPException as e:
            raise
        except RpcError as e:
            status = e.http_status if e.http_status >= 400 else 400
            return JSONResponse(
                status_code=status,
                content={"error": e.message, "code": e.code},
            )
        except Exception as e:  # pragma: no cover
            return JSONResponse(
                status_code=500,
                content={"error": str(e), "code": "internal"},
            )

    @app.get("/whoami")
    def whoami_http(ctx: AuthContext = Depends(auth_dependency)) -> dict[str, Any]:
        return {"result": router.dispatch(ctx, "whoami", {})}

    @app.post("/fs/upload")
    async def fs_upload(
        request: Request,
        workspace: str = Form(...),
        path: str = Form(...),
        file: UploadFile = File(...),
        ctx: AuthContext = Depends(auth_dependency),
    ) -> Any:
        """Multipart upload into operator workspace relative path.

        Form fields:
          - workspace: workspace name
          - path: relative path under workspace (e.g. notes/a.pdf)
          - file: binary body
        """
        if not _rate_allowed(request, ctx):
            return JSONResponse(
                status_code=429,
                content={"error": "rate limit exceeded", "code": "rate_limited"},
            )
        try:
            # reuse RPC path resolution + auth
            root = router._workspace_root(ctx, {"workspace": workspace})
            rel = (path or "").replace("\\", "/").lstrip("/")
            if not rel or rel in (".", "/"):
                raise RpcError("path required (relative file path)", "bad_params")
            # stream into memory with cap (MVP; chunked later)
            chunks: list[bytes] = []
            total = 0
            upload_max = _upload_max_bytes()
            while True:
                piece = await file.read(1024 * 1024)
                if not piece:
                    break
                total += len(piece)
                if total > upload_max:
                    raise RpcError(
                        f"file too large (max {upload_max} bytes)",
                        "fs_too_large",
                        413,
                    )
                # L1: 工作区配额（个人沙箱总用量），累计超限直接断流。
                if ctx.operator is not None:
                    try:
                        quota_mod.ensure_can_write(ctx.operator, settings, delta=total)
                    except quota_mod.QuotaError as e:
                        raise RpcError(e.message, e.code, 413) from e
                chunks.append(piece)
            data = b"".join(chunks)
            # Import/upload runs as server root; chown so operator Claude can write cwd.
            uid = ctx.operator.unix_uid if ctx.operator else None
            gid = ctx.operator.unix_gid if ctx.operator else None
            result = fsmod.fs_write_bytes(
                root,
                rel,
                data,
                owner_uid=uid,
                owner_gid=gid,
                personal_root=ctx.operator.personal_root if ctx.operator else None,
            )
            if ctx.operator is not None:
                quota_mod.invalidate(ctx.operator.personal_root)
            # Also ensure workspace root itself is operator-owned (create_workspace
            # may have left it root:root before this fix).
            try:
                fsmod.chown_path_to_operator(root, uid=uid, gid=gid, mode=0o755)
            except Exception:
                pass
            return {"result": result}
        except RpcError as e:
            status = e.http_status if e.http_status >= 400 else 400
            return JSONResponse(
                status_code=status,
                content={"error": e.message, "code": e.code},
            )
        except fsmod.FsError as e:
            return JSONResponse(
                status_code=400,
                content={"error": e.message, "code": e.code},
            )
        except HTTPException:
            raise
        except Exception as e:  # pragma: no cover
            return JSONResponse(
                status_code=500,
                content={"error": str(e), "code": "internal"},
            )

    @app.get("/fs/download")
    def fs_download(
        request: Request,
        workspace: str = Query(...),
        path: str = Query(...),
        ctx: AuthContext = Depends(auth_dependency),
    ) -> Any:
        if not _rate_allowed(request, ctx):
            return JSONResponse(
                status_code=429,
                content={"error": "rate limit exceeded", "code": "rate_limited"},
            )
        try:
            root = router._workspace_root(ctx, {"workspace": workspace})
            if not path or path in (".", "/"):
                raise fsmod.FsError("path required (relative file path)", "fs_path_invalid")
            target = fsmod.resolve_under(root, path)
            if ctx.operator is not None:
                fsmod.assert_not_operator_state(target, ctx.operator.personal_root)
            if not target.exists():
                raise fsmod.FsError("path not found", "fs_not_found")
            if not target.is_file():
                raise fsmod.FsError("not a file", "fs_not_file")
            size = target.stat().st_size

            def iter_file(file_path: Path):
                with file_path.open("rb") as stream:
                    while chunk := stream.read(1024 * 1024):
                        yield chunk

            return StreamingResponse(
                iter_file(target),
                media_type="application/octet-stream",
                headers={
                    "Content-Length": str(size),
                    "Content-Disposition": _download_disposition(target.name),
                },
            )
        except RpcError as e:
            return JSONResponse(
                status_code=e.http_status if e.http_status >= 400 else 400,
                content={"error": e.message, "code": e.code},
            )
        except fsmod.FsError as e:
            return JSONResponse(
                status_code=404 if e.code == "fs_not_found" else 400,
                content={"error": e.message, "code": e.code},
            )

    def _release_error(error: Any) -> JSONResponse:
        return JSONResponse(
            status_code=error.status,
            content={"error": error.message, "code": error.code},
            headers={"Content-Range": "bytes */0"} if error.status == 416 else None,
        )

    @app.post("/admin/client-releases/assets")
    async def admin_client_release_asset_upload(
        version: str = Form(...),
        platform: str = Form(...),
        file: UploadFile = File(...),
        ctx: AuthContext = Depends(auth_dependency),
    ) -> Any:
        from .client_release import ClientReleaseError

        if ctx.kind != "admin":
            raise HTTPException(
                status_code=403,
                detail={"error": "admin token required", "code": "auth_admin_required"},
            )
        try:
            asset = await client_releases.upload(version, platform, file.filename, file)
            return {"result": asset}
        except ClientReleaseError as e:
            return _release_error(e)
        finally:
            await file.close()

    @app.get("/client-updates/manifest-{platform}.json")
    def client_release_manifest(platform: str, request: Request) -> Any:
        return _release_json(request, lambda: client_releases.manifest(platform))

    @app.get("/client-updates/notice/{platform}/index.json")
    def client_release_notice_index(platform: str, request: Request) -> Any:
        return _release_json(request, lambda: client_releases.notice_index(platform))

    @app.get("/client-updates/notice/{platform}/{version}.json")
    def client_release_notice(platform: str, version: str, request: Request) -> Any:
        return _release_json(request, lambda: client_releases.notice(platform, version))

    def _release_json(request: Request, loader: Any) -> Any:
        from .client_release import ClientReleaseError, json_etag

        try:
            payload = loader()
        except ClientReleaseError as e:
            return _release_error(e)
        etag = json_etag(payload)
        headers = {"ETag": etag, "Cache-Control": "public, max-age=60, must-revalidate"}
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        return JSONResponse(content=payload, headers=headers)

    @app.get("/client-updates/files/{path:path}")
    def client_release_file(path: str, request: Request) -> Any:
        from .client_release import (
            ClientReleaseError,
            content_type,
            file_etag,
            iter_file,
            parse_single_range,
        )

        try:
            target = client_releases.resolve_file(path)
            size = target.stat().st_size
            etag = file_etag(target)
            common = {
                "ETag": etag,
                "Accept-Ranges": "bytes",
                "Cache-Control": "public, max-age=31536000, immutable",
                "Content-Disposition": _download_disposition(target.name),
            }
            range_header = request.headers.get("range")
            if range_header and request.headers.get("if-range") not in (None, etag):
                range_header = None
            if not range_header:
                common["Content-Length"] = str(size)
                return StreamingResponse(
                    iter_file(target), media_type=content_type(target), headers=common
                )
            start, end = parse_single_range(range_header, size)
            common.update(
                {
                    "Content-Length": str(end - start + 1),
                    "Content-Range": f"bytes {start}-{end}/{size}",
                }
            )
            return StreamingResponse(
                iter_file(target, start, end),
                status_code=206,
                media_type=content_type(target),
                headers=common,
            )
        except ClientReleaseError as e:
            response = _release_error(e)
            if e.status == 416:
                try:
                    response.headers["Content-Range"] = f"bytes */{size}"
                except UnboundLocalError:
                    pass
            return response

    @app.get("/admin/processes")
    def admin_processes(ctx: AuthContext = Depends(auth_dependency)) -> dict[str, Any]:
        if ctx.kind != "admin":
            raise HTTPException(
                status_code=403,
                detail={"error": "admin token required", "code": "auth_admin_required"},
            )
        return {"processes": procs.list_alive()}

    @app.post("/admin/reap")
    def admin_reap(ctx: AuthContext = Depends(auth_dependency)) -> dict[str, Any]:
        if ctx.kind != "admin":
            raise HTTPException(
                status_code=403,
                detail={"error": "admin token required", "code": "auth_admin_required"},
            )
        reaped = procs.reap_orphans(max_age_sec=0)  # force all tracked alive
        # max_age_sec=0 reaps everything alive; use carefully
        return {"reaped": reaped}

    # --- account login (product path; replaces connection packs) ---
    @app.post("/auth/login")
    def auth_login(request: Request, body: LoginBody) -> dict[str, Any]:
        client = request.client.host if request.client else "anon"
        if settings.rate_limit_enabled and not login_limiter.allow(f"login:{client}"):
            raise HTTPException(
                status_code=429,
                detail={
                    "error": "too many login attempts, slow down",
                    "code": "login_rate_limited",
                },
            )
        op = store.verify_operator_password((body.operator or "").strip(), body.password or "")
        if op is None:
            raise HTTPException(
                status_code=401,
                detail={
                    "error": "invalid operator or password",
                    "code": "auth_invalid_credentials",
                },
            )
        tid, plain = store.issue_token((body.operator or "").strip(), label="login")
        return {
            "token_id": tid,
            "access_token": plain,
            "operator": op.name,
            "display_name": op.display_name,
        }

    @app.post("/auth/logout")
    def auth_logout(ctx: AuthContext = Depends(auth_dependency)) -> dict[str, Any]:
        # 吊销当前会话 token；token 缺失/已吊销也幂等返回 ok（本地照常清理）。
        if ctx.kind == "operator" and ctx.token_id:
            store.revoke_token(ctx.token_id)
        return {"ok": True}

    # --- Admin SPA (must not steal /admin/processes|/admin/reap) ---
    static_admin = Path(__file__).resolve().parent / "static" / "admin"
    if static_admin.is_dir():
        assets = static_admin / "assets"
        if assets.is_dir():
            app.mount(
                "/admin/assets",
                StaticFiles(directory=str(assets)),
                name="admin-assets",
            )

        @app.get("/admin")
        @app.get("/admin/")
        def admin_index() -> FileResponse:
            index = static_admin / "index.html"
            if not index.is_file():
                raise HTTPException(status_code=404, detail="admin ui not built")
            # index.html 不能缓存：它引用的 hashed 资产名每次构建都变，
            # 缓存旧 index 会指向旧 JS/CSS（部署后用户看到旧界面）。
            return FileResponse(
                index,
                headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
            )

        @app.get("/admin/{path:path}")
        def admin_spa(path: str) -> FileResponse:
            # reserved API paths already registered above
            if path in ("processes", "reap") or path.startswith("assets/"):
                raise HTTPException(status_code=404, detail="not found")
            candidate = (static_admin / path).resolve()
            try:
                candidate.relative_to(static_admin.resolve())
            except ValueError as e:
                raise HTTPException(status_code=404, detail="not found") from e
            if candidate.is_file():
                return FileResponse(candidate)
            index = static_admin / "index.html"
            if not index.is_file():
                raise HTTPException(status_code=404, detail="admin ui not built")
            return FileResponse(
                index,
                headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
            )
    else:
        @app.get("/admin")
        @app.get("/admin/")
        def admin_placeholder() -> HTMLResponse:
            return HTMLResponse(
                "<!doctype html><meta charset=utf-8><title>AWB Admin</title>"
                "<body style='font-family:system-ui;padding:2rem'>"
                "<h1>AWB Admin</h1>"
                "<p>Admin UI 尚未构建。API 可用：POST /rpc admin_*</p>"
                "<p>构建：<code>cd admin-ui && npm install && npm run build</code></p>"
                "</body>"
            )

    async def _sse_for_session(ctx: AuthContext, session_id: str) -> StreamingResponse:
        if ctx.kind != "operator" or ctx.operator is None:
            raise HTTPException(
                status_code=403,
                detail={"error": "operator token required", "code": "auth_operator_required"},
            )
        sess = store.get_session(ctx.operator, session_id)
        if not sess:
            raise HTTPException(
                status_code=404,
                detail={"error": "session not found", "code": "not_found"},
            )
        q = bus.subscribe(session_id, replay=True)

        async def gen():
            try:
                yield "event: ready\ndata: {}\n\n"
                while True:
                    try:
                        ev = await asyncio.wait_for(q.get(), timeout=25.0)
                        yield bus.sse_line(ev)
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
            finally:
                bus.unsubscribe(session_id, q)

        return StreamingResponse(gen(), media_type="text/event-stream")

    @app.get("/events")
    async def events_sse(
        session_id: str = Query(...),
        token: str | None = Query(default=None),
        authorization: str | None = Header(default=None),
    ) -> StreamingResponse:
        auth_header = authorization
        if not auth_header and token:
            auth_header = f"Bearer {token}"
        ctx = authenticate(store, settings.admin_token, auth_header)
        return await _sse_for_session(ctx, session_id)

    @app.get("/stream")
    async def stream_sse(
        session_id: str = Query(...),
        ctx: AuthContext = Depends(auth_dependency),
    ) -> StreamingResponse:
        return await _sse_for_session(ctx, session_id)

    @app.websocket("/cc-mgr")
    async def cc_mgr_ws(websocket: WebSocket) -> None:
        """WebSocket bridge to the operator's cc-mgr daemon.

        Desktop-side `RpcClient` connects here (instead of SSH `nc -U`) and talks
        the same NDJSON protocol to the cc-mgr daemon. Auth mirrors the SSE
        endpoints: `Authorization: Bearer <token>` header or `?token=` query.
        """
        authorization: str | None = websocket.headers.get("authorization")
        token_q = websocket.query_params.get("token")
        auth_header = authorization
        if not auth_header and token_q:
            auth_header = f"Bearer {token_q}"
        try:
            ctx = authenticate(store, settings.admin_token, auth_header)
        except HTTPException as e:
            await websocket.accept()
            await websocket.send_json({"error": "unauthorized", "code": "auth_required"})
            await websocket.close(code=4401)
            return
        if ctx.kind != "operator" or ctx.operator is None:
            await websocket.accept()
            await websocket.send_json({"error": "operator token required", "code": "auth_operator_required"})
            await websocket.close(code=4403)
            return
        # Circuit breaker (docs/隔离说明.md §9): degraded ⇒ no chat until
        # admin doctor passes and reactivates the operator.
        if (ctx.operator.lifecycle or "").strip().lower() == "isolation_degraded":
            await websocket.accept()
            await websocket.send_json(
                {
                    "error": "operator isolation degraded; run admin doctor to repair",
                    "code": "isolation_degraded",
                }
            )
            await websocket.close(code=4403)
            return
        try:
            await ccmgr.bridge_websocket(websocket, ctx.operator)
        except CcMgrError as e:
            import logging

            logging.getLogger("awb.ccmgr").error("cc-mgr bridge failed: %s", e)
            try:
                await websocket.send_json({"error": e.args[0] if e.args else str(e), "code": e.code})
                await websocket.close(code=4410)
            except Exception:
                pass
        except WebSocketDisconnect:
            pass
        except Exception:  # pragma: no cover
            try:
                await websocket.close(code=4411)
            except Exception:
                pass

    @app.websocket("/term")
    async def term_ws(websocket: WebSocket) -> None:
        """Interactive PTY shell for an operator workspace.

        Query: workspace (required), cols, rows.
        Auth: Authorization Bearer or ?token= (same as /cc-mgr).
        """
        authorization: str | None = websocket.headers.get("authorization")
        token_q = websocket.query_params.get("token")
        auth_header = authorization
        if not auth_header and token_q:
            auth_header = f"Bearer {token_q}"
        try:
            ctx = authenticate(store, settings.admin_token, auth_header)
        except HTTPException:
            await websocket.accept()
            await websocket.send_json({"error": "unauthorized", "code": "auth_required"})
            await websocket.close(code=4401)
            return
        if ctx.kind != "operator" or ctx.operator is None:
            await websocket.accept()
            await websocket.send_json(
                {"error": "operator token required", "code": "auth_operator_required"}
            )
            await websocket.close(code=4403)
            return
        if (ctx.operator.lifecycle or "").strip().lower() == "isolation_degraded":
            await websocket.accept()
            await websocket.send_json(
                {
                    "error": "operator isolation degraded; run admin doctor to repair",
                    "code": "isolation_degraded",
                }
            )
            await websocket.close(code=4403)
            return

        workspace = (websocket.query_params.get("workspace") or "").strip()
        if not workspace:
            await websocket.accept()
            await websocket.send_json(
                {"error": "workspace query required", "code": "bad_params"}
            )
            await websocket.close(code=4400)
            return
        try:
            cols = int(websocket.query_params.get("cols") or 80)
            rows = int(websocket.query_params.get("rows") or 24)
        except ValueError:
            cols, rows = 80, 24

        try:
            await term_host.bridge_websocket(
                websocket,
                ctx.operator,
                workspace=workspace,
                cols=cols,
                rows=rows,
            )
        except TermError as e:
            # open_session may fail before accept(); accept so client can read JSON.
            try:
                await websocket.accept()
            except Exception:
                pass
            try:
                await websocket.send_json(
                    {"error": e.args[0] if e.args else str(e), "code": e.code}
                )
                await websocket.close(code=4410)
            except Exception:
                pass
        except WebSocketDisconnect:
            pass
        except Exception:  # pragma: no cover
            try:
                await websocket.close(code=4411)
            except Exception:
                pass

    return app


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Beatrice Server")
    p.add_argument("--config", default=None, help="TOML config path")
    p.add_argument("--host", default=None)
    p.add_argument("--port", type=int, default=None)
    p.add_argument("--data-dir", default=None)
    p.add_argument("--admin-token", default=None)
    return p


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
    print(
        f"awb-server listening on http://{settings.host}:{settings.port} "
        f"data={settings.data_dir}",
        flush=True,
    )
    uvicorn.run(app, host=settings.host, port=settings.port, log_level="info")


if __name__ == "__main__":
    main()
