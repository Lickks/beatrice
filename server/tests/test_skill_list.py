"""Unit tests for operator personal + workspace Claude skill/command listing."""

from __future__ import annotations

from pathlib import Path

import pytest

import io
import json
import zipfile

from awb_server.workspace.fs import (
    FsError,
    ensure_claude_skill_dirs,
    install_claude_plugin_package,
    install_claude_skill,
    install_claude_skill_package,
    list_claude_plugins,
    list_claude_skills,
    list_personal_skill_dir,
    parse_plugin_manifest,
    read_personal_skill_file,
    set_claude_plugin_enabled,
    uninstall_claude_plugin,
    uninstall_claude_skill,
)


def _zip_bytes(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()


def _write_skill(root: Path, name: str, description: str) -> None:
    skill_dir = root / ".claude" / "skills" / name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n",
        encoding="utf-8",
    )


def test_list_claude_skills_default_user_scope(tmp_path: Path) -> None:
    home = tmp_path / "home"
    personal = tmp_path
    (personal / "home").mkdir()
    _write_skill(home, "personal-skill", "Personal skill for tests")
    commands = home / ".claude" / "commands"
    commands.mkdir(parents=True)
    (commands / "hello.md").write_text(
        "---\ndescription: Hello command\n---\n\nSay hi\n",
        encoding="utf-8",
    )

    res = list_claude_skills(
        None,
        personal_root=personal,
        home_dir=home,
    )
    names = {s["name"]: s for s in res["skills"]}
    assert res["default_scope"] == "user"
    assert "user" in res["scopes"]
    assert "personal-skill" in names
    assert names["personal-skill"]["scope"] == "user"
    assert names["personal-skill"]["source"] == "skill"
    assert "Personal skill" in (names["personal-skill"].get("description") or "")
    assert "hello" in names
    assert names["hello"]["scope"] == "user"
    assert names["hello"]["kind"] == "command"


def test_list_claude_skills_project_overrides_user(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)

    _write_skill(home, "shared", "From personal")
    _write_skill(ws, "shared", "From workspace")
    _write_skill(ws, "ws-only", "Workspace only")

    res = list_claude_skills(
        ws,
        personal_root=personal,
        home_dir=home,
        scopes=["user", "project"],
    )
    names = {s["name"]: s for s in res["skills"]}
    assert names["shared"]["scope"] == "project"
    assert "From workspace" in (names["shared"].get("description") or "")
    assert names["ws-only"]["scope"] == "project"


def test_list_claude_skills_user_only_ignores_workspace(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)
    _write_skill(home, "personal-only", "P")
    _write_skill(ws, "ws-hidden", "W")

    res = list_claude_skills(
        ws,
        personal_root=personal,
        home_dir=home,
        scopes=["user"],
    )
    names = {s["name"] for s in res["skills"]}
    assert "personal-only" in names
    assert "ws-hidden" not in names


