"""占位：由对应建设项实现（见 docs/plans/数字员工协作-契约.md）。"""

from __future__ import annotations

from fastapi import APIRouter

from awb_cp.team.core import TeamContext


def register(router: APIRouter, ctx: TeamContext) -> None:
    return None
