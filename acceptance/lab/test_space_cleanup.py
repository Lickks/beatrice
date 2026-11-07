"""管理端空间清理：C-32 ~ C-38。删除不进回收站，直接删。

只经 CP 的 `/rpc`（管理员 token）驱动清理；造文件、核对属主用 `docker exec` 进节点容器，
以账号自己的 uid 写，和用户在终端里写出来的一样。
"""

from __future__ import annotations

import shutil
import subprocess
import time
import uuid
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


def _node_sh(container: str, script: str) -> str:
    p = subprocess.run(["docker", "exec", "-u", "0", container, "sh", "-c", script], capture_output=True, text=True)
    assert p.returncode == 0, f"{script!r} 失败: {p.stderr}"
    return p.stdout.strip()


@pytest.mark.case("C-32")
def test_scan_then_clean_deletes(cp: Cp) -> None:
    box = Box(cp, "marcus")
    old, new = f"home/tmp/{acc_name('old')}.txt", f"home/tmp/{acc_name('new')}.txt"
    payload = "acc-" + uuid.uuid4().hex
    try:
        box.write(old, payload, days_old=5)
        box.write(new, "acc-fresh")

        scan = cp.must("admin_space_scan", {"user_ids": [box.user_id], "items": LOW_TMP}, timeout=180)
        item = scan["users"][0]["items"]["tmp_other"]
        assert old in item["paths"], "5 天前的临时文件没被列为可回收"
        assert new not in item["paths"], "刚写的临时文件被列为可回收"
        assert item["bytes"] >= len(payload)

        order = cp.must("admin_space_clean", {"targets": [{"user_id": box.user_id, "items": LOW_TMP}]})
        done = _wait_order(cp, order["id"])
        assert done["status"] == "done", done
        assert done["source"] == "manual"
        result = _user_result(done, box.user_id)
        assert old in result["cleaned"]
        assert done["freed_bytes"] >= len(payload)
        assert not box.exists(old), "清理后旧文件还在"
        assert box.exists(new), "刚写的临时文件被清掉了"
        assert not box.exists("home/.beatrice-trash"), "删除不该再进回收站"
    finally:
        box.remove(old)
        box.remove(new)


@pytest.mark.case("C-33")
def test_protected_and_invalid_paths_are_refused(cp: Cp) -> None:
    box = Box(cp, "marcus")
    home_dir = f"home/{acc_name('cfg')}"
    session_file = f"home/.xdt-server/v1/claude-home/projects/{acc_name('p')}/acc.jsonl"
    try:
        box.write(session_file, "acc-session")
        box.write(f"{home_dir}/.claude/acc.md", "acc-claude")
        box.write(f"{home_dir}/keep.txt", "acc-keep")
        # home 下藏着 .claude 的目录整个删会连带删到账号配置；home、workspaces 是容器目录
        protected = [session_file, "home/.xdt-server", "home", "workspaces", home_dir, f"{home_dir}/.claude"]
        order = cp.must("admin_space_clean", {"targets": [{"user_id": box.user_id, "paths": protected}]})
        done = _wait_order(cp, order["id"])
        skipped = {s["path"]: s["reason"] for s in _user_result(done, box.user_id)["skipped"]}
        for path in protected:
            assert skipped.get(path) == "space_path_protected", f"{path} 没被保护名单拦下: {skipped}"
        assert done["freed_bytes"] == 0
        for rel in (session_file, f"{home_dir}/.claude/acc.md", f"{home_dir}/keep.txt"):
            assert box.exists(rel), f"{rel} 被删了"

        for bad in ("home/../../etc/passwd", "/etc/passwd"):
            r = cp.admin("admin_space_clean", {"targets": [{"user_id": box.user_id, "paths": [bad]}]})
            assert r.code == "space_path_invalid", f"{bad}: {r.body!r:.300}"
    finally:
        box.remove(session_file.rsplit("/", 1)[0])
        box.remove(home_dir)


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


@pytest.mark.case("C-35")
def test_browse_account_and_node(cp: Cp) -> None:
    box = Box(cp, "marcus")
    rel = f"home/tmp/{acc_name('b')}.txt"
    box.write(rel, "acc-browse")  # 单跑这条时 tmp 也一定在
    try:
        listing = cp.must("admin_space_list", {"user_id": box.user_id, "path": "home"}, timeout=180)
    finally:
        box.remove(rel)
    entries = listing["entries"]
    sizes = [e["bytes"] for e in entries]
    assert sizes == sorted(sizes, reverse=True), "子项没按大小从大到小排"
    by_name = {e["name"]: e for e in entries}
    assert (by_name[".xdt-server"]["protected"], by_name[".xdt-server"]["tag"], by_name[".xdt-server"]["reason"]) == (True, "protected", "session")
    assert (by_name["tmp"]["tag"], by_name["tmp"]["protected"], by_name["tmp"]["reason"]) == ("tmp", False, None)
    top = {e["name"]: e for e in cp.must("admin_space_list", {"user_id": box.user_id, "path": ""}, timeout=180)["entries"]}
    assert top["home"]["reason"] == "root" and top["workspaces"]["reason"] == "root"
    ws = cp.must("admin_space_list", {"user_id": box.user_id, "path": "workspaces"}, timeout=180)["entries"]
    assert ws and all(e["tag"] == "workspace" and not e["protected"] for e in ws if e["type"] == "dir"), ws

    node_id = str(_account(cp, "marcus")["home_node_id"])
    top_node = {e["name"]: e for e in cp.must("admin_space_list", {"node_id": node_id, "path": ""}, timeout=180)["entries"]}
    for name in ("operators", "logs", "engine-runtimes"):
        assert top_node[name]["reason"] == "root", top_node[name]
    assert (top_node["codex-auth"]["protected"], top_node["codex-auth"]["reason"]) == (True, "node")
    ops = {e["name"]: e for e in cp.must("admin_space_list", {"node_id": node_id, "path": "operators"}, timeout=180)["entries"]}
    assert (ops["marcus"]["reason"], ops["marcus"]["account_id"]) == ("account", box.user_id)
    box.write(rel, "acc-browse")
    try:
        inside = {e["name"]: e for e in cp.must("admin_space_list", {"node_id": node_id, "path": "operators/marcus/home"}, timeout=180)["entries"]}
    finally:
        box.remove(rel)
    assert (inside["tmp"]["tag"], inside["tmp"]["path"]) == ("tmp", "operators/marcus/home/tmp")


