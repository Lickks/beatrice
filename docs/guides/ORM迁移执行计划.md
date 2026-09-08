# 服务端数据库层迁移 SQLAlchemy 2.0 执行计划

**目标：** 把 Beatrice 服务端两个 store 从裸 pymysql 迁到 SQLAlchemy 2.0 全量 ORM，同时把控制面的调用路径收进 service 层、把节点 store 按聚合拆包。

**目标状态：** `pymysql` 只在建库那一处出现；两个 store 通过 declarative 模型和 Session 访问数据库；`InMemoryControlStore` 影子实现消失；`awb_cp/app.py` 不再直接调 store；`awb_common/store.py` 变成按聚合拆分的包。表结构一列不变。

**技术栈 / 上下文：** Python 3.11+ / FastAPI / MySQL 8 / SQLAlchemy 2.0（新增）。两个独立数据库：节点库（`AWB_MYSQL_DATABASE`）与控制面库（`AWB_CONTROL_MYSQL_DATABASE`）。**不使用 Alembic**，建表走 `metadata.create_all()`，现有 `schema_meta` 版本号 + 手写 ALTER 的迁移机制保留。

## 文档边界

本文档是执行地图；`/goal` 提示词是执行契约。本文档保留目标设计、任务拆分、对象/路径映射、分工和阶段；First action、Done when、Stop if、token budget 以 `/goal` 为准。

## 固定约束

- 禁止使用批量迁移脚本、AST 自动改写脚本或正则批量替换脚本。
- 禁止做兼容性操作，禁止写 fallback/default/unknown，禁止新旧双读、旧路径 re-export、双写或间接适配；必须直接修改真实实现路径或真实调用路径。
- 必须启用多个子 agent，按互不重叠的模块或目录并行处理，主 agent 负责合并、共享文件和最终一致性检查。
- 必须按计划一次性推进到最终验收，不要做一步就停下来确认；只有触发 `/goal` Stop if 才能停止。
- 全部 phase 完成后必须完整执行一遍「端到端走查」，不得以单测、typecheck、lint 或任何静态检查代替。
- 走查发现的问题自己持续修复到全部走查项通过，不停下来问、不记成遗留项交差；每修一次重跑受影响的走查项，触及公共层则重跑全部。

### 本任务专属硬约束

1. **表结构一列不改。** 不新增/删除/重命名任何表、列、索引、外键。本次只换数据访问层。
2. **不引入 Alembic。** 建表走 `metadata.create_all()`；已有的 8 个 `_migrate_*` 函数、控制面 `_init_schema` 里的 `if version < N` 分支、`schema_meta` 版本号机制全部原样保留，只把里面查 `information_schema` 的写法换成 SQLAlchemy `Inspector`。
3. **Session 每次调用现建，禁止挂到实例属性上。** `Store` / `ControlStore` 是进程内单例，FastAPI 的同步路由跑在线程池里，一个 Session 被多线程共用会静默串数据。`Engine` 可以挂 `self`，`Session` 不行。
4. **ORM 实例不出方法边界。** 每个 public 方法在 `with self._session()` 内部就把模型转成 dict / dataclass 再返回。初期**不声明 `relationship()`**——避免懒加载在 session 关闭后炸 `DetachedInstanceError`，也避免 `list_operators` 这类退化成 N+1。
5. **两个数据库两套元数据。** 节点用 `NodeBase`，控制面用 `ControlBase`，各自 `MetaData`、各自 `Engine`。`schema_meta` 和 `platform_settings` 两张同名表在两个库里是不同的表，禁止共用模型类。
6. **两个大聚合查询保持 `text()`。** `Store.operator_usage`（约 260 行）和 `Store.usage_overview`（约 234 行）是报表 SQL，改成 `session.execute(text(...))` 即可，不要翻译成 ORM 表达式。
7. **列类型一律用通用类型**（`String` / `Text` / `BigInteger` / `Integer` / `Boolean` / `JSON` / `Float`），否则 SQLite 建不出表、测试跑不起来。唯一例外是两处 `MEDIUMTEXT`，写成 `Text().with_variant(MEDIUMTEXT, "mysql")`。
8. **公开方法签名和返回结构不变。** 调用方（`rpc.py`、`admin_service.py`、`isolation.py`、`resources.py`、`awbctl.py` 等）除了 import 路径，一行都不该改。