def test_list_claude_skills_empty(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    res = list_claude_skills(None, personal_root=personal, home_dir=home)
    assert res["skills"] == []
    assert res["commands"] == []


def test_list_claude_skills_agents_layout(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    agents = home / ".agents" / "skills" / "agents-skill"
    agents.mkdir(parents=True)
    (agents / "SKILL.md").write_text(
        "---\ndescription: Agents layout skill\n---\n\nbody\n",
        encoding="utf-8",
    )
    res = list_claude_skills(None, personal_root=personal, home_dir=home)
    names = {s["name"]: s for s in res["skills"]}
    assert "agents-skill" in names
    assert names["agents-skill"]["scope"] == "user"


def test_install_claude_skill_defaults_to_user(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    body = "---\nname: demo-install\ndescription: Installed skill\n---\n\n# Demo\n"
    out = install_claude_skill(
        skill_md=body,
        personal_root=personal,
        home_dir=home,
    )
    assert out["installed"] is True
    assert out["scope"] == "user"
    assert out["name"] == "demo-install"
    dest = home / ".claude" / "skills" / "demo-install" / "SKILL.md"
    assert dest.is_file()
    assert "Installed skill" in dest.read_text(encoding="utf-8")

    listed = list_claude_skills(None, personal_root=personal, home_dir=home)
    assert any(s["name"] == "demo-install" for s in listed["skills"])


def test_install_claude_skill_rejects_duplicate(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    body = "---\nname: once\ndescription: d\n---\n\nx\n"
    install_claude_skill(skill_md=body, personal_root=personal, home_dir=home)
    with pytest.raises(FsError) as ei:
        install_claude_skill(skill_md=body, personal_root=personal, home_dir=home)
    assert ei.value.code == "skill_exists"


def test_install_claude_skill_project_scope(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)
    body = "---\nname: proj-skill\ndescription: Project install\n---\n\n# P\n"
    out = install_claude_skill(
        skill_md=body,
        personal_root=personal,
        home_dir=home,
        workspace_root=ws,
        scope="project",
    )
    assert out["scope"] == "project"
    dest = ws / ".claude" / "skills" / "proj-skill" / "SKILL.md"
    assert dest.is_file()


def test_ensure_claude_skill_dirs(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    out = ensure_claude_skill_dirs(personal_root=personal, home_dir=home)
    assert (home / ".claude" / "skills").is_dir()
    assert (home / ".claude" / "commands").is_dir()
    assert (home / ".claude" / "plugins").is_dir()
    assert out["home"].endswith("home")


def test_install_skill_package_and_uninstall(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "pack/SKILL.md": "---\nname: zip-skill\ndescription: From zip\n---\n\n# Z\n",
            "pack/helper.py": "print('ok')\n",
        }
    )
    out = install_claude_skill_package(
        archive=blob,
        personal_root=personal,
        home_dir=home,
    )
    assert out["name"] == "zip-skill"
    dest = home / ".claude" / "skills" / "zip-skill"
    assert (dest / "SKILL.md").is_file()
    assert (dest / "helper.py").is_file()
    listed = list_claude_skills(None, personal_root=personal, home_dir=home)
    assert any(s["name"] == "zip-skill" for s in listed["skills"])
    gone = uninstall_claude_skill(name="zip-skill", personal_root=personal, home_dir=home)
    assert gone["uninstalled"] is True
    assert not dest.exists()


def test_install_plugin_package_and_list(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "demo-plugin/.claude-plugin/plugin.json": json.dumps(
                {"name": "demo-plugin", "description": "Demo CC plugin"}
            ),
            "demo-plugin/hooks/x.sh": "echo hi\n",
        }
    )
    out = install_claude_plugin_package(
        archive=blob,
        personal_root=personal,
        home_dir=home,
    )
    assert out["name"] == "demo-plugin"
    dest = home / ".claude" / "plugins" / "demo-plugin"
    assert (dest / ".claude-plugin" / "plugin.json").is_file()
    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    names = {p["name"]: p for p in listed["plugins"]}
    assert "demo-plugin" in names
    assert names["demo-plugin"]["enabled"] is True
    assert listed["commands"] == []
    settings = json.loads((home / ".claude" / "settings.json").read_text(encoding="utf-8"))
    assert settings["enabledPlugins"]["demo-plugin"] is True
    uninstall_claude_plugin(name="demo-plugin", personal_root=personal, home_dir=home)
    assert not dest.exists()


def test_plugin_list_exports_commands_not_skills(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "demo-plugin"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / "skills" / "plugin-skill").mkdir(parents=True)
    (plugin / "commands").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "demo-plugin", "description": "Demo CC plugin"}),
        encoding="utf-8",
    )
    (plugin / "skills" / "plugin-skill" / "SKILL.md").write_text(
        "---\nname: plugin-skill\ndescription: From plugin\n---\n\n# P\n",
        encoding="utf-8",
    )
    (plugin / "commands" / "plugin-cmd.md").write_text(
        "---\ndescription: Plugin command\n---\n\nDo it\n",
        encoding="utf-8",
    )
    _write_skill(home, "personal-skill", "Stay on skill_list")

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    cmd_names = {c["name"]: c for c in listed["commands"]}
    assert "plugin-skill" in cmd_names
    assert "plugin-cmd" in cmd_names
    assert cmd_names["plugin-skill"]["source"] == "plugin"
    assert cmd_names["plugin-skill"]["plugin"] == "demo-plugin"
    assert cmd_names["plugin-cmd"]["kind"] == "command"
    assert "personal-skill" not in cmd_names
    # 面板显示裸名,运行时名带插件前缀 —— Claude 注册的就是 <plugin>:<name>
    assert cmd_names["plugin-skill"]["runtime_command_name"] == "demo-plugin:plugin-skill"
    assert cmd_names["plugin-cmd"]["runtime_command_name"] == "demo-plugin:plugin-cmd"

    skills = list_claude_skills(None, personal_root=personal, home_dir=home)
    skill_names = {s["name"] for s in skills["skills"]}
    assert "personal-skill" in skill_names
    assert "plugin-skill" not in skill_names
    assert "plugin-cmd" not in skill_names
    assert not (home / ".claude" / "skills" / "plugin-skill").exists()


