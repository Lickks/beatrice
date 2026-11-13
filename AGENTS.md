# Agent Workbench (Beatrice + AWB) — 工作区约定

产品名 **Beatrice**，对用户一律这么称呼。`client/` 是上游 Cindy 桌面的 fork，路径和包名里的 Cindy 是工程标识。协作方式、提交规范、机器形态见全局 `~/.claude/CLAUDE.md`。

## Beatrice 已上线

有真实用户在用，下面这些按「线上有人」处理：

- schema 变更、本地 SQLite migration 必须自带旧数据迁移
- 插件、凭证、登录态、偏好：升级后用户什么都不做也照旧可用
- 客户端发版后强制升级，控制面和执行节点同版本一起升级；device-link 两端版本可能不同
- 不写新旧版本兼容逻辑：改接口、字段、协议时客户端和 Server 一起改，不留旧端点、旧字段、参数别名，缺参数直接报错不兜底默认值，不探测对端版本退回旧路径，不做滚动升级期的键名翻译。例外只有 device-link 对端和上面两条用户数据迁移
- 有疑虑的破坏性改动先问

## 仓库地图

| 路径 | 职责 |
|---|---|
| `client/` | 桌面 Electron monorepo；`apps/desktop/` 是主工程（AWB 接线、产品模式、登录） |
| `server/control-plane/` | 控制面：`frontend/` Admin Web（build 产物进 `awb_cp/static/admin`）+ `docs-site/` 用户使用文档（VitePress，镜像构建时产物进 `awb_cp/static/help`，CP 在 `/help/` 托管）+ `awb_cp/` |
| `server/execution-node/` | 执行节点 `awb_node/` |
| `server/shared/awb_common/` | 两个角色共用的地基 |
| `server/tests/` | Server 全部 Python 用例 |
| `deploy/` | lab Compose、生产 Dockerfile / 发版脚本 / SQL、宿主 AppArmor 守护 unit |
| `docs/guides/` | 给 AI 读的规范、现状与内部手册 |
| `docs/ops/` | 部署手册，随发布包发给运维，按运维视角写 |
| `docs/plans/` | 在办方案，做完即删 |
| `docs/release/`、`CHANGELOG.md` | 发版说明、公告、每版产物对账 |
| `docs/adr/` | 架构决策记录 |
| `scripts/smoke/`、`scripts/migrate/` | 仓库级 smoke（总闸 `smoke_mvp_all`）、一次性迁移脚本 |
| `交付物/` | 对外材料，是产出不是输入；查现状别看它，用户点名才改 |

## 改到这些领域前先读

| 要改什么 | 先读 |
|---|---|
| 任何改动，选测试层 | [`测试规范`](docs/guides/测试规范.md) |
| 藏 / 露出原版 Cindy 功能入口 | [`AWB-隐藏清单`](docs/guides/AWB-隐藏清单.md)，改完同步它 |
| 隔离、供给、env 注入、resume、审批、凭证 | [`隔离不变量`](docs/guides/隔离不变量.md)，破坏任一条按 P0 |
| 发版 | [`发版说明`](docs/release/发版说明.md)：打包前所有测试全量跑绿（Server、客户端、lab 验收含周档；桌面验收不用），再写并提交 `CHANGELOG.md` |
| 同步用户使用文档（`docs-site/`，发服务端前） | 仓库 skill [`beatrice-user-docs`](.agents/skills/beatrice-user-docs/SKILL.md)：理出改哪些页、重截哪些图后直接改，不用等用户确认；截图按 `docs-site/scripts/shots.json` 的配方用脚本截 |
| 编写 / 补全 / 审查客户端公告 | 使用仓库 skill [`beatrice-release-notes`](.agents/skills/beatrice-release-notes/SKILL.md)，按实际发版边界审查全部提交后写中英文公告 |
| 画界面原型、给 UI 改动出方案对比图、核对两处界面是否一致 | 仓库 skill [`beatrice-ui-prototype`](.agents/skills/beatrice-ui-prototype/SKILL.md)：经 dev 锁只读附着本机 Beatrice-dev，把真实界面复制一份、只改副本截图，不改代码；说界面「已统一」前先用它实测量过 |
| 接入上游 Cindy | [`Cindy上游接入手册`](docs/guides/Cindy上游接入手册.md)。分完档先交用户逐档拍板（含 A 档），拍板前不开接入分支、不 cherry-pick |
| 桌面起停 | [`开发手册-本地启动`](docs/guides/开发手册-本地启动.md) |
| lab / Server 起停 | [`开发手册-远程测试机`](docs/guides/开发手册-远程测试机.md) |
| 功能做完、上线前的系统测试（建用例库、按轮执行、记缺陷、准出） | [`上线测试流程`](docs/guides/上线测试流程.md)：和验收用例清单分开；用例、缺陷在 ONES，功能点清单和执行记录在 `acceptance/上线测试/<测试名>/` |
| 测试账号 | [`测试环境数据`](docs/guides/测试环境数据.md)，不要去管理端重置密码 |
| 跟进 Multica 新功能 | [`Multica上游跟进手册`](docs/guides/Multica上游跟进手册.md)。只读 Multica 提交找功能点，不引入它的代码；出清单后先交用户逐档拍板 |
| 团队页面里显示人 / 数字员工 / 小队，新加缓存，接口里带别的对象的名字 / 头像 | [`ADR-0030`](docs/adr/0030-团队里的显示快照按id取与display-changed.md)：按 id 从团队字典取，不自建缓存 |
| 数字员工、团队任务协作 | [`CONTEXT.md`](CONTEXT.md)。行为以 Multica 为准，偏离要记 ADR。讨论或回答设计问题前先读 Multica 中文文档（<https://multica.ai/docs/zh>，本地 `.multica-upstream/apps/docs/content/docs/*.zh.mdx`），文档没写清再起 Explore 子 agent 去 `.multica-upstream/` 源码查证，要文件路径 + 行号 + 关键代码；能照抄就照抄，拿不准要不要做的功能 Multica 有就做，只拿和 Multica 不一样的地方问用户 |
| 目标（Team 目标、Solo 会话目标）怎么判达成、何时停 | [`目标达成判定-三家对照`](docs/guides/目标达成判定-三家对照.md)：Cindy、Claude Code、Codex 各自的做法和原文出处 |

