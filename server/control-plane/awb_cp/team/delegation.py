"""第 27 项：委派失败回传协调者（照抄 Multica delegatedFailureRecovery*）。"""

from __future__ import annotations

from fastapi import APIRouter

from awb_cp.team.core import TeamContext


def register(router: APIRouter, ctx: TeamContext) -> None:
    return None
