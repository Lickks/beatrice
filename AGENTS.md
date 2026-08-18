# Agent Workbench (Beatrice + AWB) — 工作区约定

> 产品名：**Beatrice**。桌面客户端目录：**`client/`**（Cindy 开源桌面 fork，不含 Android / iOS）。

## 仓库地图（先认路）

| 路径 | 职责 | 改这里时注意 |
|---|---|---|
| `client/` | Beatrice 桌面（Electron monorepo，上游 Cindy fork） | 改 main/preload/IPC 后**必须重启**客户端；包名多 `@cindy/*` |
| `client/apps/desktop/` | 桌面主工程 | AWB 接线、产品模式、账号登录 UI |
| `client/packages/awb-remote/` | 桌面 ↔ Server 协议客户端 | 连接包解析、RPC/SSE |
| `server/awb_server/` | Beatrice Server | token、fs、session、cc-mgr、隔离、Admin API |
| `admin-ui/` | Admin Web 源码 | `npm run build` 进 `server/awb_server/static/admin` |
| `control/` | `awbctl` CLI | 与 Server 共用 MySQL + `data/operators/` |
| `deploy/` | Docker lab / 生产底稿 / TOML / systemd | lab ≠ 生产 env |
| `docs/` | 术语、runbook、协议、ADR | 行为以代码为准，文档随后对齐 |
| `scripts/` | 仓库级 smoke / e2e | `smoke_mvp_all` 是总闸 |
| `data/` | 本地运行数据（gitignore） | 勿把真实 token 提交进 git |

**命名：** 对用户说 Beatrice；仓库名也是 Beatrice。桌面代码在 `client/`。路径/包里的 Cindy 是上游与工程标识。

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

### 方案必须讲清

1. **要改什么**：路径、模块、用户可见行为
2. **怎么改**：推荐做法；有分叉时写推荐项，并点出取舍
3. **不改什么**：明确排除的范围，避免做超
4. **风险与验证**：破坏面、重启/rebuild 是否需要、怎么验收
5. **等什么**：用一句话收束，例如「你拍板用哪条，或说动手，我再改代码」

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

## 完成即提交（强制）

**做完一块可验收的改动后，及时 `git commit`，不要攒一堆未提交 diff 继续往下改。**

- 触发时机：功能闭环可用、bug 修完并验证、或用户明确说「提交」时
- 粒度：一个逻辑单元一次 commit（例如「文件上传」「dotfile 路径修复」「连接包解析」分开）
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

判定原则：本机/Cindy 云/Codex·Pi 专用、对 AWB Server 会话无效或误导的入口，藏；能接到 Server 工作区且用户会用的，留或改造。

### 设置页

| 位置 | 隐藏内容 | 门禁 |
|---|---|---|
| 设置 tab | IM 机器人 | `awbHiddenSettingsTabs` 含 `im-bot` |
| 设置 tab | 语音输入 | `awbHiddenSettingsTabs` 含 `voice-input` |
| 设置 tab | 任务导入 | `awbHiddenSettingsTabs` 含 `import` |
| 通用 | 协同（Worker 软/硬上限、空闲释放） | `SettingsView` 不渲染 `CollaborationSection` |
| 通用 | Agent 资源占用（本机并发/优先级/限核） | `SettingsView` 不渲染 `AgentResourceSection` |
| 通用 | Git 安全保存点 | `SettingsView` 不渲染 `GitSafetySection` |
| 通用 | 实验性功能（含 LSP Beta） | `SettingsView` 不渲染 `ExperimentalSection` |
| 个性化 | 子代理默认模型（含 Codex 护栏） | `SettingsView` 不渲染 `SubagentModelSection` |
| 个性化 | 智能通讯录整节 | `SettingsView` 不渲染 `ContactsSection` |
| 个性化 | 默认终端 shell | `SettingsView` 不渲染 `TerminalShellSection` |
| 个性化 · 记忆 | Codex / Pi 记忆行 | `MemorySection` 只留 Beatrice + Claude Code |
| 关于 | Codex 版本号 | `AboutSection` 不显示 Codex 行 |
| 关于 | Cindy 服务条款、隐私协议与社交渠道 | `AboutSection` 产品模式不渲染法律和社交入口 |
| 远程控制 | 「我的设备」（device-link） | AWB 登录为 `mode=local`，`deviceLinkAvailable` 为 false |

### 其它入口

