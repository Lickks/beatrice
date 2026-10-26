"""第 24 项：运行成功结束后检查「下一步谁推」（主 agent）。"""

from __future__ import annotations

from fastapi import APIRouter

from awb_cp.team.core import TeamContext


def register(router: APIRouter, ctx: TeamContext) -> None:
    return None
