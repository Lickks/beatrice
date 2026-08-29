# Agent Workbench (Beatrice + AWB) — 工作区约定

> 产品名：**Beatrice**。桌面客户端目录：**`client/`**（Cindy 开源桌面 fork，不含 Android / iOS）。

## 仓库地图（先认路）

| 路径 | 职责 | 改这里时注意 |
|---|---|---|
| `client/` | Beatrice 桌面（Electron monorepo，上游 Cindy fork） | 改 main/preload/IPC 后**必须重启**客户端；包名多 `@cindy/*` |
| `client/apps/desktop/` | 桌面主工程 | AWB 接线、产品模式、账号登录 UI |
| `server/awb_server/` | Beatrice Server | token、fs、session、cc-mgr、隔离、Admin API；改表结构必须同步改 init schema 和 ALTER |
| `admin-ui/` | Admin Web 源码 | `npm run build` 进 `server/awb_server/static/admin` |
| `control/` | `awbctl` CLI | 与 Server 共用 MySQL + `data/operators/` |
| `deploy/` | lab Compose、生产 Dockerfile / 发版脚本 / SQL、systemd | lab ≠ 生产 env |
| `docs/` | 术语、runbook、协议、ADR | 行为以代码为准，文档随后对齐 |
| `scripts/` | 仓库级 smoke / e2e | `smoke_mvp_all` 是总闸 |
| `data/` | 本地运行数据（gitignore） | 勿把真实 token 提交进 git |

**命名：** 对用户说 Beatrice；仓库名也是 Beatrice。桌面代码在 `client/`。路径/包里的 Cindy 是上游与工程标识。

**客户端发版（安装包 + 热更新）：** 步骤见 [`docs/发版说明.md`](docs/发版说明.md)。安装包只走 `client/` 的 `pnpm release:package`，结束后必须有 `out/Beatrice-win32-x64`，没有就修官方 Forge 配置，不要手搓 NSIS；hotfix.zip 由同一打包脚本产出，由管理员在管理端「发版」页上传发布。打之前先在 [`docs/发版记录.md`](docs/发版记录.md) 记下版本、截止 commit 和相对上一版的变化，commit 后再打包。

**服务端发版：** 步骤见 [`docs/发版说明.md`](docs/发版说明.md)。只出 CP / Node 镜像、`sql/` 和文档，不带 MySQL 镜像或运维脚本。打之前同样先写 [`docs/发版记录.md`](docs/发版记录.md)，不要把这份记录拷进发布包。改了 `control_store.py` / `store.py` 的表结构时，必须同时改 `deploy/production/sql/init-schema-*.sql`（新环境）和对应 ALTER（已有环境），并写进 [`docs/部署手册-生产上线.md`](docs/部署手册-生产上线.md)；不要只改 Python 建表。

## 验证在哪台机器跑（强制）

当前开发在 **Beatrice AWB 远程会话**里：代码改在 Server 侧工作区（Linux），但 Beatrice 桌面客户端跑在**用户本机 Windows**（`C:\Document\项目管理系统\beatrice`）。两台机器文件系统不互通。

**验证顺序：能在远程本机验的，就在远程验完，不要动用户机器。**

1. 远程可验（优先）：单文件/单包 typecheck、Python 单测、`scripts/` smoke、Server 侧行为（Docker 8788 就在远程）、纯逻辑推演
2. 远程验不了的（Electron 桌面 UI、渲染进程行为、打包产物、Windows 特有路径/进程）→ 走下面的「推送 + 本机拉取」

### 推送 + 本机拉取

远程改完并 commit 后：

```bash
git push origin Beatrice          # 远程工作区
```

再用 `mcp__beatrice_host__host_exec` 在用户本机执行（`cwd` 用 `C:\Document\项目管理系统\beatrice`，**不要**传远程工作区路径）：

```bat
git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice
```