## 硬约束

- 客户端安装包只走 `client/` 的 `bun run release:package`，产物不对就修 Forge 配置
- 控制面新增「整个文件存、整个文件取」的内容（附件、安装包、头像这类），走对象存储 `awb_common/objectstore.py`，不往 `data_dir` 落盘；agent 工作区、凭证、socket 这类要 POSIX 语义的除外，见 [ADR-0027](docs/adr/0027-整文件存储统一走MinIO.md)
- 改 `awb_cp/control_store.py` / `awb_common/store.py` 表结构，同步改 `deploy/production/sql/init-schema-*.sql` 和对应 ALTER
- 动 `server/**` 目录结构后，在 `client/` 里 grep `awb_server`、`awb_cp`、`awb_node`、`awb_common`、`admin-ui`、`server/cli`、`python -m awb`（文档、注释、集成测试会引用，客户端测试发现不了）
- Server 写入 `/data/operators/<user>/`、operator `HOME`、workspace、`state`、`~/.ssh` 时，显式设置 operator 的 UID/GID 和 mode；补一条「root 写入后 operator 可读写」测试，在容器里用 `stat` 验，Claude/cc-mgr 要读的文件从 operator 身份实际读一次
- 改了用户能用的功能或它背后的接口，同步改两处：一是对应的 MCP 工具，包括工具名、参数 schema、描述，以及 `list_tools` 一并下发的规则；二是 `beatrice_helper` 给模型讲 Beatrice 有什么功能的能力清单 `client/packages/lizi-mcps/src/xdt-helper/capabilities.ts`。功能下线或在产品模式里被藏掉的，两处都删掉。数字员工的团队任务工具在 `server/control-plane/awb_cp/team/tools.py`，跟着团队接口一起改

## 行为验收用例

