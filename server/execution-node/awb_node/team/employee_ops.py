"""控制面调过来的数字员工管理操作（建设清单第 2 项）。

参数里的 ``user_id`` 是控制面 ``users.id``，由控制面鉴权后传来（节点管理票）：

- ``team_oneshot``：以这个用户的身份走 ``model_oneshot`` 的辅助模型（对话起标题、快捷操作，用量记在他名下）
- ``team_draft``：以这个用户的身份、用他在表单里选的模型走 ``model_oneshot`` 的 long_form（AI 起草数字员工配置）
- ``team_models``：这个用户按模型分组能用的模型目录（新建 / 编辑数字员工时选模型）
- ``team_quota``：这个用户本 5 小时窗口的 Beatrice 额度（只读，和 Solo 额度卡片同一个口径 ``token_quota.status``）
- ``team_ssh_host_list|add|update|remove|test``：以数字员工自己的身份读写它 ``~/.ssh/`` 下的主机清单。
  直接复用桌面「远程控制 · SSH」那套实现（``RpcRouter.ssh_host_*``），探测在它自己的沙箱里跑，
  ``hosts.json`` / 密钥落盘时按它的 UID/GID 收归
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

from awb_common.engine import VALID_ENGINES
from awb_common.node_ops import NodeOpsError
from awb_common.ownership import chown_path_to_operator
from awb_common.store.types import AuthContext

#: 起标题、快捷操作给到 model_oneshot 的上限
ONESHOT_MAX_TOKENS = 1024
#: 起草要一次回整份配置（指令可能上千字），走 long_form 的上限
DRAFT_MAX_TOKENS = 8192

_SSH_METHODS = ("list", "add", "update", "remove", "test")


def node_router(node_ops: Any) -> Any:
    """节点上的 ``RpcRouter``。数字员工不登录桌面，它的 SSH helper 只由团队管理操作拉起：
    没有现成的就自建一份挂在 ``node_ops.rpc_router``，各模块共用同一份（helper 的拉起锁在 router 里）。"""
    router = getattr(node_ops, "rpc_router", None)
    if router is None:
        from awb_node.rpc import RpcRouter

        router = RpcRouter(node_ops.store, ccmgr=node_ops.ccmgr, codex=node_ops.codex, settings=node_ops.settings)
        node_ops.rpc_router = router
    return router


def admin_handlers(node_ops: Any) -> dict[str, Callable[[dict[str, Any]], Any]]:
    def operator(params: dict[str, Any]) -> Any:
        if not str(params.get("user_id") or "").strip():
            raise NodeOpsError("user_id required", "bad_params")
        return node_ops._operator({"user_id": params["user_id"]})  # noqa: SLF001

    def engine_of(params: dict[str, Any]) -> str:
        engine = str(params.get("engine") or "").strip()
        if engine not in VALID_ENGINES:
            raise NodeOpsError(f"engine must be one of {VALID_ENGINES}", "bad_params")
        return engine

    def team_oneshot(params: dict[str, Any]) -> Any:
        from awb_node.model_oneshot import OneShotError, run_oneshot

        op = operator(params)
        try:
            return run_oneshot(
                node_ops.store,
                op,
                prompt=params.get("prompt"),
                max_tokens=ONESHOT_MAX_TOKENS,
                engine=engine_of(params),
            )
        except OneShotError as error:
            raise NodeOpsError(error.message, error.code) from error

    def team_draft(params: dict[str, Any]) -> Any:
        from awb_node.model_oneshot import OneShotError, run_oneshot

        model = str(params.get("model") or "").strip()
        if not model:
            raise NodeOpsError("model required", "bad_params")
        op = operator(params)
        try:
            return run_oneshot(
                node_ops.store,
                op,
                prompt=params.get("prompt"),
                model=model,
                max_tokens=DRAFT_MAX_TOKENS,
                engine=engine_of(params),
                long_form=True,
            )
        except OneShotError as error:
            raise NodeOpsError(error.message, error.code) from error

    def team_models(params: dict[str, Any]) -> Any:
        from awb_common.engine import models as modelsmod

        engine = engine_of(params)
        catalog = modelsmod.list_models(operator=operator(params), engine=engine)
        return {
            "engine": engine,
            "models": [
                {
                    "id": m["id"],
                    "display_name": m.get("display_name") or m.get("name") or m["id"],
                    "efforts": m.get("efforts") or [],
                    "default_effort": m.get("default_effort") or "",
                }
                for m in catalog.get("models") or []
            ],
            "default_model": catalog.get("default_model") or "",
            "error": catalog.get("error"),
        }

    def team_quota(params: dict[str, Any]) -> Any:
        from datetime import datetime

        from awb_common.quota import token as token_quota

        status = token_quota.status(operator(params), node_ops.store)
        window_start = status.get("windowStart")
        if isinstance(window_start, (int, float)):
            window_start = datetime.fromtimestamp(window_start, token_quota._TZ).isoformat(timespec="seconds")
        resets_at = status["resetsAt"]
        return {
            "limit": status["limit"],
            "used": status["used"],
            "utilization": status["utilization"],
            "window_start": window_start,
            # 这一段还没用过（没有活动窗口，订阅档也给不出）时为 None
            "resets_at": datetime.fromtimestamp(resets_at, token_quota._TZ).isoformat(timespec="seconds")  # noqa: SLF001
            if resets_at else None,
        }

    def ssh_handler(name: str) -> Callable[[dict[str, Any]], Any]:
        def handle(params: dict[str, Any]) -> Any:
            from awb_node.rpc import RpcError

            op = operator(params)
            ssh_dir = Path(op.personal_root).resolve() / "home" / ".ssh"
            if name != "list":
                # HOME 由 provision 建好并归它；还没建好就别替它建（会落成 root 的）
                if not ssh_dir.parent.is_dir():
                    raise NodeOpsError("employee home is not provisioned yet, retry shortly", "team_employee_unprovisioned")
                # ~/.ssh 缺了就补，并显式收归给它，后面 keys/、hosts.json 才不会挂在 root 的目录下
                ssh_dir.mkdir(exist_ok=True)
                chown_path_to_operator(ssh_dir, uid=op.unix_uid, gid=op.unix_gid, mode=0o700)
            rpc_params = {k: v for k, v in params.items() if k != "user_id"}
            try:
                return getattr(node_router(node_ops), f"ssh_host_{name}")(AuthContext(kind="operator", operator=op), rpc_params)
            except RpcError as error:
                raise NodeOpsError(error.message, error.code) from error

        return handle

    handlers: dict[str, Callable[[dict[str, Any]], Any]] = {
        "team_oneshot": team_oneshot,
        "team_draft": team_draft,
        "team_models": team_models,
        "team_quota": team_quota,
    }
    for name in _SSH_METHODS:
        handlers[f"team_ssh_host_{name}"] = ssh_handler(name)
    return handlers