- 用户本机装了 node / pnpm / python / docker，客户端依赖已装，可以直接跑构建和 dev
- 本机若有未提交改动导致 `pull` 失败，**停下来问用户**，不要 `reset --hard` / `stash` / 强拉
- 本机验完发现要改 → 回远程改、再 commit push、本机再 pull；不要直接在用户机器上改代码

## 禁止全量 typecheck（强制）

**本机内存不够，禁止跑全量 typecheck**（如 `pnpm -r typecheck`、整仓 `tsc --noEmit` 等）。需要静态检查时只针对改动文件 / 单个包跑，或用编辑器内的增量检查代替。

## 先方案，后动手（强制）

**只有用户明确要求动手时，才开始写代码 / 改仓库。否则先给方案，等拍板。**

这是硬闸门，优先级高于「看起来需求已经够清楚」「改起来很快」「先做出来再对一下」。

### 什么叫「明确要求动手」

命中才允许改文件、跑会改状态的命令、提交：

- 直接下令：`做` / `改` / `修` / `实现` / `落地` / `写代码` / `动手` / `开干` / `直接干` / `按这个做` / `就这么改`
- 对已给出的方案拍板：`按方案做` / `用 A` / `就这个` / `可以，动手` / `批准` / `开始实现`
- 范围已锁死的修补令：`把 X 改成 Y` / `修这个 bug` / `把这段按我说的改`

### 什么情况必须先给方案

未出现上面的动手令时，只输出方案，**不要** `Edit` / `Write`、不要改业务代码、不要「顺手先改一版」。包括但不限于：

- 需求、想法、讨论、对比、选型、架构、复盘
- `怎么做` / `有什么方案` / `帮我看看` / `评估一下` / `能不能` / `要不要`
- 描述了目标但没说「现在就改仓库」
- 存在多种合理做法、会动公共协议 / 多仓 / 数据格式、或会改变现有产品行为

### 方案怎么写

**先说人话，再谈代码。** 开头一两句白话讲清「现在会发生什么、为什么会这样、改完变成什么样」，让不看代码也能拍板。代码里的名字（变量、函数、事件、文件）只在需要定位时出现，不要拿它们当解释工具；非用不可时后面跟一句人话翻译。简洁但看不懂，等于没给方案。

短、能拍板即可，不要写成实施清单。只讲三件事：

1. **方案**：准备怎么做；有分叉时给推荐项
2. **改动范围**：只写粗粒度（客户端 / 服务端 / 数据库），不列文件和函数
3. **对现有功能的影响**：会动到什么、用户能感知什么变化；不改的范围一句话带过
4. **预期效果**：做成之后应该是什么样

末尾等拍板，例如「你拍板或说动手，我再改代码」。

### 允许的只读动作

给方案前可以读代码、搜仓库、跑只读检查，把方案写准。  
禁止把「先探路」做成「先落地」：不要借机改文件、不要先写再解释。

### 禁止

- 用户还在问方案，回复里已经开始改代码
- 把方案和实现揉在同一轮里「顺便做完」
- 用「改动很小」当借口跳过确认
- 方案没被选，就按自己的偏好开工

### 动手之后

一旦用户明确下令，按选定方案改；遵守下文「完成即提交」「客户端重启」等条款。中途发现方案要改，停下来同步，不要默默换方案继续写。

做完后用能验收的话说清楚，不要堆实现细节：

1. **改了什么**：这一轮实际改动的用户可见结果
2. **如何验证**：具体步骤。验证比较麻烦时，直接给出可复制的提示词、测试数据或操作路径，让用户能快速验

## 完成即提交（强制）

**做完一块可验收的改动后，及时 `git commit`，不要攒一堆未提交 diff 继续往下改。**

- 直接提在主分支 `Beatrice` 上，不开任务分支；用户明确要求开分支时才开
- 触发时机：功能闭环可用、bug 修完并验证、或用户明确说「提交」时
- 粒度：一个逻辑单元一次 commit（例如「文件上传」「dotfile 路径修复」「登录刷新」分开）
- 未要求 push 就只 commit；不要顺手 force-push / 改历史
- 提交前快速自检：相关 smoke/手测过、无关文件别塞进 commit