## 目标结构

```
server/shared/awb_common/
  db.py                    新增：MysqlConfig + Engine/sessionmaker 工厂 + 建库（两个角色共用）
  credentials.py           新增：hash_password / verify_password_hash / new_initial_password
  store/                   由 store.py 拆成的包
    __init__.py            空文件，不做任何 re-export
    models.py              节点 7 张表的 declarative 模型 + NodeBase
    types.py               Operator / Workspace / AuthContext / UNCHANGED / new_id
    base.py                class Store(...Mixin) + __init__ + _session()
    schema.py              SchemaMixin：create_all + 8 个 _migrate_* + ping + wipe_all_tables
    operators.py           OperatorMixin
    workspaces.py          WorkspaceMixin
    sessions.py            SessionMixin
    usage.py               UsageMixin + USER_TURN_SOURCE / INTERNAL_ONESHOT_SOURCE / usage_note
    compliance.py          ComplianceMixin
    settings.py            PlatformSettingMixin + admin_stats + operator_counts

server/control-plane/awb_cp/
  app.py                   路由：只调 service，不出现任何 store 方法调用
  service.py               业务层：吸收 app.py 里搬过来的编排逻辑
  control_store.py         仓储（ORM），删掉 InMemoryControlStore 与 ControlStoreProtocol
  models.py                新增：控制面 10 张表的 declarative 模型 + ControlBase
```

节点 7 张表：`schema_meta` `operators` `workspaces` `sessions` `turns` `compliance_hits` `platform_settings`
控制面 10 张表：`schema_meta` `nodes` `models` `model_groups` `model_group_models` `users` `user_node_assignments` `node_credentials` `control_sessions` `platform_settings`

## 依赖规则

- `awb_common/db.py` 和 `awb_common/credentials.py` **不得** import `awb_common.store.*` 或 `awb_cp.*`。它们是最底层。
- `awb_cp/control_store.py` 只能从 `awb_common` 里拿 `db` 和 `credentials`，**不得** import `awb_common.store` 的任何东西。这是本次要消灭的一条脏依赖：现在 `control_store.py` 为了三个符号 import 了 2180 行的节点专用模块。
- `awb_cp/app.py` **不得**出现 `store.<方法>(` 或 `service.store.<方法>(`。数据访问一律经过 `service`。
- `awb_common/store/*.py` 各 mixin 之间不互相 import；共享的东西放 `types.py` 或 `base.py`。

## 命名规则

- 模型类用单数大驼峰，表名保持现有复数：`class Operator(NodeBase): __tablename__ = "operators"`。
- **模型类和现有 dataclass 重名要区分**：`store/types.py` 里已有 `Operator` / `Workspace` dataclass（对外返回类型）。模型类放 `store/models.py`，import 时用 `from awb_common.store import models as m`，写作 `m.Operator`，不要 `as OperatorRow` 这类别名。
- mixin 类名 `<聚合>Mixin`：`OperatorMixin` `WorkspaceMixin` `SessionMixin` `UsageMixin` `ComplianceMixin` `SchemaMixin` `PlatformSettingMixin`。
- service 层新增方法沿用 `awb_cp/service.py` 现有风格：关键字参数、抛 `ValidationError` / `NotFoundError` / `ConflictError`，不抛 `HTTPException`。

## 任务映射

### 符号搬迁（`from awb_common.store import X` 的 8 个符号）

| 当前 | 目标 | 说明 |
|---|---|---|
| `MysqlConfig` | `awb_common.db` | 两个角色共用，连同建库逻辑一起 |
| `hash_password` / `verify_password_hash` | `awb_common.credentials` | 控制面也用，不该从节点 store 里拿 |
| `Store` | `awb_common.store.base` | |
| `Operator` / `AuthContext` / `UNCHANGED` | `awb_common.store.types` | dataclass 与哨兵值 |
| `USER_TURN_SOURCE` / `INTERNAL_ONESHOT_SOURCE` | `awb_common.store.usage` | 用量来源常量 |

