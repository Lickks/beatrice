"""第 26 项：数字员工配置改动记录。"""

from __future__ import annotations

from fastapi import APIRouter

from awb_cp.team.core import TeamContext


def register(router: APIRouter, ctx: TeamContext) -> None:
    return None
