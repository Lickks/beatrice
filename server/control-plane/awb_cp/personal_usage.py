"""个人历史跨节点读取；记账仍留在发生节点，不复制历史。"""
from __future__ import annotations

import logging
from typing import Any, Callable

from awb_common.node_tokens import NodeTokenError
from awb_cp.control_store import AuthenticationError, SessionRevokedError, UserDisabledError
from awb_cp.service import ControlPlaneError, call_nodes

log = logging.getLogger("awb.cp.personal-usage")
TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "total_tokens")


def authenticated_user(service: Any, token: str) -> dict[str, Any]:
    try:
        claims = service.signer.verifier.verify_user_token(token)
    except NodeTokenError as error:
        raise AuthenticationError(str(error)) from error
    user = service.store.get_user(str(claims["sub"]))
    if user is None or not user["active"]:
        raise UserDisabledError("session user is inactive")
    if int(user["session_epoch"]) != int(claims["session_epoch"]):
        raise SessionRevokedError("session was revoked")
    return user


def usage_history(service: Any, user: dict[str, Any], days: int,
                  fetch_history: Callable, fetch_sessions: Callable) -> dict[str, Any]:
    # 停用节点也可能保存历史。它不再接新任务，不等于它的历史应被隐藏。
    nodes = service.store.list_nodes()
    user_id = user["id"]
    models: dict[tuple, dict] = {}
    daily: dict[tuple, int] = {}
    tasks: dict[str, dict] = {}
    errors: dict[str, dict] = {}
    succeeded = 0

    def unavailable(node_id: str) -> None:
        errors[node_id] = {"node_id": node_id, "code": "history_unavailable"}

    fetched = call_nodes([n["id"] for n in nodes], lambda nid: fetch_history(nid, user_id, days))
    for node, (data, error) in zip(nodes, fetched):
        nid = node["id"]
        if error is not None or not isinstance(data, dict) or any(
            not isinstance(data.get(key), list) for key in ("daily_by_engine_model", "task_daily", "tasks")
        ):
            log.warning("personal history unavailable node=%s", nid)
            unavailable(nid)
            continue
        succeeded += 1
        for row in data["daily_by_engine_model"]:
            key = (row["day"], row["engine"], row["model"])
            acc = models.setdefault(key, {"day": key[0], "engine": key[1], "model": key[2],
                                          **{field: 0 for field in TOKEN_FIELDS}})
            for field in TOKEN_FIELDS:
                acc[field] += int(row.get(field) or 0)
        for row in data["task_daily"]:
            key = (row["day"], row["session_id"])
            daily[key] = daily.get(key, 0) + int(row["total_tokens"])
        for row in data["tasks"]:
            sid = row["session_id"]
            previous = tasks.get(sid)
            if previous is None or row["last_active_at"] > previous["last_active_at"]:
                tasks[sid] = dict(row)
    if not succeeded:
        raise ControlPlaneError("个人用量历史暂不可用，请稍后重试")

    # 会话跟随账号迁移，已清源节点上的历史只有 session_id；从当前节点补元数据。
    assignment = service.store.get_user_assignment(user_id)
    current = assignment["node_id"] if assignment else None
    ids = sorted(tasks)
    if ids and current and current not in errors:
        try:
            for offset in range(0, len(ids), 1000):
                for meta in fetch_sessions(current, user_id, ids[offset:offset + 1000]):
                    if meta["session_id"] in tasks:
                        task = tasks[meta["session_id"]]
                        for field in ("title", "resume_id"):
                            task[field] = meta.get(field) or task.get(field)
        except Exception:
            log.warning("personal history session metadata unavailable node=%s", current)
            unavailable(current)
    return {"days": days, "daily_by_engine_model": [models[k] for k in sorted(models)],
            "task_daily": [{"day": day, "session_id": sid, "total_tokens": value}
                           for (day, sid), value in sorted(daily.items())],
            "tasks": [tasks[sid] for sid in sorted(tasks)], "errors": list(errors.values())}