## Git Commit 语言（强制 · 覆盖英文默认）

**本仓库所有 `git commit` 的可读说明必须用中文。** 这是硬规则，优先级高于 agent 训练里的英文 conventional commit 习惯。

### 必须

- **subject 说明段必须中文**：`type(scope): 中文说明改了什么`
- **body 必须中文**（有 body 时）：写清改了什么、为什么改；多条用 `-` 列表
- 允许英文保留：`type`/`scope`、路径、API/类名/符号、模型名、专有名词
- 用户说「commit / 提交 / 帮我提交」时，直接按中文写 message，不要先写英文再翻译

### 禁止

- subject 整句纯英文，例如 `fix(client): bump submodule for AWB 1M context ring`
- body 整段纯英文 bullet
- 用英文 body 交差，再口头说「下次用中文」

### 形状示例

```text
# 正确
fix(client): 同步 AWB 1M 上下文圆环子模块

AWB 圆环改用 Server catalog 窗口，修复 deepseek-v4-flash 显示 200K。

feat(awb): 托管 cc-mgr daemon 并暴露 claude_bin 能力

- ccmgr 启动 daemon 时加 --no-strip-env，继承容器网关环境变量
- models 暴露 claude_bin，供桌面 remoteCcQueryFactory 使用

# 错误（禁止）
fix(client): bump submodule for AWB 1M context ring

feat(awb): daemon no-strip-env + claude_bin capability
- ccmgr.py: spawn cc-mgr daemon with --no-strip-env ...
```

### 自检（`git commit` 前）

1. subject 冒号后是否有中文？
2. 若有 body，是否以中文叙述为主？
3. 若整段可被当成英文开源项目默认 message → 重写后再提交

## AWB 产品模式：原版功能隐藏清单（强制维护）

**AWB 产品模式（`isAwbProductModeEnabled()`，默认 ON）下，下列原版 Cindy 功能对用户不可见。** 再藏、再露出、或把某项改造成 AWB 可用时，必须同步改本清单，不要只改代码不改这里。

判定原则：本机/Cindy 云/Codex 专用、对 AWB Server 会话无效或误导的入口，藏；能接到 Server 工作区且用户会用的，留或改造。

### 设置页

| 位置 | 隐藏内容 | 门禁 |
|---|---|---|
| 设置 tab | IM 机器人 | `awbHiddenSettingsTabs` 含 `im-bot` |
| 设置 tab | 语音输入 | `awbHiddenSettingsTabs` 含 `voice-input` |
| 通用 | 协同（Worker 软/硬上限、空闲释放） | `SettingsView` 不渲染 `CollaborationSection` |
| 通用 | Agent 资源占用（本机并发/优先级/限核） | `SettingsView` 不渲染 `AgentResourceSection` |
| 通用 | Git 安全保存点 | `SettingsView` 不渲染 `GitSafetySection` |
| 通用 | 实验性功能（含 LSP Beta） | `SettingsView` 不渲染 `ExperimentalSection` |
| 通用 | 语言下拉的日文 / 韩文 | `LanguageSection` 吃 `awbHiddenLocales()`（`ja` / `ko`）；已选这两项时回退「跟随系统」 |
| 个性化 | 子代理默认模型（含 Codex 护栏） | `SettingsView` 不渲染 `SubagentModelSection` |
| 个性化 | 智能通讯录整节 | `SettingsView` 不渲染 `ContactsSection` |
| 个性化 | 默认终端 shell | `SettingsView` 不渲染 `TerminalShellSection` |
| 自动操作 | Android 自动化整节（开关 / 设备 / ADB 路径） | `ComputerUseSection` 产品模式不渲染 Android 卡片，mount 也不做 adb 探测 |
| 个性化 · 记忆 | Codex 记忆行 | `MemorySection` 只留 Beatrice + Claude Code |
| 关于 | Codex 版本号 | `AboutSection` 不显示 Codex 行 |
| 关于 | Cindy 服务条款、隐私协议与社交渠道 | `AboutSection` 产品模式不渲染法律和社交入口 |
| 远程控制 | 「我的设备」（device-link） | AWB 编译 flavor 不装载 device-link runtime 与 IPC |
| 远程控制 · SSH | 读本机 `~/.ssh` 的 RemoteSection | `isAwbProductModeEnabled()` 时 `RemoteControlSection` 渲染 `AwbRemoteHostsSection`（读写 Server 当前 operator 的 `$HOME/.ssh`），不读本机桌面 `~/.ssh` |
| 连接 · 内置工具 | iOS Simulator / 飞书机器人 / Personal WeChat / Slack / 协同模式 | `builtin-plugins.ts` 的 `AWB_HIDDEN_PLUGIN_IDS`：产品模式下这五个既不进 registry（工具列表里没有），也不进 `BUILTIN_LIZI_MCP_IDS`（MCP provider 根本不构造） |

