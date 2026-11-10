"""管理端空间清理：C-32 ~ C-38。删除不进回收站，直接删。

只经 CP 的 `/rpc`（管理员 token）驱动清理；造文件、核对属主用 `docker exec` 进节点容器，
以账号自己的 uid 写，和用户在终端里写出来的一样。
"""

from __future__ import annotations

import shutil
import subprocess
import time
from typing import Any

import pytest

from lab import Cp, acc_name

pytestmark = pytest.mark.skipif(shutil.which("docker") is None, reason="要 docker exec 进节点容器造文件、核对，只在测试机上跑")

LOW_TMP = {"tmp_other": {"days": 3}}


def _account(cp: Cp, name: str) -> dict[str, Any]:
    return cp.must("admin_operator_get", {"name": name})


class Box:
    """某个账号在它归属节点容器里的个人目录。"""

    def __init__(self, cp: Cp, name: str) -> None:
        view = _account(cp, name)
        self.user_id = str(view["id"])
        self.container = "beatrice-" + str(view["home_node_id"]).replace("_", "-")
        self.root = f"/data/operators/{name}"
        self.uid = self.sh(f"stat -c %u {self.root}/home", as_root=True)

    def sh(self, script: str, *, as_root: bool = False) -> str:
        user = ["-u", "0"] if as_root else ["-u", self.uid]
        p = subprocess.run(["docker", "exec", *user, self.container, "sh", "-c", script], capture_output=True, text=True)
        assert p.returncode == 0, f"{script!r} 失败: {p.stderr}"
        return p.stdout.strip()

    def write(self, rel: str, content: str, *, days_old: int = 0) -> None:
        path = f"{self.root}/{rel}"
        stamp = f"touch -d '{days_old} days ago' '{path}'" if days_old else "true"
        self.sh(f"mkdir -p \"$(dirname '{path}')\" && printf %s '{content}' > '{path}' && {stamp}")

    def exists(self, rel: str) -> bool:
        return self.sh(f"[ -e '{self.root}/{rel}' ] && echo y || echo n", as_root=True) == "y"

    def read(self, rel: str) -> str:
        return self.sh(f"cat '{self.root}/{rel}'", as_root=True)

    def remove(self, rel: str) -> None:
        self.sh(f"rm -rf '{self.root}/{rel}'")


def _wait_order(cp: Cp, order_id: str, timeout: float = 120) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        order = cp.must("admin_space_order_get", {"order_id": order_id})
        if order["status"] not in ("pending", "running"):
            return order
        time.sleep(1)
    raise AssertionError(f"清理单 {order_id} {timeout} 秒没结束")


def _user_result(order: dict[str, Any], user_id: str) -> dict[str, Any]:
    return next(r for r in order["results"] if r["user_id"] == user_id)


@pytest.mark.case("C-34")
def test_only_selected_account_is_purged(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    acct.login()  # 首次登录把账号目录建出来
    other, me = Box(cp, acct.username), Box(cp, "marcus")
    rel_other, rel_me = f"home/tmp/{acc_name('t')}.txt", f"home/tmp/{acc_name('m')}.txt"
    try:
        other.write(rel_other, "acc-tmp", days_old=5)
        me.write(rel_me, "acc-me", days_old=5)
        order = cp.must("admin_space_clean", {"targets": [{"user_id": other.user_id, "items": LOW_TMP}]})
        done = _wait_order(cp, order["id"])
        assert done["status"] == "done", done
        assert rel_other in _user_result(done, other.user_id)["cleaned"]
        assert not other.exists(rel_other), "立即释放后文件还在"
        assert me.exists(rel_me), "没选中的 marcus 的文件被清掉了"
    finally:
        me.remove(rel_me)
