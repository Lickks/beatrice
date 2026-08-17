"""Built-in Claude skills seeded into every operator HOME.

These must land automatically on new accounts and existing ones. Formal
environments must not require a manual skill install for /issue.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from . import fs as fsmod
from .store import Operator

log = logging.getLogger("awb.builtin_skills")

FEEDBACK_SKILL_NAME = "beatrice-feedback"

FEEDBACK_SKILL_MD = """---
name: beatrice-feedback
description: Submit Beatrice product feedback to the company GitLab main repo via beatrice_helper. Use when the user runs /issue or asks to file a bug or feature request.
---

# Beatrice 反馈

用户要给 Beatrice 提 bug 或功能建议时用这个 Skill。提交通道是 MCP 服务器 `beatrice_helper` 的 `submit_feedback`。不要去找 cindy_helper、GitHub、或让用户配置本机 MCP。

## 流程

1. 先问清楚再提交。缺什么问什么，已回答的不要再问。
   - Bug：现象、复现步骤、期望、实际、频率、已尝试的方法
   - 功能：使用场景、当前痛点、期望结果
2. 信息够了，调用 `beatrice_helper` 的 `submit_feedback`。类型只能是 `bug` 或 `feature`。
3. 系统会弹出确认卡。用户确认后才会真正提交。不要自己调 GitLab API。
4. 不需要 GitLab 账号。作者是官方 Bot，操作员身份由系统盖在 issue 上。
5. 成功后只告诉用户编号。失败就如实说原因，不要换参数自动重试。

## 禁止

- 不要检索或配置 cindy_helper
- 不要说「请先连接 MCP」
- 不要往正文里塞密码、令牌、邮箱、个人路径
"""


def seed_operator_builtin_skills(op: Operator) -> dict[str, Any]:
    """Idempotently install built-in skills into the operator personal HOME."""
    personal = Path(op.personal_root).expanduser().resolve()
    home = Path(op.home_dir).expanduser().resolve() if op.home_dir else personal / "home"
    try:
        fsmod.ensure_claude_skill_dirs(
            personal_root=personal,
            home_dir=home,
            owner_uid=op.unix_uid,
            owner_gid=op.unix_gid,
        )
        installed = fsmod.install_claude_skill(
            name=FEEDBACK_SKILL_NAME,
            skill_md=FEEDBACK_SKILL_MD,
            personal_root=personal,
            home_dir=home,
            scope="user",
            overwrite=True,
            owner_uid=op.unix_uid,
            owner_gid=op.unix_gid,
        )
        return {"ok": True, "skill": FEEDBACK_SKILL_NAME, "installed": installed}
    except Exception as e:  # noqa: BLE001
        log.warning("seed builtin skills failed for %s: %s", op.name, e)
        return {"ok": False, "skill": FEEDBACK_SKILL_NAME, "error": str(e)}