### 其它入口

| 位置 | 隐藏内容 | 门禁 |
|---|---|---|
| 左上角 ≡ 菜单 | 资源用量独立窗口 | `MenuButton` 不渲染该项 |
| 侧栏资料卡 | 下载手机版 | `UserInfoSection` `mobileDownloadEntry = null` |
| 被控横幅 | 「正在被某设备控制」 | AWB 编译 flavor 不装载 device-link runtime 与 IPC |
| 新建对话 | Codex 引擎入口 | `awbHiddenVendors()` → `AgentSelect` |
| 自动化任务 / Worker 创建 | Codex 引擎入口 | `ScheduleChips.AgentTabs`、`CreateWorkerPopover` 同样吃 `awbHiddenVendors()`；AWB 默认 Claude；runner 拒绝 codex |
| 自动化任务表单 | 飞书 / 企微通知 | `ScheduleFormDialog` 产品模式不渲染这两项（无 Cindy IM 通道） |
| 自动化任务 · 脚本模式 | 可调用能力（Jira / 飞书 / 派发）+ Cindy 协议说明 | `ScheduleFormDialog` 不渲染选择器；`buildScriptConfig` 强制 `capabilities=[]` |
| 自动化任务 · 项目下拉 | 「选择其他项目文件夹」本机浏览/上传 | `ScheduleChips.ProjectChip` 产品模式传 `hideLocalWorkspaceActions`；新建工作区走侧栏上传 |
| 模型下拉 | 「添加模型 / 连接来源」跳本机供应商页 | `ModelSelector` 在产品模式下丢掉 `onNavigateToProviders` |
| 新建 / 添加远程 | device-link 对端设备目标 | AWB 编译 flavor 不装载 device-link runtime；本机空目录项目被 `requireRemoteWorkspace` 拦截 |
| 新建对话首屏 / 会话顶部 | 「连接供应商」引导卡与引导条 | `useProviderOnboarding` 的 `visible` 判定含 `isAwbProductModeEnabled()`;模型来自 Server catalog,本机供应商目录恒为零连接,不加门禁则每个新用户首屏必现 |
| 会话输入框 | 麦克风 / 语音输入按钮 | `ChatInput` 已去掉语音 UI（设置 tab 也藏了） |
| 侧栏会话菜单 | 「导出会话」.cshare | `SessionItem.canExportShare` 要求 `!remoteHostId`，AWB 行自动没这项 |
| 侧栏会话筛选 | 「Codex」筛选档 | `ConversationSearchBox` / `SidebarFilterPopover` 的 Agent 筛选列表在产品模式过滤掉 `codex` |
| 侧栏项目右键 | 「同步此项目的 Codex 任务」 | `ProjectNode` 产品模式不渲染该菜单项 |
| 插件页 | Ghost / .cindy 插件市场 | `router` 换成 `AwbClaudePluginPage` |
| Skillhub 市场 | xd 组织内部市场 | `canAccessSkillhubMarket` 只认 xd org；AWB 身份是 personal |
| 登录页 | Cindy 云账号/社交/SSO | `renderAwbLogin()` 短路（代码保留，用户看不到） |
| 产品身份提示词 | 「开源 AI 助手」与 `makecindy/cindy` 源码地址 | `resolveHostIdentityPrompt()` 产品模式只留 `You are Beatrice.` |

