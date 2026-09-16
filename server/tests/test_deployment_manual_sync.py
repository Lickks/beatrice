#!/usr/bin/env python3
"""生产部署手册与「实际发布内容」对账。

这个文件守的是两类不会让任何功能变红的缺陷。

**一类是手册与发布内容对不上**：改了 SQL / 拆了手册，但运维拿到的发布包里还是旧的
那份。历史上真实发生过——`deploy/production/sql/` 下陆续加了 5 个 ALTER，手册的表
结构清单还停在 CP schema v6 / Node v3，而代码常量已经是 9 和 5。功能测试全绿，DBA
照着手册做就会漏升级，最后在运行时报「列不存在」。这类漂移靠 review 抓不住，只能让
「脚本存在但手册没写」直接变成测试失败。

**另一类是手册写了运维拿不到的东西**：手册是给运维的，而运维手上只有发布包（两个
`images/*.tar`、`sql/`、`docs/` 三篇手册），没有源码仓、没有 git、没有 `CHANGELOG.md`。
曾经写过「读本版 CHANGELOG 确认有没有 ALTER」——运维根本没这个文件；也写过源码仓库
路径、内部模块名、我们的改造理由。运维照做会卡住，或读到一堆与其动作无关的信息。

不变量：

1. `deploy/production/sql/` 里每个脚本都必须在总览手册里出现。
2. 脚本名必须是发行版区间；每个角色的最新脚本终点 == 代码里的 SCHEMA_VERSION。
3. `docs/guides/` 下的每篇部署手册都必须在发布打包脚本的收录列表里。
4. 手册里不得出现运维拿不到的文件名或内部标识；落笔角度是「对现场的影响」。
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

# 运维拿不到、或不该在运维手册里出现的标识。每一条都得是「运维照做会卡住」或
# 「与运维动作无关」的东西，别把 DBA 真会用的词（如表名、SQL 语句）塞进来。
_DEV_ONLY_TOKENS = {
    "CHANGELOG": "CHANGELOG.md 不进发布包（发版说明明确禁止），运维没有这个文件",
    "源码仓库": "运维手上没有源码仓",
    "deploy/systemd": "该目录不进发布包，手册要自带文件全文",
    "AWB_LAB_HOST": "lab 专用变量，生产现场不设",
    ".env.lab": "lab 专用文件",
    "awb_cp": "服务端内部包名，运维用不上",
    "awb_node": "服务端内部包名，运维用不上",
    "awb_common": "服务端内部包名，运维用不上",
    "control_store.py": "内部源码路径",
    "runtime.config": "内部配置键",
}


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


def test_manuals_are_free_of_developer_only_references() -> None:
    """手册里不能出现运维拿不到的文件名 / 内部标识。

    最典型的一次：升级步骤让运维「读本版 CHANGELOG 确认有没有 ALTER」，而
    CHANGELOG.md 明确不进发布包。运维手上没有它，这一步直接卡住。同类还有源码仓库
    路径、服务端内部包名、lab 专用变量——都不属于运维能看到的范围。
    """
    hits: list[str] = []
    for path in sorted(_GUIDES_DIR.glob("部署手册-生产-*.md")):
        text = path.read_text(encoding="utf-8")
        hits += [
            f"{path.name} 出现 `{token}`：{why}"
            for token, why in _DEV_ONLY_TOKENS.items()
            if token in text
        ]
    assert not hits, "部署手册是给运维看的，不能引用运维拿不到的东西：\n" + "\n".join(hits)


def test_overview_describes_field_impact_not_our_changes() -> None:
    """表结构清单的落笔角度必须是「对现场的影响」，不是「我们改了什么」。

    列头写着「改了什么」，就会顺着写成改造叙事（「模型目录不再物化成登记表」这类），
    运维读了也不知道要不要备份、会不会丢数据。换成「对现场的影响」后，同一张表自然
    写出风险、备份和重配要求。
    """
    overview = _overview_text()
    assert overview.count("对现场的影响") >= 2, (
        "总览手册的 CP / Node 两张表结构清单都要用「对现场的影响」做列头"
    )
    assert "改了什么" not in overview, (
        "表结构清单不要用「改了什么」做列头——这个角度会写成改造叙事，"
        "换成「对现场的影响」（风险 / 备份 / 要不要重配）"
    )
