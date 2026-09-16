#!/usr/bin/env python3
"""生产部署手册与「实际发布内容」对账。

这个文件守的是一类不会让任何功能变红的缺陷：改了 SQL / 拆了手册，但运维拿到的
发布包里还是旧的那份。

历史上真实发生过一次——`deploy/production/sql/` 下陆续加了 5 个 ALTER，手册的
表结构清单还停在 CP schema v6 / Node v3，而代码常量已经是 9 和 5。功能测试全绿，
DBA 照着手册做就会漏升级，最后在运行时报「列不存在」。这类漂移靠 review 抓不住，
只能让「脚本存在但手册没写」直接变成测试失败。

三条不变量：

1. `deploy/production/sql/` 里每个 ALTER 都必须在总览手册里出现。
2. 手册声明的目标版本 == 代码里的 SCHEMA_VERSION 常量。
3. `docs/guides/` 下的每篇部署手册都必须在发布打包脚本的收录列表里。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.store.schema import SCHEMA_VERSION as NODE_SCHEMA_VERSION  # noqa: E402
from awb_cp.control_store import SCHEMA_VERSION as CP_SCHEMA_VERSION  # noqa: E402

_REPO_ROOT = _SERVER.parent
_SQL_DIR = _REPO_ROOT / "deploy" / "production" / "sql"
_GUIDES_DIR = _REPO_ROOT / "docs" / "guides"
_OVERVIEW = _GUIDES_DIR / "部署手册-生产总览.md"
_EXPORTER = _REPO_ROOT / "deploy" / "production" / "offline" / "export-release.sh"


def _overview_text() -> str:
    assert _OVERVIEW.is_file(), f"总览手册不存在：{_OVERVIEW}"
    return _OVERVIEW.read_text(encoding="utf-8")


def test_every_alter_script_is_listed_in_overview_manual() -> None:
    """ALTER 脚本加了就必须写进手册，否则 DBA 不会执行它。"""
    alters = sorted(_SQL_DIR.glob("alter-*.sql"))
    assert alters, "sql 目录下应有 ALTER 脚本"

    overview = _overview_text()
    missing = [path.name for path in alters if path.name not in overview]
    assert not missing, (
        "这些 ALTER 脚本没有出现在部署手册-生产总览.md 的表结构清单里："
        f"{missing}。新增表结构变更时必须同时补手册，否则运维升级时会漏跑。"
    )


def test_alter_scripts_are_named_by_release_interval() -> None:
    """脚本名必须是 `alter-<角色>-<上一发行版>-to-<本发行版>.sql`。

    早期脚本按 schema 版本号命名（`alter-control-v2-to-v3.sql`），看着像「一个 schema
    版本一份脚本」，实际发行版和 schema 版本不是一对一——同一个发行版里改几次表结构，
    就会攒出好几个只差一个 schema 版本的脚本，运维按发行版升级时不知道该跑哪几个。
    统一成发行版区间后，一个区间一份脚本，跑法唯一。
    """
    pattern = re.compile(r"^alter-(control|node)-\d+\.\d+\.\d+-to-\d+\.\d+\.\d+\.sql$")
    bad = [path.name for path in sorted(_SQL_DIR.glob("alter-*.sql")) if not pattern.match(path.name)]
    assert not bad, (
        f"这些脚本名不符合 `alter-<角色>-<上一发行版>-to-<本发行版>.sql`：{bad}。"
        "不要把 schema 版本号写进脚本名。"
    )


def test_release_interval_covers_every_schema_step() -> None:
    """每个角色的最新脚本终点必须正好等于代码的 schema 版本。

    区间脚本吃掉中间版本之后，唯一还能对账的就是「终点」：终点落后于代码常量说明
    有人改了表结构没配脚本，超前说明脚本写错了目标版本。
    """
    overview = _overview_text()
    for role, stem, component, expected in (
        ("Control Plane", "control", "control-plane", CP_SCHEMA_VERSION),
        ("Execution Node", "node", "execution-node", NODE_SCHEMA_VERSION),
    ):
        assert f"目标版本 **v{expected}**" in overview, (
            f"手册里 {role} 的目标版本与代码不一致，应为 v{expected}"
        )
        scripts = sorted(_SQL_DIR.glob(f"alter-{stem}-*.sql"))
        assert scripts, f"sql 目录下应有 {role} 的脚本"
        landed = max(_landed_schema_version(p, component) for p in scripts)
        assert landed == expected, (
            f"{role} 最新脚本落在 v{landed}，代码常量是 v{expected}：改了表结构就要配脚本"
        )


def _landed_schema_version(path: Path, component: str) -> int:
    """从 ALTER 末尾的 schema_meta INSERT 里读出它落在哪个版本。"""
    text = path.read_text(encoding="utf-8")
    match = re.search(
        rf"INSERT\s+INTO\s+schema_meta\s*\([^)]*\)\s*VALUES\s*\(\s*'{component}'\s*,\s*(\d+)",
        text,
        re.IGNORECASE,
    )
    assert match, f"{path.name} 没有写 schema_meta 版本（component={component}）"
    return int(match.group(1))


def test_init_schema_version_columns_reference_insert_not_literal() -> None:
    """init-schema 的列注释不写死版本号——写死就会随版本漂移。"""
    for name in ("init-schema-control.sql", "init-schema-node.sql"):
        text = (_SQL_DIR / name).read_text(encoding="utf-8")
        assert "取值见文件末尾的 INSERT" in text, (
            f"{name} 的 schema_meta.version 列注释应指向文件末尾的 INSERT，不要写死版本号"
        )
        assert not re.search(r"版本号，当前为 \d+", text), (
            f"{name} 又出现了写死的版本号注释，版本一升就会漂移"
        )


def test_every_deployment_manual_ships_in_release_package() -> None:
    """docs/guides 下的每篇部署手册都要进发布包，拆手册时最容易漏改这里。"""
    manuals = sorted(path.name for path in _GUIDES_DIR.glob("部署手册-生产-*.md"))
    assert manuals, "docs/guides 下应有部署手册"

    exporter = _EXPORTER.read_text(encoding="utf-8")
    missing = [name for name in manuals if name not in exporter]
    assert not missing, (
        f"这些手册没有进 export-release.sh 的收录列表：{missing}。"
        "运维拿到发布会缺文档。"
    )