### 改这类东西时

1. 藏新入口 → 在上表加一行（位置 / 隐藏内容 / 门禁文件）
2. 某项改造成 AWB 可用并重新露出 → **删掉该行**，不要标「已恢复」
3. 只改实现、用户仍看不见 → 清单不动

上表是「现在藏了什么」的唯一事实源。

### 还没做的改造（不急，动前先给方案）

1. `/plugins` 与 `/skillhub` 合并为统一远程能力管理；skillhub 市场可见性从「xd org」改为「AWB 已配置」
2. Scheduler 执行结果回推 / 通知闭环，以及调度成本展示
3. 用量从设置 tab 提升为侧栏 / 顶栏独立入口

登录页云账号状态机不处理：`renderAwbLogin()` 已经短路，代码保留、用户看不见。

## 移除而非打补丁（强制）

**方案/行为改变后，旧的说法、注释、文档条目必须直接移除，不要打补丁式地保留并标注「改成 xxx / 已修复 / 已废弃」。**

- 改了功能 → 连同相关注释、文档章节、清单条目一起移除，不留「旧说法 + 新说法」并存
- 文档/清单同理：条目一旦完成或不再成立，直接删掉，不标「已修复」占位
- 禁止：`以前是 X，现在是 Y`、`已改为`、`（已废弃，见新方案）` 这类残留；直接删干净
- 删除后文档保持「现状即事实」，不要留历史叙事

## 开发版与发行版完全隔离（强制）

**用户本机常驻着 Beatrice 发行版（`Beatrice.exe`，也是 `mcp__beatrice_host__host_exec` 的通道）。你起的开发版必须与它完全隔离：独立数据、独立登录、独立后端。**

启动命令只有这一条（Git Bash，`client/` 目录下）。用 `host_exec` 跑时必须传 `shell: 'gitbash'`——默认外壳是 PowerShell，下面这种 `VAR=1 ... pnpm` 前缀写法在 PowerShell 里不成立：

```bash
XDT_ISOLATED=1 XDT_ISOLATED_NAME=dev \
AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788 \
pnpm --filter desktop run dev
```

三个部分缺一不可：

| 部分 | 作用 | 不加会怎样 |
|---|---|---|
| `XDT_ISOLATED=1` + `XDT_ISOLATED_NAME=dev` | 独立 userData（`<userData>-dev2-dev`）、独立 deviceId、独立钥匙串身份、独立单例锁 | 与发行版共用同一个 SQLite 和登录态；在 dev 里切服务器会把发行版一起切走 |
| `AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788` | 指向**用户本机的 Docker lab CP** | 隔离目录首次登录时没有兜底地址可填 |
| `AWB_PRODUCT_MODE=1` | AWB 产品模式 | 露出一堆本机 Cindy 功能 |

用 env 而不是 `--isolated` / `--passive` 命令行参数：参数要穿过 `dev-local-env.mjs` → forge → app 三层，env 由 `main/index.ts` 直接读，没有不确定性。

`AWB_CONTROL_PLANE_URL` 是**构建期必填**的（`vite.main.config.ts:33` 拿不到合法 http/https URL 直接抛，Vite 配置都加载不了），不是可选项。但它只是烘焙进去的兜底默认值——登录页第一个输入框就是「服务器地址」，运行时可以改。

配套约束：