def test_plugin_list_ignores_dirs_without_manifest(tmp_path: Path) -> None:
    """Claude 在 plugins/ 下建的运行时目录不是插件,列进来会被当 --plugin-dir 传出去。"""
    personal = tmp_path / "op"
    home = personal / "home"
    plugins = home / ".claude" / "plugins"
    for runtime_dir in ("data", "cache", "some-future-dir"):
        (plugins / runtime_dir / "whatever").mkdir(parents=True)
    real = plugins / "real-plugin" / ".claude-plugin"
    real.mkdir(parents=True)
    (real / "plugin.json").write_text(
        json.dumps({"name": "real-plugin", "description": "Real"}), encoding="utf-8"
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    assert [p["name"] for p in listed["plugins"]] == ["real-plugin"]


def test_uninstall_plugin_refuses_runtime_dir(tmp_path: Path) -> None:
    """卸载是删除操作:没有 plugin.json 的目录一律拒绝,别把 Claude 的 data/ 删了。"""
    personal = tmp_path / "op"
    home = personal / "home"
    runtime = home / ".claude" / "plugins" / "data" / "ponytail-inline"
    runtime.mkdir(parents=True)

    with pytest.raises(FsError) as ei:
        uninstall_claude_plugin(name="data", personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_name_invalid"
    assert runtime.is_dir()


def test_plugin_list_reads_ledger_and_skips_disabled(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    cache = home / ".claude" / "plugins" / "cache" / "ponytail" / "ponytail" / "4.9.0"
    (cache / "skills" / "review").mkdir(parents=True)
    (cache / ".claude-plugin").mkdir(parents=True)
    (cache / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "ponytail", "description": "Ponytail plugin"}),
        encoding="utf-8",
    )
    (cache / "skills" / "review" / "SKILL.md").write_text(
        "---\nname: review\ndescription: Review from ponytail\n---\n\n# R\n",
        encoding="utf-8",
    )
    (home / ".claude" / "plugins" / "installed_plugins.json").write_text(
        json.dumps(
            {
                "plugins": {
                    "ponytail@ponytail": {
                        "version": "4.9.0",
                        "installPath": str(cache),
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    (home / ".claude").mkdir(parents=True, exist_ok=True)
    (home / ".claude" / "settings.json").write_text(
        json.dumps({"enabledPlugins": {"ponytail@ponytail": True}}),
        encoding="utf-8",
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    names = {p["name"]: p for p in listed["plugins"]}
    assert "ponytail" in names
    assert names["ponytail"]["install"] == "ledger"
    assert names["ponytail"]["enabled"] is True
    assert {c["name"] for c in listed["commands"]} == {"review"}
    assert listed["commands"][0]["runtime_command_name"] == "ponytail:review"

    (home / ".claude" / "settings.json").write_text(
        json.dumps({"enabledPlugins": {"ponytail@ponytail": False}}),
        encoding="utf-8",
    )
    disabled = list_claude_plugins(personal_root=personal, home_dir=home)
    assert disabled["plugins"][0]["enabled"] is False
    assert disabled["commands"] == []
    assert not (home / ".claude" / "skills" / "review").exists()


def test_plugin_list_manifest_summary(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "demo-plugin"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps(
            {
                "name": "demo-plugin",
                "description": "Demo CC plugin",
                "version": "1.2.3",
                "tools": [{"name": "search"}, {"name": "browse"}],
                "hooks": {"PreToolUse": [], "PostToolUse": []},
            }
        ),
        encoding="utf-8",
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    item = listed["plugins"][0]
    assert item["version"] == "1.2.3"
    assert item["manifest_summary"]["tools"] == ["browse", "search"]
    assert item["manifest_summary"]["hooks"] == ["PostToolUse", "PreToolUse"]


def test_plugin_set_enabled_toggles_settings(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "demo-plugin"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "demo-plugin", "description": "Demo CC plugin"}),
        encoding="utf-8",
    )

    set_claude_plugin_enabled(
        name="demo-plugin",
        enabled=False,
        personal_root=personal,
        home_dir=home,
    )
    settings = json.loads((home / ".claude" / "settings.json").read_text(encoding="utf-8"))
    assert settings["enabledPlugins"]["demo-plugin"] is False
    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    assert listed["plugins"][0]["enabled"] is False

    set_claude_plugin_enabled(
        name="demo-plugin",
        enabled=True,
        personal_root=personal,
        home_dir=home,
    )
    settings = json.loads((home / ".claude" / "settings.json").read_text(encoding="utf-8"))
    assert settings["enabledPlugins"]["demo-plugin"] is True
    assert list_claude_plugins(personal_root=personal, home_dir=home)["plugins"][0]["enabled"] is True

    with pytest.raises(FsError) as exc:
        set_claude_plugin_enabled(
            name="missing-plugin",
            enabled=True,
            personal_root=personal,
            home_dir=home,
        )
    assert exc.value.code == "plugin_not_found"


def test_plugin_ledger_v2_array_and_personal_skill_wins(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    cache = home / ".claude" / "plugins" / "cache" / "ponytail" / "ponytail" / "4.9.0"
    (cache / "skills" / "ponytail").mkdir(parents=True)
    (cache / ".claude-plugin").mkdir(parents=True)
    (cache / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "ponytail", "description": "Ponytail plugin"}),
        encoding="utf-8",
    )
    (cache / "skills" / "ponytail" / "SKILL.md").write_text(
        "---\nname: ponytail\ndescription: From plugin\n---\n\n# Plugin\n",
        encoding="utf-8",
    )
    (home / ".claude" / "plugins" / "installed_plugins.json").write_text(
        json.dumps(
            {
                "version": 2,
                "plugins": {
                    "ponytail@ponytail": [
                        {
                            "scope": "user",
                            "installPath": str(cache),
                            "version": "4.9.0",
                        }
                    ]
                },
            }
        ),
        encoding="utf-8",
    )
    (home / ".claude").mkdir(parents=True, exist_ok=True)
    (home / ".claude" / "settings.json").write_text(
        json.dumps({"enabledPlugins": {"ponytail@ponytail": True}}),
        encoding="utf-8",
    )
    _write_skill(home, "keep-me", "Personal wins")

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    assert {c["name"] for c in listed["commands"]} == {"ponytail"}
    skills = list_claude_skills(None, personal_root=personal, home_dir=home)
    names = {s["name"]: s for s in skills["skills"]}
    assert "keep-me" in names
    assert "ponytail" not in names
    assert "Personal wins" in (names["keep-me"].get("description") or "")


def test_read_personal_skill_file_and_list(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    dest = home / ".claude" / "skills" / "grill-me"
    dest.mkdir(parents=True)
    (dest / "SKILL.md").write_text(
        "---\nname: grill-me\ndescription: Grill\n---\n\n# Body\n",
        encoding="utf-8",
    )
    (dest / "helper.py").write_text("print(1)\n", encoding="utf-8")
    listed = list_personal_skill_dir(
        str((dest).as_posix()),
        personal_root=personal,
        home_dir=home,
    )
    names = {e["name"] for e in listed["entries"]}
    assert names == {"SKILL.md", "helper.py"}
    body = read_personal_skill_file(
        str((dest / "SKILL.md").as_posix()),
        personal_root=personal,
        home_dir=home,
        strip_frontmatter=True,
    )
    assert "Grill" not in body["content"]
    assert "# Body" in body["content"]
    with pytest.raises(FsError) as ei:
        read_personal_skill_file("/etc/passwd", personal_root=personal, home_dir=home)
    assert ei.value.code in {"fs_path_escape", "skill_path_denied"}


def test_parse_plugin_manifest_requires_name_and_description() -> None:
    with pytest.raises(FsError) as ei:
        parse_plugin_manifest("{")
    assert ei.value.code == "plugin_manifest_invalid"
    with pytest.raises(FsError) as ei2:
        parse_plugin_manifest(json.dumps({"name": "demo-plugin"}))
    assert ei2.value.code == "plugin_manifest_invalid"


def test_install_plugin_rejects_name_mismatch(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "other/.claude-plugin/plugin.json": json.dumps(
                {"name": "demo-plugin", "description": "Demo"}
            )
        }
    )
    with pytest.raises(FsError) as ei:
        install_claude_plugin_package(archive=blob, personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_name_mismatch"


def test_install_skill_package_rejects_duplicate(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes({"SKILL.md": "---\nname: once\ndescription: d\n---\n\nx\n"})
    install_claude_skill_package(archive=blob, personal_root=personal, home_dir=home)
    with pytest.raises(FsError) as ei:
        install_claude_skill_package(archive=blob, personal_root=personal, home_dir=home)
    assert ei.value.code == "package_exists"