共 19 个文件 import 了 `awb_common.store`，全部直接改到新路径，`store/__init__.py` 保持空文件。

### 方法搬迁（`store.py` → 各 mixin）

| 目标模块 | 收哪些方法 |
|---|---|
| `schema.py` | `_init_schema` `_stamp_schema_version` `ping` `wipe_all_tables` `_drop_approvals_table` `_migrate_turns_text_columns` `_migrate_turns_usage_columns` `_migrate_workspace_quota_column` `_migrate_compliance_engine_column` `_migrate_operator_isolation_columns` `_migrate_operator_unix_uid_unique` `_drop_operator_control_plane_columns` `_drop_legacy_auth_tables` `ensure_unix_uid_unique_index` `drop_unix_uid_unique_index` |
| `operators.py` | `create_operator` `get_operator` `get_operator_by_name` `list_operators` `update_operator` `set_operator_model_group` `set_operator_active` `set_operator_lifecycle` `set_operator_os_binding` `delete_operator` `_row_operator` `used_unix_uids` `find_operators_by_unix_uid` `ensure_personal_root` |
| `workspaces.py` | `create_workspace` `list_workspaces` `list_workspaces_all` `get_workspace` `get_workspace_by_id` `delete_workspace` `clear_operator_workspaces` |
| `sessions.py` | `create_session` `get_session` `list_sessions` `list_sessions_all` `count_sessions_all` `update_session` `find_session_by_desktop_id` `clear_operator_sessions` |
| `usage.py` | `record_usage` `token_usage_since` `token_usage_since_all` `operator_usage` `usage_overview` `usage_note` `_token_total` |
| `compliance.py` | `record_compliance_hit` `compliance_overview` |
| `settings.py` | `get_platform_setting` `set_platform_setting` `delete_platform_setting` `admin_stats` `operator_counts` |

### 控制面调用收口（`app.py` 47 处 → `service.py`）

`app.py` 现在直接调 25 个不同的 store 方法，另有若干处走 `service.store.xxx()` 穿透 service。要搬的不只是调用，还有围着调用写的编排逻辑，典型四块：

| `app.py` 位置 | 现在做的事 | 搬去 service 后叫什么 |
|---|---|---|
| `_runtime_config()`（约 139-166） | 读 `runtime.config`，过滤非法字段后回写，缺失时用 env 兜底写初始值 | `ControlPlaneService.runtime_config()` / `.bootstrap_runtime_config()` |
| 节点配置同步（约 265-292） | 按上报的 revision / status 三分支写节点配置同步状态 | `.record_node_config_sync(...)` |
| `_nodes()`（约 376-395） | 拉全量用户按 `home_node_id` 聚合出每台节点的账号数 | `.list_nodes_with_user_counts()` |
| 配额页扇出（约 776-800） | 拉全量用户，按归属节点扇出取额度，逐台失败不影响其余 | `.quota_overview()` |

剩余调用按「一个路由一个 service 方法」搬。**不要造 25 个一行透传方法**——透传的那些说明该路由本来就只是取数，把取数连同它的入参校验、字段裁剪、错误映射一起搬进 service 才算收口。

## 子 Agent 并行计划

| 子 agent | Scope | 禁止触碰 | 主要任务 |
|---|---|---|---|
| `cp-orm` | `server/control-plane/awb_cp/control_store.py` `models.py`，以及 `tests/test_control_plane.py` `test_model_catalog_snapshot.py` `test_model_overrides.py` `test_control_store_mysql.py` | `app.py` `service.py` `server/shared/**` | 控制面 10 张表建模、`control_store.py` 换 ORM 内脏、删 `InMemoryControlStore` 与 `ControlStoreProtocol`、CP 测试改跑 SQLite 内存库 |
| `node-orm` | `server/shared/awb_common/store.py`（含后续拆包）、`tests/test_mysql_util.py` 及节点侧 store 相关用例 | `server/control-plane/**` `awb_common/db.py` `awb_common/credentials.py` | 节点 7 张表建模、`store.py` 换 ORM 内脏 |
| `cp-service` | `server/control-plane/awb_cp/app.py` `service.py`，以及 `tests/test_admin_ui_rpc_contract.py` | `control_store.py` `models.py` `server/shared/**` | 47 处直连收口进 service，搬四块编排逻辑 |
| `store-split` | `server/shared/awb_common/store/**` 与全部 19 个 import 方 | `server/control-plane/**` | `store.py` 拆包、19 个 import 方改路径 |

