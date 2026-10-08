"""技能 / 插件：K-01、K-02、K-03、K-05 的快档部分。

只经 skill_* / plugin_* RPC，以及桌面 host_upload/host_download 用的
``/fs/operator/get``、``/fs/operator/put``（沙箱边界=容器，operator 能碰到的
路径都能读写，不限工作区）驱动；K-03 / K-05 借它在 operator HOME 里预先种出
"用户自己已经有的东西"，验证产品操作不动它，结束照原样收口。不 import 任何
产品代码。
"""

from __future__ import annotations

import io
import uuid
import zipfile
from pathlib import PurePosixPath
from urllib.parse import quote

import pytest

from lab import CP_URL, Node, acc_name, http


def _zip_with_manifest(folder: str, manifest_rel: str, name: str, description: str = "d") -> str:
    import base64

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{folder}/{manifest_rel}", '{"name": "%s", "description": "%s"}' % (name, description))
    return base64.b64encode(buf.getvalue()).decode()


def _multipart(fields: dict, file_field: str, filename: str, content: bytes) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    parts = []
    for key, value in fields.items():
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
        )
    parts.append(
        (
            f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; '
            f'filename="{filename}"\r\nContent-Type: application/octet-stream\r\n\r\n'
        ).encode()
    )
    parts.append(content)
    parts.append(f"\r\n--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def _operator_fs_get(me: Node, path: str) -> str:
    """读 operator 沙箱里任意一个绝对路径；不存在就当空文件（新种的场景常见）。"""
    r = http("GET", f"{me.url}/fs/operator/get?path={quote(path)}", token=me.token)
    if r.status != 200:
        return ""
    body = r.body
    return body.decode("utf-8") if isinstance(body, bytes) else str(body)


def _operator_fs_put(me: Node, path: str, content: str) -> None:
    body, ctype = _multipart({"path": path, "overwrite": "true"}, "file", "payload", content.encode("utf-8"))
    r = http("POST", f"{me.url}/fs/operator/put", data=body, headers={"Content-Type": ctype}, token=me.token)
    assert r.ok, f"operator_fs put 失败: {r.status} {r.body!r:.500}"


def _codex_home_from_plugin_path(install_result_path: str) -> PurePosixPath:
    """从 plugin_install_package(agent=codex) 的返回 path 反推 operator HOME。

    真实落点是 ``<home>/.codex/plugins/cache/<market>/<name>/local``，倒着数
    6 层就是 home——不猜约定，直接从产品这次调用的真实返回值推。
    """
    p = PurePosixPath(install_result_path)
    return p.parents[5]


def _operator_home(me: Node) -> PurePosixPath:
    """借一次轻量、不碰 codex daemon 的 skill_install/uninstall 反推 operator HOME。

    真实落点是 ``<home>/.agents/skills/<name>/SKILL.md``，倒着数 4 层就是 home。
    """
    probe_name = acc_name("homeprobe").replace("_", "-")
    installed = me.must(
        "skill_install", {"skill_md": f"---\nname: {probe_name}\n---\n\nprobe\n", "name": probe_name}
    )
    me.rpc("skill_uninstall", {"name": probe_name})
    return PurePosixPath(installed["path"]).parents[3]


@pytest.mark.case("K-01")
def test_skill_install_appears_in_list(me: Node) -> None:
    name = acc_name("skill").replace("_", "-")
    skill_md = f"---\nname: {name}\ndescription: acc 验收占位技能\n---\n\n# {name}\n"
    try:
        installed = me.must("skill_install", {"skill_md": skill_md, "name": name})
        assert installed["installed"] is True

        listing = me.must("skill_list", {"agent": "claude-code"})
        names = {e.get("name") for e in listing.get("entries") or listing.get("skills") or []}
        assert name in names, listing

        readback = me.must("skill_read", {"path": installed["path"]})
        assert name in (readback.get("content") or readback.get("text") or "")
    finally:
        me.rpc("skill_uninstall", {"name": name})


@pytest.mark.case("K-08")
def test_skill_toggle_reflected_in_both_engines(me: Node) -> None:
    """关掉一个技能 → 两个引擎的技能列表里都标为已关闭；重新打开 → 恢复为已开启。"""
    name = acc_name("skill").replace("_", "-")
    skill_md = f"---\nname: {name}\ndescription: acc 验收占位技能\n---\n\n# {name}\n"

    def states() -> dict[str, object]:
        out = {}
        for agent in ("claude-code", "codex"):
            row = next((s for s in me.must("skill_list", {"agent": agent})["skills"] if s["name"] == name), None)
            assert row is not None, f"{agent} 的 skill_list 里没有 {name}"
            out[agent] = row.get("enabled")
        return out

    me.must("skill_install", {"skill_md": skill_md, "name": name})
    try:
        assert states() == {"claude-code": True, "codex": True}
        me.must("skill_set_enabled", {"name": name, "enabled": False})
        assert states() == {"claude-code": False, "codex": False}
        me.must("skill_set_enabled", {"name": name, "enabled": True})
        assert states() == {"claude-code": True, "codex": True}
    finally:
        me.must("skill_uninstall", {"name": name})


@pytest.mark.case("K-02")
def test_skill_uninstall_removes_from_list_and_disk(me: Node) -> None:
    name = acc_name("skill").replace("_", "-")
    skill_md = f"---\nname: {name}\ndescription: acc 验收占位技能\n---\n\n# {name}\n"
    installed = me.must("skill_install", {"skill_md": skill_md, "name": name})

    r = me.must("skill_uninstall", {"name": name})
    assert r

    listing = me.must("skill_list", {"agent": "claude-code"})
    names = {e.get("name") for e in listing.get("entries") or listing.get("skills") or []}
    assert name not in names, listing

    gone = me.rpc("skill_read", {"path": installed["path"]})
    assert not gone.ok, "卸载后文件应该已经被删"


@pytest.mark.case("K-03")
def test_codex_plugin_install_preserves_user_written_config(me: Node) -> None:
    """先在 config.toml 里手写一段用户自己的配置 + 注释（经 /fs/operator/put，
    不是产品的插件/技能写入路径），再装一个 codex 插件，验证那一段原样还在，
    结束把文件精确复原（只有确实新建了才整份删掉，否则按原内容写回）。
    """
    name = acc_name("plgcfg").replace("_", "-")
    marker_table = f'acc-k03-{uuid.uuid4().hex[:8]}'
    marker_block = (
        f"\n# acc-k03 用户自定义配置示例，验证插件安装不会把它冲掉\n"
        f'[projects."{marker_table}"]\n'
        f'trust_level = "trusted"  # 用户自己写的注释\n'
    )

    home = _operator_home(me)
    config_path = str(home / ".xdt-server" / "v1" / "codex-home" / "config.toml")

    original = _operator_fs_get(me, config_path)
    seeded = (original.rstrip("\n") + "\n" + marker_block) if original.strip() else marker_block.lstrip("\n")
    _operator_fs_put(me, config_path, seeded)

    try:
        installed = me.must(
            "plugin_install_package",
            {"agent": "codex", "archive_base64": _zip_with_manifest(name, ".codex-plugin/plugin.json", name)},
        )
        assert installed["installed"] is True

        after_install = _operator_fs_get(me, config_path)
        assert marker_block.strip() in after_install, "装插件把用户手写的配置段冲掉了"

        me.must("plugin_uninstall", {"agent": "codex", "name": name})

        after_uninstall = _operator_fs_get(me, config_path)
        assert marker_block.strip() in after_uninstall, "卸插件把用户手写的配置段冲掉了"
    finally:
        me.rpc("plugin_uninstall", {"agent": "codex", "name": name})
        _operator_fs_put(me, config_path, original)
        restored = _operator_fs_get(me, config_path)
        assert restored == original, "config.toml 没能精确复原到用户改动前的样子"


@pytest.mark.case("K-05")
def test_plugin_uninstall_only_removes_the_chosen_marketplace(me: Node) -> None:
    """种出「同名插件来自两个市场」的真实状态：一份走正常的 zip 安装（落
    ``beatrice-local``），另一份直接把插件文件种进 ``cache/<自建市场>/<name>/``
    （等价于 AI 自己在会话里跑 ``codex plugin add`` 装出来的那种目录形状，
    ``codex_plugin_list`` 只按目录扫，不看是谁写进去的）。卸载其中一份，验证
    另一份还在，最后把两份都清掉。
    """
    name = acc_name("plgmk").replace("_", "-")
    fake_market = acc_name("market")

    real = me.must(
        "plugin_install_package",
        {"agent": "codex", "archive_base64": _zip_with_manifest(name, ".codex-plugin/plugin.json", name)},
    )
    home = _codex_home_from_plugin_path(real["path"])
    fake_manifest_path = str(home / ".codex" / "plugins" / "cache" / fake_market / name / "v1" / ".codex-plugin" / "plugin.json")
    _operator_fs_put(me, fake_manifest_path, '{"name": "%s", "description": "from another marketplace"}' % name)

    try:
        listing = me.must("plugin_list", {"agent": "codex"})
        matches = [p for p in listing["plugins"] if p["name"] == name]
        markets = {p.get("marketplace") for p in matches}
        assert "beatrice-local" in markets and fake_market in markets, (
            f"没能种出两个市场下的同名插件: {matches}"
        )

        me.must("plugin_uninstall", {"agent": "codex", "name": name, "marketplace": "beatrice-local"})

        listing2 = me.must("plugin_list", {"agent": "codex"})
        matches2 = [p for p in listing2["plugins"] if p["name"] == name]
        assert len(matches2) == 1 and matches2[0].get("marketplace") == fake_market, (
            f"卸载 beatrice-local 那份不该动到 {fake_market} 那份: {matches2}"
        )
    finally:
        me.rpc("plugin_uninstall", {"agent": "codex", "name": name, "marketplace": "beatrice-local"})
        me.rpc("plugin_uninstall", {"agent": "codex", "name": name, "marketplace": fake_market})