- **dev 默认连本机 Docker lab。** lab 的起法见 [`docs/开发手册-本地启动.md`](docs/开发手册-本地启动.md) 第 1 节；起 dev 前先确认 `curl http://127.0.0.1:8788/health` 通
- **要复现只在生产链路才出现的现象**（订阅路径的出字节奏、真实计费、生产数据形态）时，允许在登录页把服务器地址改成生产，但必须：用专用测试账号 `devtest`（凭据见开发手册 2.1，**不要用日常账号**）、**只开新会话**、不碰用户正在用的会话
- 同一账号同时登发行版和开发版不会互踢：隔离实例派生独立 deviceId，服务端 refresh token 按 `(用户, 设备)` 分开存
- 服务器地址的真实优先级是 **userData 里存的登录 profile > `AWB_CONTROL_PLANE_URL`**（`main/awb/store.ts` `resolveAwbControlPlaneUrl`）。env 只是兜底默认值，所以隔离目录是这条命令成立的前提——共享 userData 时这个 env 根本不生效
- lab 里 `AWB_ENGINE` 已是废弃开关（全仓只剩注释和 example 引用），真正决定引擎认证的是 `AWB_ENGINE_AUTH_MODE`；lab 没配真凭证时验不了真实出字
- cc-mgr 是**按会话单 attach** 的服务端策略：同一个会话被第二个客户端 attach，第一个立刻收 `client/replaced` 断流

## 客户端重启（强制）

**每次改完 desktop / main / renderer / preload / AWB 相关代码后，必须主动重启 Beatrice 客户端，不要等用户再说「重启」。**

- 范围：`client/apps/desktop/**`、`client/packages/**`（被 desktop 引用）、以及会影响 Electron 主进程/preload 的改动
- **客户端跑在用户本机 Windows**，下面每一步都通过 `mcp__beatrice_host__host_exec` 执行，`cwd` 用 `C:\Document\项目管理系统\beatrice`；执行前先按「验证在哪台机器跑」把改动 push 并在本机 `pull --ff-only`
- 步骤（缺一步都会再踩 Vite 旧 chunk）：
  1. `taskkill /F /IM electron.exe /T`（默认的 PowerShell 下就这么写；`host_exec` 传 `shell: 'gitbash'` 时要双斜杠 `//F //IM //T`，那是 MSYS 的路径转义）。必要时清 `electron-forge start` 相关 node 进程。**绝不能杀 `Beatrice.exe`** —— 那是用户正在用的发行版，也是 `host_exec` 的通道，杀掉你就再也够不到用户的机器，只能让用户手动重开
  2. **每次重启都清 Vite 缓存**，不要等报错才清：
     - `client/apps/desktop/.vite`
     - `client/apps/desktop/node_modules/.vite`
  3. 在 `client` 目录，按上一节「开发版与发行版完全隔离」的整条命令启动
  4. 等日志出现 `Maker initialized` / `registering maker:* IPC handlers` 后再让用户验收
- 原因：HMR 对 main/preload/IPC 注册不可靠；预打包 hash 过期后 renderer 会白屏/控制台红字
- Server（Docker 8788）仅在 server 代码变更时 rebuild；纯桌面 UI 改动不必动 Docker
- **Linux 文件权限是功能正确性的一部分：** 新增或修改任何写入 `/data/operators/<user>/`、operator `HOME`、workspace、`state`、`~/.ssh` 的 Server RPC/后台任务时，必须明确设置当前 operator 的 UID/GID 和目录/文件 mode；不能让 root 创建的文件留给 `awb_*` 进程使用。至少补一条「root 写入后 operator 可读写」测试，并在容器中用 `stat` 验证属主和权限。涉及 Claude/cc-mgr 读取的文件，必须从 operator 身份实际读取验证，不能只验证 root 能读。
- 下列控制台报错 = 同一类 Vite 旧缓存，按上面步骤清缓存再完整 `pnpm dev`，不要半热更硬撑：
  - `Failed to fetch dynamically imported module: .../App.tsx`
  - `/@fs/C:/Document**/EDU.js` 或 `chunk-LGZAREDU.js` 404（控制台会把 `chunk-LGZAREDU` 截成 `EDU.js`）
  - `The file does not exist at ".../node_modules/.vite/deps/chunk-*.js"`
  - `Cannot find module './chatTransport-xxxx.js'`
