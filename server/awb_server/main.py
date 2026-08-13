from __future__ import annotations

import argparse
import asyncio
import sys
from typing import Any

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from . import fs as fsmod
from .audit import AuditLog
from .auth import AuthContext, auth_dependency, authenticate, extract_bearer
from .config import Settings, load_settings
from .events import EventBus
from .process_registry import ProcessRegistry
from .rate_limit import RateLimiter
from .rpc import RpcError, RpcRouter
from .runtime_claude import TurnRuntime
from .store import Store

# Soft cap for multipart upload (bytes). Larger files should be chunked later.
_MAX_UPLOAD_BYTES = 100 * 1024 * 1024


class RpcBody(BaseModel):
    method: str
    params: dict[str, Any] | None = Field(default=None)


def create_app(settings: Settings) -> FastAPI:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    store = Store(settings.sqlite_path, settings.operators_root)
    bus = EventBus()
    procs = ProcessRegistry()
    runtime = TurnRuntime(store, bus, process_registry=procs)
    router = RpcRouter(store, runtime)
    audit = AuditLog(settings.audit_path)
    limiter = RateLimiter(
        max_calls=settings.rate_limit_max,
        window_sec=settings.rate_limit_window_sec,
    )

    app = FastAPI(title="Agent Workbench Server", version="0.1.0")
    app.state.settings = settings
    app.state.store = store
    app.state.admin_token = settings.admin_token
    app.state.rpc = router
    app.state.bus = bus
    app.state.runtime = runtime
    app.state.audit = audit
    app.state.limiter = limiter
    app.state.procs = procs

    def _actor(ctx: AuthContext) -> str:
        if ctx.kind == "admin":
            return "admin"
        if ctx.operator:
            return ctx.operator.name
        return "unknown"

    def _rate_key(request: Request, ctx: AuthContext) -> str:
        if ctx.kind == "admin":
            return "admin"
        if ctx.operator:
            return f"op:{ctx.operator.id}"
        # fallback: client host
        client = request.client.host if request.client else "anon"
        return f"ip:{client}"

    @app.on_event("startup")
    async def _startup() -> None:
        bus.bind_loop(asyncio.get_running_loop())

        async def _orphan_loop() -> None:
            while True:
                await asyncio.sleep(max(5.0, settings.orphan_reap_interval_sec))
                try:
                    reaped = procs.reap_orphans(max_age_sec=settings.orphan_max_age_sec)
                    if reaped:
                        audit.write(
                            "orphan_reap",
                            actor="system",
                            detail={"count": len(reaped), "items": reaped},
                        )
                except Exception as e:  # pragma: no cover
                    audit.write(
                        "orphan_reap_error",
                        actor="system",
                        ok=False,
                        detail={"error": str(e)},
                    )

        asyncio.create_task(_orphan_loop())

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "awb-server",
            "alive_processes": len(procs.list_alive()),
        }

    @app.post("/rpc")
    async def rpc(
        request: Request,
        payload: RpcBody,
        ctx: AuthContext = Depends(auth_dependency),
    ) -> Any:
        key = _rate_key(request, ctx)
        if not limiter.allow(key):
            audit.write(
                "rate_limited",
                actor=_actor(ctx),
                method=payload.method,
                ok=False,
                code="rate_limited",
            )
            return JSONResponse(
                status_code=429,
                content={"error": "rate limit exceeded", "code": "rate_limited"},
            )
        try:
            result = router.dispatch(ctx, payload.method, payload.params)
            audit.write(
                "rpc",
                actor=_actor(ctx),
                method=payload.method,
                ok=True,
                detail={"params_keys": sorted((payload.params or {}).keys())},
            )
            return {"result": result}
        except HTTPException as e:
            code = None
            if isinstance(e.detail, dict):
                code = e.detail.get("code")
            audit.write(
                "rpc",
                actor=_actor(ctx),
                method=payload.method,
                ok=False,
                code=str(code) if code else f"http_{e.status_code}",
            )
            raise
        except RpcError as e:
            status = e.http_status if e.http_status >= 400 else 400
            audit.write(
                "rpc",
                actor=_actor(ctx),
                method=payload.method,
                ok=False,
                code=e.code,
            )
            return JSONResponse(
                status_code=status,
                content={"error": e.message, "code": e.code},
            )
        except Exception as e:  # pragma: no cover
            audit.write(
                "rpc",
                actor=_actor(ctx),
                method=payload.method,
                ok=False,
                code="internal",
                detail={"error": str(e)},
            )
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
        key = _rate_key(request, ctx)
        if not limiter.allow(key):
            audit.write(
                "rate_limited",
                actor=_actor(ctx),
                method="fs_upload",
                ok=False,
                code="rate_limited",
            )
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
            while True:
                piece = await file.read(1024 * 1024)
                if not piece:
                    break
                total += len(piece)
                if total > _MAX_UPLOAD_BYTES:
                    raise RpcError(
                        f"file too large (max {_MAX_UPLOAD_BYTES} bytes)",
                        "fs_too_large",
                        413,
                    )
                chunks.append(piece)
            data = b"".join(chunks)
            result = fsmod.fs_write_bytes(root, rel, data)
            audit.write(
                "fs_upload",
                actor=_actor(ctx),
                method="fs_upload",
                ok=True,
                detail={"workspace": workspace, "path": rel, "size": result.get("size")},
            )
            return {"result": result}
        except RpcError as e:
            status = e.http_status if e.http_status >= 400 else 400
            audit.write(
                "fs_upload",
                actor=_actor(ctx),
                method="fs_upload",
                ok=False,
                code=e.code,
            )
            return JSONResponse(
                status_code=status,
                content={"error": e.message, "code": e.code},
            )
        except fsmod.FsError as e:
            audit.write(
                "fs_upload",
                actor=_actor(ctx),
                method="fs_upload",
                ok=False,
                code=e.code,
            )
            return JSONResponse(
                status_code=400,
                content={"error": e.message, "code": e.code},
            )
        except HTTPException:
            raise
        except Exception as e:  # pragma: no cover
            audit.write(
                "fs_upload",
                actor=_actor(ctx),
                method="fs_upload",
                ok=False,
                code="internal",
                detail={"error": str(e)},
            )
            return JSONResponse(
                status_code=500,
                content={"error": str(e), "code": "internal"},
            )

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
        audit.write("admin_reap", actor="admin", detail={"count": len(reaped), "items": reaped})
        return {"reaped": reaped}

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

    return app


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Agent Workbench Server")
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