[`acceptance/用例清单.md`](acceptance/用例清单.md) 是行为验收标准。干活的会话只写代码、跑单测、写用例、push，不碰 lab 和 `Beatrice-dev`；只改界面层时 push 后热替换到本机 dev，见下文「同步到本机」。真环境里的验证集中在验收轮：仓库 skill [`beatrice-acceptance-round`](.agents/skills/beatrice-acceptance-round/SKILL.md) 把 lab 和本机 dev 更新到最新的 `Beatrice`，只跑上一轮验过之后新增 / 改动的 lab 和桌面用例，再按这批提交给用户一张验收清单。验收轮每天 02:30 定时跑，用户说「验收」时随时跑。push 只跑几秒的清单门禁；整套 lab 快档每晚 01:00 定时跑，全量每周日 22:00 和发版前跑。写用例的要求见[测试规范第 3.1 节](docs/guides/测试规范.md#31-验收用例的三条要求)。

- 完成标准：相关单测通过、本次新增 / 改动的用例已写好入库、已 push。收尾汇报写清这些用例编号，以及用户在验收轮之后去哪儿验、该看到什么
- 调试非得在真环境里反复跑时才自己动手，跑完就放：lab 用 `ACC_LOCK_OWNER="<会话标题>" sh ~/beatrice-lab/repo/acceptance/ci/lab_deploy.sh <用例文件或 文件::用例名>`（重建到最新的 `Beatrice` 再只跑这些）；桌面按下文「手动重启」重启 dev，再 `ACC_CASE=<编号> bash acceptance/ci/desktop_test.sh acceptance/desktop/<文件>`（周档用例加 `ACC_WEEKLY=1 ALLOW_FULL=1`）。桌面用例连着 lab 的 CP，有人在跑桌面用例时别重建 lab
- 改到 `server/**`（含 admin-ui、`libexec` 脚本）：push 后 lab 不会自动更新，客户端新、节点旧时功能可能静默不出现。收尾汇报第一句写清这个功能现在在 lab 上能不能用；用户要马上测，就用下文的 `lab_deploy.sh` 重建，确认节点已是新代码、功能的前置配置满足后，再让用户测
- 新功能、修 bug：每个行为只在一层测，能往下放就往下放（单测、组件测试优先），选层按[测试规范第 3.1 节](docs/guides/测试规范.md#31-验收用例的三条要求)。要写端到端用例的，先在清单加行（不用等用户拍板）、标上「为什么下层测不到」（标签见清单开头，`check_cases.py` push 时查），再写用例、再改代码
- 已入库用例随行为变更直接改期望和步骤，不用等用户确认，收尾汇报写明改了哪些；不为凑绿 skip、删掉或放宽断言
- `Beatrice-dev` 和 lab 各有一把锁，会话和定时任务都抢它：`desktop_test.sh`、lab 用例（`conftest.py`）、`lab_deploy.sh` 自带，重启 dev 按下文「手动重启」的命令套 `dev_lock.sh`。lab 一直停在最新的 `Beatrice`；要在 lab 上验别的分支，整段持有锁切过去，验完切回，别长时间占着。手动跑时带上 `ACC_LOCK_OWNER=<会话标题>`，排队的会话就能看到是谁占着。排队是正常状态；exit 75 表示「没跑」，不是失败，不要删别人的锁。只有验收轮会强制收回占用超过 3 小时的锁（`ACC_LOCK_PREEMPT_AFTER`），其他场景不要手动杀持有者
- 用例编号以 rebase 到最新 `Beatrice` 之后为准，撞号就顺延到下一个空号；`check_cases` 会拦清单里的重复编号
- 用例只经对外 HTTP / WS / 界面驱动，不 import 产品代码；公用账号 `marcus`，标 [临时号] 的才临时建号
- 用例建的东西带 `acc-` 前缀，收尾放 `finally` / fixture teardown，删不掉就报错，不吞异常

## 分支

所有开发和发版都在 `Beatrice` 上，不再按 Solo / Team 分。任务分支 `task/<name>` 从 `Beatrice` 开、合回 `Beatrice`，合完即删。

上线测试期间另有测试分支 `test/<测试名>`，修缺陷的任务分支从它开、合回它，再把它合进 `Beatrice`；这次上线的包从测试分支打，见[上线测试流程](docs/guides/上线测试流程.md)。

## 两种模式都要考虑

动手时 Team 模式和 Solo 模式一起考虑：改到共用的组件、文案、设置、Server 接口时，查清两种模式各自从哪进、表现会怎么变，方案里写明对两边的影响，验证时两边都过一遍。只对一种模式成立的，在方案里写明另一种为什么不受影响。

## 任务走 worktree

代码在 Linux 开发工作区写。主检出停在 `Beatrice` 只做集成，任何会产生 diff 的任务先开 worktree（从 `Beatrice` 开）：

```bash
git worktree add -b task/<name> .task-worktrees/<name> Beatrice
```

- 不要用 `.beatrice-worktrees/`、`.cindy-worktrees/` 和 `beatrice/*`：那是产品托管 worktree 的目录和分支前缀，混用就分不清哪些归产品回收
- 新 worktree 自己跑 `cd client && bun run install:deps`，不要软链主检出的 `node_modules`。依赖走内网源 `http://10.0.9.226:4873`（`~/.npmrc`），几秒装完；Linux 上装本机平台的包、跳过 node-pty 编译和 Electron 下载，只能跑类型检查和单测；会加载 `electron` 的单测借主检出的：`ELECTRON_OVERRIDE_DIST_PATH=<主检出>/client/node_modules/electron/dist`
- 收尾：相关单测 + 涉及 package 的 `bun run --filter <包名> --if-present typecheck`（`desktop` 除外，只跑相关单测）→ rebase 到最新的 `Beatrice` → 验证 → `git merge --ff-only` 合回 → `git worktree remove` + `git branch -d task/<name>`
- 不用 `merge --squash`；已推到远端的任务分支不 rebase，改用 `git merge`
- 运行验证不在 worktree 里：推到 GitLab 后，本机 / 远程测试机那份检出 pull 再验；lab 和桌面 dev 都只有一套，靠上面「行为验收用例」里的锁排队
- 交互式桌面 UI 走查用仓库 skill [`beatrice-desktop-drive`](.agents/skills/beatrice-desktop-drive/SKILL.md)（`acceptance/desktop/drive.mjs`，Playwright `connectOverCDP` 附着 dev 实例），不用裸 CDP / `cdp-eval.mjs`（见 [ADR-0017](docs/adr/0017-桌面UI走查使用Playwright.md)）

## 在哪跑

三处文件系统不通，一律经 GitLab 同步：

| 地方 | 干什么 | 怎么够到 |
|---|---|---|
| 开发工作区（Linux，本仓所在） | 写代码、commit、push；Python 单测、单文件 / 单包检查 | `Bash` |
| 本机（用户 Windows，`D:\Document\项目管理系统\beatrice`） | 只 `pull` + 跑桌面客户端，不在这份检出上改代码 | `host_exec` |
| 远程测试机（`10.0.9.227`） | Docker lab：CP、执行节点、MySQL | `beatrice_ssh`，主机 `测试服务器01` |

- 开发工作区和远程测试机上不起 Electron；桌面 UI、Windows 路径 / 进程、打包产物只能在本机验
- desktop 全包 typecheck 峰值 6 GB，多个一起跑会把节点内存和磁盘压垮、所有会话一起断：只在跨 package、动构建 / schema / 协议、发版前跑，同账号自动排队；全量单测同样只在这些时候跑
- Server 测试在开发工作区跑，只跑改动相关的文件：`cd server && python -m pytest -q -p no:cacheprovider tests/<相关文件>`。不带路径的全量 pytest 只在动 `server/**` 目录结构、改共用基建 / 测试基建、schema / 协议、发版前跑，「保险起见」「收尾确认一下」都不算理由；连库用例自动借测试机的 MySQL 真跑，只剩要 root 的跳过，去测试机容器补跑，见测试规范第 8 节
- 仓库 hook（`.claude/hooks/heavy_test_guard.py`）会拦下 Claude 会话里的全量 pytest、客户端全仓单测、desktop 全包 / 不带 `--filter` 的 typecheck、周档和整套桌面用例；属于上面列的场景时，在命令里加 `ALLOW_FULL=1` 放行，并在汇报里写明理由

### 同步到本机

push 后用 `host_exec`，`cwd` 用 `D:\Document\项目管理系统\beatrice`：

```bat
git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice
```

只改了界面层（`client/apps/desktop/src/renderer/**`，含 i18n 文案）时，push 后直接经 dev 锁做这一步，不等用户开口：`Beatrice-dev` 跑在 Vite 开发模式，检出里的文件一变就热替换，不用重启。用 `host_exec`，`cwd` 同上，`shell: 'gitbash'`：

```bash
ACC_LOCK_OWNER="<会话标题>" ACC_LOCK_WAIT=60 sh acceptance/ci/dev_lock.sh sh -c 'git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice'
```

- exit 75 是有人在跑桌面用例，过一会儿再来，不抢
- 收尾汇报第一句写「本机 dev 已热替换，直接看」
- 这次还改了 main / preload 或 Server 的，照下文「手动重启」或重建 lab，不算热替换

### 手动重启

**客户端**（改了 main / preload、`client/packages/**` 里 main 侧的代码，或热替换后界面没变、白屏）：用 `host_exec`，`cwd` 为本机 `client` 目录，`shell: 'gitbash'`：

```bash
ACC_LOCK_OWNER="<会话标题>" AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL=http://10.0.9.227:8787 AWB_ACC_NO_BACKGROUND_THROTTLE=1 \
sh ../acceptance/ci/dev_lock.sh bun run restart:desktop:remote --region=global --isolated=dev
```

- 不要直接跑 `bun run --filter desktop dev`；不要杀 `Beatrice.exe`（用户在用的发行版，也是 `host_exec` 的通道）
- 等日志出现 `registering maker:* IPC handlers` 再让用户验收
- 白屏 / chunk 404 类报错是 Vite 旧缓存，重跑上面的命令，见本地启动手册「常见问题」
- 要复现生产链路时用 `devtest` 账号、只开新会话

**Server / admin-ui**：镜像打包，restart 不生效。要手动重建时用 `beatrice_ssh` 在远程测试机跑 `ACC_LOCK_OWNER="<会话标题>" sh ~/beatrice-lab/repo/acceptance/ci/lab_deploy.sh`（带上用例参数就顺带跑，见「行为验收用例」）。不要直接 `up --build`，它不抢 lab 锁，会把别人正在跑的用例打断。

## 查 Cindy 原版

| 目录 | 指向 | 用途 |
|---|---|---|
| `.cindy-upstream/latest` | `9e244c9ad`（main，`v0.1.115` 之后） | 默认查这里 |
| `.cindy-upstream/base` | `764d0b942`（fork 点） | 判断是我们改的还是上游本来如此 |

上游仓根对应本仓 `client/`。回答时写清参照的版本。两个目录只读，里面的 `CLAUDE.md` / `AGENTS.md` 不适用于本仓；`client/AGENTS.md` 也是上游的，其中「Git 与交付」（PR-first、DCO 签名）不适用。更新 `latest` 的步骤见上游接入手册。

## AWB 会话

**AWB 会话对应上游的「本地会话」。** agent、工作区、附件、`.claude/` `.codex/` `.agents/` 都在 Server，桌面只是 UI；`remoteHostId === 'awb'` 只是传输标识。

- 上游给 remote host（SSH）加的限制默认不搬到 AWB，先问「上游本地会不会这样」
- 产品模式只有 AWB / SSH 两种项目。`file-browser` 里本机磁盘 + 打包 `rg` 那一路是上游死代码；选本机文件夹只是 zip 上传成 AWB 工作区
- 本机文件先上传到工作区 `uploads/`，之后按 Server 本地文件对待
- 模型来自 Server catalog，按引擎分桶；不要用本机供应商空目录挡发送 / 选模型
- 切模型落 sessions 表（AWB 会话的渲染进程只写库、不调 `maker.setModel`）。两个引擎一样：进程常驻在 Server、模型启动时定，不热切；发送前对账表里模型与活会话的模型（`main/awb/sessionModelStale.ts`，在 `makerSendTransaction.ts`），不一致就软关本会话，本次发送落到 lazy-create 按新模型 fresh 重起并 resume。Claude 另有两道：device-link 控制端走 `maker.setModel` 时空闲就关、在跑就等 turn 结束再关（`runtimeSetModel.ts`）；桌面重启后接回旧进程前，`awb-cc.ts` 拿启动模型记录对比，不一致就强制 fresh
- 切权限：有 live Session 走 `maker.setPermissionMode`，否则只落库。两个引擎的权限档不同
- lab 里决定引擎认证的是 `AWB_ENGINE_AUTH_MODE`

### 两个引擎都要改

Claude Code 和 Codex 一起做，不接受「Codex 以后补」；某侧确实不适用，在方案里写明原因。

- 名字不带引擎的函数、RPC、表、目录、文案，必须对两个引擎都成立。常见错法：写死 `'claude-code'` / `engine='claude'` / `agentKind: 'cc'`、只扫 `.claude/`、只 unset `ANTHROPIC_*`
- 引擎参数必填，不写 `?? 'claude-code'` 兜底
- 反向也查：Codex 侧有些做得更细（per-operator 出口 proxy、桥上行目录越界校验），Claude 侧要补齐
- 同一段算法不写两遍，抽引擎中立的一份

### SSH 项目也要覆盖

`ssh://host/dir` 项目的 agent 同样跑在 Server 的 scratch 工作区，只是多用 `beatrice_ssh` 操作远程机。只在 AWB 会话上验过不算验完。

- 判定用 `isAwbBackedSession`（`shared/awbProfile.ts`），不写 `remoteHostId === 'awb'`
- 路径前缀判断 `awb://` 和 `ssh://` 同时列上；`ssh://` 落工作区按 `awbAttachmentWorkdir` 的口径转成 scratch 工作区
- 接不了 SSH 项目的能力（如脚本模式的自动化任务）在入口报错，说清原因和用户能怎么办
- 新增前缀判断或 SSH 门禁，测试同时覆盖 `awb://` 和 `ssh://`