- 对用户口头称呼用 **Beatrice**；仓库路径/包名里的 Cindy 是上游标识

## Server 重启（强制）

**改完 Server 侧代码或 admin-ui 产物后，必须主动重启 Server，不要等用户说「重启」，更不要 build 完不重启就宣称完成。**

- 范围：
  1. `server/awb_server/**`（Python 代码、static 资源）
  2. `admin-ui/` 改源码并 `npm run build` 后（产物写入 `server/awb_server/static/admin`）——**必须重启 Server，管理端页面才会加载新构建**；只 build 不重启 = 页面还是旧的
- 重启步骤（按实际部署方式二选一）：
  - Docker（8788）：`docker compose restart awb-server`；改过 Dockerfile/依赖时才 rebuild
  - 本机裸跑：重启对应的 server 进程（systemd service 或手动启动的 python 进程）
- 验证：重启后强刷管理端页面，确认新构建生效（静态资源 hash 变化）

## Claude 层隔离：不变量（强制）

隔离模式固定 `os_user_sandbox`，没有其它选项、没有降级路径。改隔离、供给、env
注入、resume、审批、凭证相关代码时，下面每条都必须继续成立；破坏任一条按 P0 处理。

**文件与配置**

1. A 的 Claude 不能读 / 写 B 的 `home/`、`workspaces/`、`state/`
2. skill / command / plugin / settings / hooks / MCP 不得落在共享全局目录被多人加载
3. 项目级 `.claude/` 不得跨 operator 归属使用
4. symlink、rename、upload、解压不得把路径解析到 operator 树之外

**会话与 resume**

5. `resume_id` 只允许在同一 operator、同一（或显式允许的）workspace、同一 daemon 语境恢复
6. 仅持有 B 的 resume 字符串，A 不得恢复出 B 的上下文
7. transcript / 本地历史随 HOME 隔离；AWB session 元数据必须绑 `operator_id`

**运行时与审批**

8. 每 operator 独立 cc-mgr daemon，socket 仅本人可连
9. approval / canUseTool 不得跨 operator 放行
10. 事件流、历史输出、interrupt / compact 不得跨 operator

**环境与凭证**

11. Claude / cc-mgr 环境仅 allowlist；`AWB_MYSQL_*`、DB DSN、`AWB_ADMIN_TOKEN`、
    控制面密钥、其他 operator 的 token 一律不得出现
12. 共享 Claude 认证：平台只维护一份，不复制整棵认证目录到 operator HOME，
    不进普通日志或命令行明文，operator 不能读取 / 导出 / 刷新 / 替换
13. `TMPDIR` 必须落在 operator 自己的树里，不能用共享 `/tmp`
14. 隔离或降权失败必须 **fail-closed**，禁止静默退回共享 server uid / HOME

## 查 Cindy 原版怎么做的

上游源码有两份只读 worktree（gitignore，不进历史）：

| 目录 | 指向 | 什么时候看 |
|---|---|---|
| `.cindy-upstream/latest` | `v0.1.66` | 默认查这里——「上游现在怎么做的」 |
| `.cindy-upstream/base` | `764d0b942`（fork 点，`v0.1.45-8`） | 判断「这是我们改的，还是上游本来就这样」 |

- 上游仓根对应本仓 `client/`：本仓 `client/apps/desktop/src/main/x.ts` → `.cindy-upstream/latest/apps/desktop/src/main/x.ts`
- **AWB 会话对应上游的「本地会话」，不是上游的「远程会话」（强制）。** 对照上游行为时看上游本地那条路径：Claude 跑在 Server 上，工作区、附件、`.claude/`、文件读写全在 Server，那就是 AWB 会话的「本机」；桌面端只是 UI。`remoteHostId === 'awb'` 是传输标识，不代表「另一台远程机器」。
  - 上游为 remote host（SSH）加的限制**默认不适用于 AWB**，接进来前先问一句「上游本地会不会这样」。典型反例：上游对远程会话一律拒收本机文件附件（`REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED`，源码注释自陈「完整修法是上传到远端」），而 AWB 已经有把附件上传进工作区的完整链路，照搬会把能用的功能拦掉。
  - 桌面端持有的本机文件进 AWB 会话的正确姿势：先上传到工作区 `uploads/`，之后一律按「Server 上的本地文件」对待，不要再当远程附件设限
