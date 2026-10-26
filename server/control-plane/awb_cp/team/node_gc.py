"""第 28 项：节点 worktree 与产物回收要问控制面的任务状态（照抄 Multica gc-check）。"""

from __future__ import annotations

from fastapi import APIRouter

from awb_cp.team.core import TeamContext


def register(router: APIRouter, ctx: TeamContext) -> None:
    return None