`cp-orm` 与 `node-orm` 在 Phase 3 并行；`cp-service` 与 `store-split` 在 Phase 4 并行。`awb_common/db.py`、`awb_common/credentials.py` 由主 agent 在 Phase 2 独立完成，任何子 agent 不得改动。

## 实施计划

计划按实施顺序切分，中间态未必可运行。每个 phase 标注结束时系统是否处于可运行态；标「否」的 phase 不挂任何依赖真环境的检查。

### Phase 1: 基线扫描

**阶段结束时可运行：** 是（只读）

- [ ] 记录当前行数：`wc -l server/shared/awb_common/store.py server/control-plane/awb_cp/{app,service,control_store}.py`
- [ ] 记录 `app.py` 直连 store 次数：`rg -c 'store\.[a-z_]+\(' server/control-plane/awb_cp/app.py`（基线 47）
- [ ] 记录 `execute(` 调用数：`rg -c 'execute\(' server/shared/awb_common/store.py server/control-plane/awb_cp/control_store.py`（基线合计 162）
- [ ] 记录 `awb_common.store` 的 import 方清单（基线 19 个文件）
- [ ] 导出当前 DDL 基线：分别对空库跑一次现有 `Store` / `ControlStore` 初始化，`mysqldump --no-data` 存成 `docs/guides/orm迁移/baseline-schema-{node,control}.sql`，作为 Phase 3 的对照物
- [ ] **跑一次测试基线并把结果写进本文档的「基线测试结果」节**：`cd server && python -m pytest -q --tb=no -rf`（远程无 MySQL，需 `--ignore` 掉依赖真库的用例文件；用哪几个由本次实际结果决定，不要照抄旧结论）。已知远程首跑耗时远超 10 秒且存在**先于本次改动就已失败**的用例，必须逐条记名，后续 phase 只对照这份清单判断是否引入回归
- [ ] 机械验证：上述数字与文件清单全部落到本文档「基线测试结果」节，且该节不含「待补」「TODO」字样

### Phase 2: 共享地基

**阶段结束时可运行：** 是

- [ ] 新建 `awb_common/db.py`：搬入 `MysqlConfig`、`_ensure_database`（保持裸连建库，engine 连不上不存在的库）、新增 `make_engine(cfg)` 与 `make_sessionmaker(engine)`
- [ ] 新建 `awb_common/credentials.py`：搬入 `hash_password` / `verify_password_hash` / `new_initial_password`
- [ ] 改 `config.py`、`control_store.py`、`auth.py` 等 import 方指向新路径；`store.py` 里对应定义删除，不留 re-export
- [ ] `requirements.txt` 加 `SQLAlchemy>=2.0,<3.0`
- [ ] 机械验证：`python -c "import awb_common.db, awb_common.credentials"` 退出 0
- [ ] 机械验证：`rg -n 'MysqlConfig|hash_password|verify_password_hash' server/shared/awb_common/store.py` 无输出
- [ ] 机械验证：pytest 结果与 Phase 1 基线逐条一致（失败项集合不变，不新增）

### Phase 3: 两个 store 换 ORM 内脏（`cp-orm` ∥ `node-orm`）

**阶段结束时可运行：** 是