- 回答里必须写清参照的是哪个版本；两份不一致时说明差异出在哪一版
- 要看中间某个版本：`git worktree add --detach .cindy-upstream/v0.1.52 v0.1.52`，看完 `git worktree remove` 删掉
- `latest` 手动跟进，跟上游接入同频：`git fetch upstream main --tags --filter=blob:none` 后在该 worktree `git checkout <新 tag>`，并改本表的版本号
- 这两个目录里的 `CLAUDE.md` / `AGENTS.md` 是上游自己的规矩，**不适用于本仓**，别照着执行
- 只读参照，不要在里面改文件、不要 `pnpm install`

## AWB 会话注意

- AWB 会话 `remoteHostId === 'awb'`，模型/来源来自 Server catalog（`awb-server` 合成 ProviderView），不要用本机供应商空目录挡发送/选模型
- **SSH 项目也是 AWB 项目，加功能 / 修 bug 必须两种都覆盖（强制）**：`ssh://host/dir` 项目的 Claude 同样跑在 Server 建的 scratch 工作区里、烧同一份订阅，只是多用 `beatrice_ssh` 工具去操作那台远程机器 —— 不是「Claude 跑在用户另一台机器上」。两者唯一的区别是 `remoteHostId`：AWB 项目是 `'awb'`，SSH 项目是 ssh host id。
  - 做完一个改动要自问一句：**SSH 会话走到这里会怎样？** 只在 AWB 会话上验过不算验完
  - 判定写法用 `isAwbBackedSession`（`awb-cc.ts` 侧等价写法 `isAwbRemoteHostId(host) || sshCwd`），**不要写 `remoteHostId === 'awb'`** —— 那会把 SSH 项目整类漏掉
  - 凡是「这台机器归不归 Beatrice 管」的决策——原生记忆抑制、env 注入、凭证边界、工作区解析——一律按 AWB-backed 判，不按 `remoteHostId` 字面判
  - **写路径前缀判断时，`awb://` 和 `ssh://` 必须同时列上（强制）**：只判 `awb://` 是最常见的漏法，而且**失败方式通常不是报错，是静默走错分支**——`ssh://host/dir` 会被当成本机路径解析，在桌面磁盘上建出一个假目录写进去然后报告成功，用户去 Server 工作区找不到文件、也看不到任何错误。落到工作区的东西一律按 SSH 项目的 scratch 工作区口径处理（`awbProfile.ts` 的 `awbAttachmentWorkdir` 是现成参照：`ssh://` → `awb://<sshScratchWorkspaceName(cwd)>`）
  - **能力接不了 SSH 项目时要在入口拒绝，不要放进去等它烂在后面（强制）**：典型是自动化任务——调度引擎的工作目录解析只认 `awb://`，`ssh://` 放过去会被当成本机会话起、cwd 是个不存在的本机路径。这类要在工具层/入口就报错，话术说清为什么不行 + 用户能怎么办；不能让它走到引擎里再失败
  - 新增任何前缀判断或 SSH 门禁，都要留一条测试同时覆盖 `awb://` 与 `ssh://` 两种工作目录 —— 这类回归靠人肉 review 抓不住
- 切模型：只落本地 sessions 表，下次 cc-mgr spawn / send 的 createOpts 带上，不要当 AWB 主路径去调 `maker.setModel`
- 切权限：有 live Session 时走 `maker.setPermissionMode`；未 spawn 时只落库，首次发送由 createOpts 生效