| 位置 | 隐藏内容 | 门禁 |
|---|---|---|
| 左上角 ≡ 菜单 | 资源用量独立窗口 | `MenuButton` 不渲染该项 |
| 侧栏资料卡 | 下载手机版 | `UserInfoSection` `mobileDownloadEntry = null` |
| 被控横幅 | 「正在被某设备控制」 | `ControlledBanner` 产品模式直接 return null |
| 新建对话 | Codex / Pi 引擎入口 | `awbHiddenVendors()` → `AgentSelect` |
| 自动化任务 / Worker 创建 | Codex / Pi 引擎入口 | `ScheduleChips.AgentTabs`、`CreateWorkerPopover` 同样吃 `awbHiddenVendors()`；AWB 默认 Claude；runner 拒绝 codex/pi |
| 自动化任务表单 | 飞书 / 企微通知 | `ScheduleFormDialog` 产品模式不渲染这两项（无 Cindy IM 通道） |
| 自动化任务 · 脚本模式 | 可调用能力（Jira / 飞书 / 派发）+ Cindy 协议说明 | `ScheduleFormDialog` 不渲染选择器；`buildScriptConfig` 强制 `capabilities=[]` |
| 自动化任务 · 项目下拉 | 「选择其他项目文件夹」本机浏览/上传 | `ScheduleChips.ProjectChip` 产品模式传 `hideLocalWorkspaceActions`；新建工作区走侧栏上传 |
| 模型下拉 | 「添加模型 / 连接来源」跳本机供应商页 | `ModelSelector` 在产品模式下丢掉 `onNavigateToProviders` |
| 新建 / 添加远程 | device-link 对端设备目标 | `awbHideDeviceLinkEntry()`；本机空目录项目被 `requireRemoteWorkspace` 拦截 |
| 会话输入框 | 麦克风 / 语音输入按钮 | `ChatInput` 已去掉语音 UI（设置 tab 也藏了） |
| 侧栏会话菜单 | 「导出会话」.cshare | `SessionItem.canExportShare` 要求 `!remoteHostId`，AWB 行自动没这项 |
| 插件页 | Ghost / .cindy 插件市场 | `router` 换成 `AwbClaudePluginPage` |
| Skillhub 市场 | xd 组织内部市场 | `canAccessSkillhubMarket` 只认 xd org；AWB 身份是 personal |
| 登录页 | Cindy 云账号/社交/SSO | `renderAwbLogin()` 短路（代码保留，用户看不到） |
| 产品身份提示词 | 「开源 AI 助手」与 `makecindy/cindy` 源码地址 | `resolveHostIdentityPrompt()` 产品模式只留 `You are Beatrice.` |

### 改这类东西时

1. 藏新入口 → 在上表加一行（位置 / 隐藏内容 / 门禁文件）
2. 某项改造成 AWB 可用并重新露出 → **删掉该行**，不要标「已恢复」
3. 只改实现、用户仍看不见 → 清单不动
4. 细节扫描见 `docs/AWB客户端冗余与改造盘点.md`（待改造项）；本表才是「现在藏了什么」的事实源

## 移除而非打补丁（强制）

**方案/行为改变后，旧的说法、注释、文档条目必须直接移除，不要打补丁式地保留并标注「改成 xxx / 已修复 / 已废弃」。**

- 改了功能 → 连同相关注释、文档章节、清单条目一起移除，不留「旧说法 + 新说法」并存
- 文档/清单同理：条目一旦完成或不再成立，直接删掉，不标「已修复」占位
- 禁止：`以前是 X，现在是 Y`、`已改为`、`（已废弃，见新方案）` 这类残留；直接删干净
- 删除后文档保持「现状即事实」，不要留历史叙事

## Token / 连接包（强制）

**不要随意反复 `token issue` / 改写 `data/*-profile.json` / 让用户重新导入连接包。**

- 默认：已有可用 token 就继续用；重启 Server **不等于**要重签 token
- 禁止：为「顺手方便」批量 reissue alice/bob，导致客户端旧连接全 401
- 仅在以下情况才签发新 token，并**明确告诉用户**为什么、贴哪份 JSON：
  1. token 已 revoke / 库被清空 / 换了 data-dir 且旧 token 确实无效
  2. 用户明确要求重新签发
  3. 安全需要轮换
- 给用户粘贴时优先 **扁平** `client_profile`（`server_url` + `access_token` + `operator` + `display_name`）；完整 `token issue --profile` 信封也要能导（解析器须支持 `client_profile`）
- Docker 与本机 Server 不要抢同一 `8788` 还共用本地 token；端口冲突先停错的一方，**不要**靠狂签 token 掩盖

## 客户端重启（强制）

**每次改完 desktop / main / renderer / preload / AWB 相关代码后，必须主动重启 Beatrice 客户端，不要等用户再说「重启」。**

- 范围：`client/apps/desktop/**`、`client/packages/**`（被 desktop 引用）、以及会影响 Electron 主进程/preload 的改动
- 步骤（缺一步都会再踩 Vite 旧 chunk）：
  1. `taskkill //F //IM electron.exe //T`（已打产物时再加 `//IM Beatrice.exe`；必要时清 `electron-forge start` 相关 node 进程）
  2. **每次重启都清 Vite 缓存**，不要等报错才清：
     - `client/apps/desktop/.vite`
     - `client/apps/desktop/node_modules/.vite`
  3. 在 `client` 目录：`AWB_PRODUCT_MODE=1 pnpm --filter desktop run dev`
  4. 等日志出现 `Maker initialized` / `registering maker:* IPC handlers` 后再让用户验收
- 原因：HMR 对 main/preload/IPC 注册不可靠；预打包 hash 过期后 renderer 会白屏/控制台红字
- Server（Docker 8788）仅在 server 代码变更时 rebuild；纯桌面 UI 改动不必动 Docker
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
- 注意：重启 Server **不等于**要重签 token（见「Token / 连接包」条款）；客户端旧连接不受影响

## AWB 会话注意

- AWB 会话 `remoteHostId === 'awb'`，模型/来源来自 Server catalog（`awb-server` 合成 ProviderView），不要用本机供应商空目录挡发送/选模型
- 切模型：只落本地 sessions 表，下次 cc-mgr spawn / send 的 createOpts 带上，不要当 AWB 主路径去调 `maker.setModel`
- 切权限：有 live Session 时走 `maker.setPermissionMode`；未 spawn 时只落库，首次发送由 createOpts 生效
- 「清除连接」只清本地 profile，**不会**自动删会话列表里的 AWB 历史会话；需要删会话时手动删或另做产品能力