- [ ] `cp-orm`：写 `awb_cp/models.py`（10 张表），`control_store.py` 全部方法改用 Session + `select()`；`ON DUPLICATE KEY UPDATE`（4 处）改 `mysql.insert().on_duplicate_key_update()`；`FOR UPDATE`（3 处）改 `.with_for_update()`；`information_schema` 探测（2 处）改 `inspect(engine)`
- [ ] `cp-orm`：删除 `InMemoryControlStore`（约 472 行）与 `ControlStoreProtocol`；`service.py` 的类型标注改成 `ControlStore`（**只改这一处标注和它的 import，其余 service 内容留给 Phase 4**）
- [ ] `cp-orm`：CP 测试改跑 SQLite 内存库；`test_control_store_mysql.py` 保留并明确它守的是方言（upsert / 行锁 / Inspector）
- [ ] `node-orm`：写节点侧模型（7 张表），`store.py` 全部方法改用 Session；`ON DUPLICATE KEY UPDATE`（2 处）、`information_schema` 探测（8 处）同上；`operator_usage` / `usage_overview` 保持 `text()`
- [ ] 机械验证：`rg -n 'pymysql' server/shared server/control-plane` 只在 `awb_common/db.py` 的建库路径命中
- [ ] 机械验证：`rg -n 'InMemoryControlStore|ControlStoreProtocol' server/` 无输出
- [ ] 机械验证：**DDL 一致性闸门**——用新模型在空库 `create_all` 后 `mysqldump --no-data`，与 Phase 1 的 `baseline-schema-{node,control}.sql` diff，列类型、可空性、默认值、索引名、外键名零差异
- [ ] 机械验证：pytest 结果对照 Phase 1 基线无新增失败，且此前因缺 MySQL 而必须 `--ignore` 的 CP 用例文件现在能在无 MySQL 环境下跑过

### Phase 4: 调用收口与拆包（`cp-service` ∥ `store-split`）

**阶段结束时可运行：** 是

- [ ] `cp-service`：47 处直连全部收进 `service.py`，含映射表列出的四块编排逻辑；`service.store.xxx()` 穿透写法一并消除
- [ ] `store-split`：`store.py` 拆成 `store/` 包（见目标结构），19 个 import 方直接改到真实模块路径，`store/__init__.py` 为空
- [ ] 机械验证：`rg -n 'store\.[a-z_]+\(' server/control-plane/awb_cp/app.py` 无输出
- [ ] 机械验证：`rg -n 'from awb_common\.store import' server/` 无输出（全部改成 `from awb_common.store.<模块> import`）
- [ ] 机械验证：`test -f server/shared/awb_common/store.py` 返回非 0（旧单文件已不存在）；`wc -l server/shared/awb_common/store/*.py` 每个文件 < 600 行
- [ ] 机械验证：`python -c "import awb_node.app, awb_cp.app"` 退出 0
- [ ] 机械验证：pytest 结果对照 Phase 1 基线无新增失败

### Phase 5: 端到端走查

**阶段结束时可运行：** 是

- [ ] 按下节剧本逐条执行，逐条记录实际观察到的现象
- [ ] 失败项自行修复并重验，直到 10 条全过

## 端到端走查

全部 phase 完成后执行一遍。这是唯一依赖真环境的验收——前面每个 phase 的机械验证都必须是秒级可跑、不依赖真环境的，这样 E2E 之前的每一道防线都不会因为环境问题失效。

**执行环境：** 用户本机 Windows（`D:\Document\项目管理系统\beatrice`），四个 Docker 容器：CP `8788`、执行节点 `8789`/`8790`、MySQL `3306`。远程改完先 `git push origin Beatrice`，本机 `git pull --ff-only origin Beatrice`，再 `docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d`。桌面开发版按 `CLAUDE.md`「起开发版」整条命令启动（`XDT_ISOLATED=1` + `AWB_PRODUCT_MODE=1` + 指向 `127.0.0.1:8788`），**绝不能杀 `Beatrice.exe`**。

远程不具备执行条件（无 docker、无 MySQL、无显示器），走查只能在本机做。本机不可达时按 `/goal` Stop if 停下报告，不得跳过。