@pytest.mark.case("C-37")
def test_empty_workspace(cp: Cp) -> None:
    box = Box(cp, "marcus")
    ws = f"workspaces/{acc_name('ws')}"
    try:
        box.write(f"{ws}/repo/.claude/acc.md", "acc-claude")
        box.write(f"{ws}/repo/code.py", "acc-code")
        box.write(f"{ws}/notes.md", "acc-notes")
        order = cp.must("admin_space_clean", {"targets": [{"user_id": box.user_id, "paths": [ws]}]})
        done = _wait_order(cp, order["id"])
        assert done["status"] == "done", done
        assert sorted(_user_result(done, box.user_id)["cleaned"]) == [f"{ws}/notes.md", f"{ws}/repo"]
        assert box.exists(ws), "工作区目录本身被删了"
        assert cp.must("admin_space_list", {"user_id": box.user_id, "path": ws})["entries"] == [], "工作区没清空"
    finally:
        box.remove(ws)


@pytest.mark.case("C-38")
def test_node_data_directory_clean(cp: Cp) -> None:
    box = Box(cp, "marcus")
    node_id, container = str(_account(cp, "marcus")["home_node_id"]), box.container
    current = _node_sh(container, "basename \"$(readlink -f /data/engine-runtimes/claude/current)\"")
    orphan, old_engine = f"operators/{acc_name('orphan')}", f"engine-runtimes/claude/versions/{acc_name('v')}"
    log, mine = f"logs/{acc_name('log')}.log", f"home/tmp/{acc_name('n')}.txt"
    try:
        _node_sh(container, f"mkdir -p /data/{orphan}/home /data/{old_engine}/bin && echo acc > /data/{orphan}/home/x"
                            f" && echo acc > /data/{old_engine}/bin/claude && echo acc > /data/{log}")
        box.write(mine, "acc-node")
        deletable = [orphan, old_engine, log, f"operators/marcus/{mine}"]
        refused = [f"engine-runtimes/claude/versions/{current}", "codex-auth", "operators/marcus"]
        order = cp.must("admin_space_clean", {"targets": [{"node_id": node_id, "paths": deletable + refused}]})
        done = _wait_order(cp, order["id"])
        result = done["results"][0]
        assert (result["node_id"], result["user_id"], result["status"]) == (node_id, None, "done"), result
        assert sorted(result["cleaned"]) == sorted(deletable), result
        assert {s["path"]: s["reason"] for s in result["skipped"]} == {p: "space_path_protected" for p in refused}
        for rel in (orphan, old_engine, log):
            assert _node_sh(container, f"[ -e /data/{rel} ] && echo y || echo n") == "n", f"{rel} 没删掉"
        assert not box.exists(mine), "marcus 目录下勾的文件没删掉"
        for rel in (f"engine-runtimes/claude/versions/{current}", "codex-auth"):
            assert _node_sh(container, f"[ -e /data/{rel} ] && echo y || echo n") == "y", f"{rel} 被删了"
        assert box.exists("home"), "marcus 的账号目录被删了"
    finally:
        _node_sh(container, f"rm -rf /data/{orphan} /data/{old_engine} /data/{log}")
        box.remove(mine)


@pytest.mark.case("C-36")
def test_rule_roundtrip_and_manual_run(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    acct.login()
    me, other = Box(cp, "marcus"), Box(cp, acct.username)
    rel_me, rel_other = f"home/tmp/{acc_name('r')}.txt", f"home/tmp/{acc_name('x')}.txt"
    before = cp.must("admin_space_rules_get")["rules"]
    rule = {
        "id": acc_name("rule"),
        "name": "acc 规则",
        "enabled": False,
        "trigger": {"kind": "daily", "hour": 3},
        "scope": {"user_ids": [me.user_id, other.user_id]},
        "exclude_user_ids": [other.user_id],
        "items": LOW_TMP,
    }
    order_id = ""
    try:
        me.write(rel_me, "acc-rule", days_old=5)
        other.write(rel_other, "acc-exempt", days_old=5)
        cp.must("admin_space_rules_set", {"rules": [*before, rule]})
        saved = next(r for r in cp.must("admin_space_rules_get")["rules"] if r["id"] == rule["id"])
        assert {k: saved[k] for k in rule} == rule

        order = cp.must("admin_space_rule_run", {"rule_id": rule["id"]})
        order_id = order["id"]
        done = _wait_order(cp, order_id)
        assert done["source"] == "rule" and done["rule_id"] == rule["id"]
        assert not me.exists(rel_me), "规则没清掉 marcus 的旧临时文件"
        assert other.exists(rel_other), "被豁免的账号的文件被清掉了"
        assert all(r["user_id"] != other.user_id for r in done["results"])
    finally:
        cp.must("admin_space_rules_set", {"rules": [r for r in cp.must("admin_space_rules_get")["rules"] if r["id"] != rule["id"]]})
        assert all(r["id"] != rule["id"] for r in cp.must("admin_space_rules_get")["rules"]), "删掉的规则还在"
        me.remove(rel_me)
