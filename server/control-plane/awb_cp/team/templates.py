"""第 31 项：团队模板（发布、模板库、预览、安装）。"""

from __future__ import annotations

from fastapi import APIRouter

from awb_cp.team.core import TeamContext


def register(router: APIRouter, ctx: TeamContext) -> None:
    return None