| # | 走查项 | 操作路径 | 通过判据（可观察到的现象） |
|---|---|---|---|
| 1 | 空库冷启动建表 | 停容器，`DROP DATABASE` 两个库，`up --build -d` | 两个库自动重建；`SHOW CREATE TABLE` 逐张与 `baseline-schema-{node,control}.sql` 一致；`schema_meta` 里 node/control 两行版本号等于代码里的 `SCHEMA_VERSION` |
| 2 | 老库升级不丢数据 | 用 1.1.0 时期的库快照起容器 | 启动无异常；升级前后 `SELECT COUNT(*)` 在 `operators` `sessions` `turns` `users` `nodes` 五张表上数字不变；`schema_meta` 版本号推进到当前值 |
| 3 | 管理端账号管理 | 强刷 `http://127.0.0.1:8788/admin/`，登录后建一个新账号并分配到 `execution-node-a` | 用户列表出现该账号，归属列显示 node-a；`users` 与 `user_node_assignments` 各多一行；节点侧 `operators` 表出现同名 operator |
| 4 | 模型分组 CRUD 与绑定 | 管理端建一个模型分组，勾 2 个模型，绑到 #3 的账号 | 分组列表出现该组且模型数为 2；`model_groups` / `model_group_models` 行数相应增加；该账号的 `model_group_id` 非空 |
| 5 | 节点配置下发状态机 | 管理端改一次 runtime 配置，等节点心跳 | 节点详情页配置同步状态从 `pending` 变 `applied`；`nodes` 表 `applied_config_revision` 追平 `desired_config_revision`，`config_sync_error` 为 NULL。**这条专门验 Phase 4 搬进 service 的三分支逻辑** |
| 6 | Claude 会话出字并计费 | 桌面开发版登录 #3 账号，新建 AWB 会话，发一轮 | 客户端收到流式输出；`sessions` 新增一行且 `engine='claude'`；`turns` 新增一行且 token 字段非零 |
| 7 | Codex 会话出字并计费 | 同 #6，会话引擎切 Codex 再发一轮 | 同上，且 `turns` 那行 `engine='codex'`。**两个引擎都要验,只验 Claude 不算过** |
| 8 | SSH 项目会话 | 新建一个 `ssh://` 项目会话并发一轮 | 会话正常出字；`sessions` 新增一行，工作区落在 SSH scratch 工作区而不是本机路径。**`CLAUDE.md` 强制：SSH 项目也是 AWB 项目** |
| 9 | 用量页与配额页出数 | 管理端打开用量总览和配额页 | 用量页出现 #6 #7 两轮的记录，operator 列是 #3 建的账号名；配额页把两台节点的额度都列出来，停掉 node-b 后刷新，node-a 的数据仍然显示 |
| 10 | 并发不串数据 | 同一账号开两个会话同时发一轮 | 两个会话各自出字互不干扰；`turns` 精确新增 2 行，`session_id` 分属两个会话，没有串号或缺行。**这条专门验连接池 + 每次调用新建 Session** |

## 最终报告要求

| 模块 | 子 agent | 修改范围 | 关键变更 | 验证结果 | 遗留项及原因 |
|---|---|---|---|---|---|

「遗留项及原因」只放**范围外**的东西。端到端走查失败不得进这一栏——它必须修到通过。

另外报告必须给出这四个前后对比数字：`app.py` 直连 store 次数（47 → 0）、`pymysql` 命中文件数、删除的净行数（`InMemoryControlStore` 约 472 行）、`store/` 包各文件行数。

### 端到端走查结果

| # | 走查项 | 首次结果 | 修复 commit | 重验结果 |
|---|---|---|---|---|

## 基线测试结果

> Phase 1 实测，2026-09-08。远程工作区原本没有 MySQL，本次为了守住 DDL 一致性闸门，在
> 远程装了一份非 root 的 MySQL 8.0.28 独立实例（`~/mysql8`，数据目录 `~/mysqldata`，
> 监听 `127.0.0.1:3306`，账号 `awb/awbpass`）。它只服务本地验证，不进仓库、不进镜像。

### 规模基线

| 项 | 数值 |
|---|---|
| `server/shared/awb_common/store.py` | 2180 行 |
| `server/control-plane/awb_cp/control_store.py` | 1530 行 |
| `server/control-plane/awb_cp/app.py` | 1810 行 |
| `server/control-plane/awb_cp/service.py` | 424 行 |
| `app.py` 里 `store.<方法>(` | 47 处（分布在 46 行，25 个不同方法） |
| `app.py` 里 `service.store.` | 3 处 |
| `store.py` / `control_store.py` 的 `execute(` | 94 + 68 = 162 |
| import 了 `awb_common.store` 的文件 | 59 个（19 个 server 源码 + 37 个 `server/tests` + 2 个 `deploy/docker/*.sh` + 1 个 `scripts/smoke`） |

`app.py` 直连的 25 个方法及次数：`list_users` 6、`set_platform_setting` 5、`update_node` 4、
`get_user_assignment` 3、`model_override_map` 3、`get_platform_setting` 2、`list_user_projections` 2、
`get_user` 2、`get_model_group` 2、`list_model_groups` 2、`set_model_group_models` 2，其余
`ping` `get_user_by_username` `user_session_summary` `update_user` `revoke_user_control_sessions`
`delete_user` `sync_models` `list_model_registry` `create_model_group` `update_model_group`
`delete_model_group` `set_user_model_group` `set_model_attributes` `clear_model_attributes` 各 1。

### 需要搬家的导出符号

| 符号 | 目标模块 |
|---|---|
| `MysqlConfig` | `awb_common.db` |
| `hash_password` `verify_password_hash` `new_initial_password` | `awb_common.credentials` |
| `Store` | `awb_common.store.base` |
| `Operator` `Workspace` `AuthContext` `UNCHANGED` `new_id` | `awb_common.store.types` |
| `USER_TURN_SOURCE` `INTERNAL_ONESHOT_SOURCE` `USER_TURN_NOTE_LIKE` `_USER_TURNS_ONLY` `usage_note` | `awb_common.store.usage` |
| `SCHEMA_VERSION` | `awb_common.store.schema` |

### DDL 基线

`docs/guides/orm迁移/baseline-schema-node.sql`（118 行）与
`docs/guides/orm迁移/baseline-schema-control.sql`（144 行）：分别在空库
`ddlgate_node` / `ddlgate_control` 上跑一次现有 `Store` / `ControlStore` 初始化，再
`mysqldump --no-data --skip-dump-date --skip-add-drop-table --compact --skip-comments`。

### 测试基线

两组都跑 `cd server && python -m pytest -q --tb=no -rf`，区别只是有没有 MySQL。

**有 MySQL（全量，判回归以这组为准）：`11 failed, 808 passed, 1 skipped, 33 subtests passed in 152.46s`**

11 条失败全部在 `tests/test_server_download.py::DownloadTests`，全部是同一个环境原因——
容器里 `bwrap` 建不了命名空间（`bwrap: Can't mount proc on /newroot/proc: Operation not
permitted`），节点启动沙箱自检失败，与数据库层无关：

```
test_binary_large_empty_and_safe_disposition
test_disabled_limit_preserves_auth_and_revocation
test_download_rejects_directory_traversal_and_other_workspace
test_execution_node_excludes_global_routes_and_admin_rpc
test_fs_list_returns_entries
test_internal_admin_accepts_local_credential_and_node_admin_token
test_internal_admin_delegates_full_node_and_user_contract
test_internal_admin_rejects_unknown_method_with_http_contract
test_internal_admin_settings_contract_uses_admin_service_semantics
test_session_and_process_lists_filter_by_user_id
test_user_provision_rebinds_missing_unix_user
```

**无 MySQL（下列 8 个文件 `--ignore`）：`759 passed, 1 skipped, 24 subtests passed in 11.10s`，零失败**

`test_admin_isolation.py` `test_control_store_mysql.py` `test_fs_rename.py` `test_mysql_util.py`
`test_resume_and_compact.py` `test_server_download.py` `test_workspace_delete.py`
`test_workspace_exec.py`。不 `--ignore` 直接整跑的话，这 8 个文件每个都会在
`wait_mysql` 的 90 秒重试窗口里空转，全量要跑几十分钟才收敛。

迁移后这两组数字都必须一字不差地复现（`test_server_download.py` 的 11 条环境失败照旧）。
