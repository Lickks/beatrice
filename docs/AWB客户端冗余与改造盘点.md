# Beatrice 客户端 AWB 冗余面与改造盘点

> 扫描日期：2026-08-16。范围：`client/apps/desktop`（renderer + main）。
> 依据：仓库实际代码实现，非臆想。AWB 产品模式（`client/apps/desktop/src/shared/awbProductMode.ts`）默认 ON。
> 更新：2026-08-17 按负责人逐条意见归档。

## 结论速览（负责人裁决）

| # | 项目 | 裁决 |
|---|---|---|
| 1 | 登录页云账号状态机 / 跳过登录 | **保留，不处理** |
| 2 | 「我的 Issue」页（/issues） | **改造 → 内网 GitLab**（方案见下） |
| 3 | 客户端自更新系统 | **改造 → 内网更新源**（方案见下） |
| 4 | 资源用量窗口入口 | 已解释位置；**待确认是否隐藏** |
| 5 | 「远程控制-我的设备」+ 被控横幅 | 已解释含义；**待确认是否隐藏** |

---

## 一、原版有、AWB 下完全没用，且当前仍显示

### 1. 登录页的云账号状态机与「跳过登录」 —— ✅ 保留

- 文件：`renderer/components/login/LoginPage.tsx`
- 现状：AWB 登录面板（server 地址 + 账号 + 密码）已是产品模式唯一登录面（`LoginPage.tsx:1238` `renderAwbLogin()` 优先返回并短路后面的状态机），原版整套云账号链路仍在代码里：邮箱/手机验证码（`renderIdentifier`）、Apple/Google/微信社交圆钮（`LoginSocialRow`）、企业 SSO（`renderSsoOrg`）、「跳过登录 → 本机模式」（`LoginSkipEntry`）。
- **裁决：不处理。** 原因是 `renderAwbLogin()` 已在运行时短路，用户实际看不到云账号链路；保留可降低改动面，也为未来非 AWB 场景留路。

### 2. 「我的 Issue」页（/issues） —— 🔧 改造：内网 GitLab

- 文件：`renderer/features/issue-tracker/IssueTrackerFeatureLayout.tsx`、`hooks/useMyIssues.ts`、`renderer/components/title-bar/MenuButton.tsx`、`renderer/components/layout/MainLayout.tsx:1022`
- 现状：列表数据源走 **Cindy 云 + GitHub 通道**（`useMyIssues.ts` 注释明示「main 侧有 60s TTL 缓存，不会真去打 GitHub」；页面提交入口 `prefillIssueCommandDraft()` 也依赖云身份）。AWB 身份是合成的 `awb:<operator>`（`main/authManager.ts:1695` `buildAwbOperatorUser`，无 Cindy 云账号）→ 当前页面打开是空列表 / 引导。
- **判断：能改造，且值得。** 公司内网 GitLab + 内网用户，正好是 GitLab 的典型场景。改造方案：

  **方案 A（推荐）：经 AWB Server 代理 GitLab API**
  - Server 侧（`server/awb_server/`）新增 `gitlab` 能力：admin 维护 GitLab 基础 URL + 只读 token（或 operator 个人 token，用 awbctl 管理），暴露 `issue_list` / `issue_create` RPC（复用现有 awb RPC 通道 `main/awb/ipc.ts` `awb:rpc`）。
  - 客户端：`useMyIssues` 数据源从「GitHub main 通道」换成「`awb.rpc('issue_list', …)`」；列表 UI（`IssueTrackerFeatureLayout` 的列表/刷新/空态）可整体复用，只换取数与提交语义。
  - 提交入口：`prefillIssueCommandDraft()` 预填的 `/issue` 命令改为 GitLab 语义（描述文案、项目路径），由 Claude 在 AWB 会话里经 Server 的 gitlab 工具创建 issue。
  - 优点：凭据集中 Server（与 AWB token 中心一致），内网 GitLab 不需要暴露给每台客户端；版本配套。
  
  **方案 B（轻量）：客户端直连内网 GitLab**
  - 客户端设置页加「GitLab 地址 + 个人访问令牌」，`useMyIssues` 直接调 GitLab REST API（用户在同一个内网，GitLab 可达）。
  - 优点：Server 零改动、改动集中客户端；缺点：令牌散落在每台客户端本地，且与 AWB 的 Server 中心模型不一致。

  影响面：`useMyIssues`、`IssueTrackerFeatureLayout`、`startIssueChat`/`prefillIssueCommandDraft`、`/issue` slash 命令语义、mac 菜单 `open-issues`（保留，指向改造后的页）。入口（左上角菜单 + mac 系统菜单）在改造落地前应保留（先让它能用，而不是先藏）。

### 3. 客户端自更新系统 —— 🔧 改造：内网更新源

- 文件：`main/updateService.ts`、`main/manifestService.ts`、`renderer/components/sidebar/UpdateBanner.tsx`、`renderer/components/title-bar/MenuButton.tsx`（「检查更新」）、`cindy-updater/`
- 现状：更新源是 **Cindy 官方 CDN manifest**（`manifestService.ts` 用 `clientEndpoints` 的 `cdnBaseUrl`）。本仓库是 fork，从不向该 CDN 发版 → 更新器只会「找不到更新」。
- **判断：能改造，且值得。** 内网用户 + 内网 GitLab，更新源换成公司内网即可让现有更新链路（banner、检查更新、下载、校验、重启）整体复活。

  **方案 A（推荐）：Server 作为客户端发布源**
  - Server 侧新增 `client_release` 配置：版本号、安装包 URL、sha256、更新说明；admin 在管理后台维护；走 awb 通道下发。
  - 客户端：`manifestService.getBaseUrl()` 在 AWB 模式下改为读 Server（`awb:get-client-release` IPC 或复用 awb http client），`updateService` 下载/校验/重启逻辑不变。
  - 理由：AWB 客户端与 Server 强配套，Server 是「当前该用哪个客户端版本」的最权威来源；安装包也可直接放 Server 静态目录（`server/awb_server/static/`），内网下载快。
  - 发布节奏：第一版可做**整包更新**（下载全量安装包 + sha256 校验 + 静默替换），`cindy-updater` 差分链路暂不接；发布不频繁时整包足够，省去差分复杂度。
  
  **方案 B（更简单）：内网静态文件服务器**
  - 把 manifest JSON + 安装包放内网静态目录，`getBaseUrl()` 改为内网 URL（构建期 env 注入）。
  - 优点：客户端改动最小；缺点：不自动跟随 Server 版本配套，需发布侧人工同步。

  影响面：`manifestService.ts`、`updateService.ts`（下载源）、`AwbOfflineBanner` 之外的更新 UI 全部保留。**改造前**建议先隐藏更新入口（`UpdateBanner` + 菜单「检查更新」+ 系统菜单 `check-for-updates`），避免用户点到「找不到更新」的假功能。

### 4. 资源用量窗口入口（左上角菜单） —— ❓ 待确认

**它在哪里**：窗口**左上角**有一个「≡」菜单按钮（`renderer/components/title-bar/MenuButton.tsx`，Windows/Linux 没有系统菜单，这个应用内菜单就是入口）。点开后菜单项：**设置 / 资源用量 / 帮助 / 问题反馈 / 检查更新**。
- 「资源用量」点击会打开一个**独立小窗口**（`resource-usage-window`），实时显示**本机**所有进程的 CPU / 内存 / GPU 表格，可排序、可终止进程。

**为什么说它对 AWB 无用**：这个窗口监控的是**本机进程**。AWB 模式下 Claude 任务跑在**远端 Server**，本机只跑客户端外壳；且 RSB 内的「资源用量」面板对 AWB 会话已明确显示「远程不可用」（`ResourceUsageBody.tsx:439` `isLocalSession` 判定）。所以这个独立窗口对 AWB 用户只剩「看本机进程」的价值，与产品无关。

**处理建议**：AWB 模式隐藏该菜单项（低风险、纯门禁）。等你确认。

### 5. 设置页「远程控制」里的「我的设备」+ 被控横幅 —— ❓ 待确认

**它在哪里 / 是什么意思**：设置页 tab「**远程控制**」（`renderer/components/settings/RemoteControlSection.tsx`）合并了两块功能：
1. **「我的设备」** = 原版「设备互联」（跨设备远程控制）：同一账号的**多台 Cindy 设备**互相控制——本机被控总开关、设备列表、允许哪台设备控制本机、重命名/删除等（`MyDevicesPanel.tsx`）。它依赖 **Cindy 云账号体系**。
2. **SSH 远程机器** = 管理 `~/.ssh/config` 主机（这个对 AWB **有用**，SSH 是 AWB 支持的第二种远程方式，应保留）。

- 「被控横幅」= 本机**正被另一台设备远程控制**时，聊天区上方显示的「正在被 <设备名> 控制 + 撤销」提示条（`renderer/features/remote-device/ControlledBanner.tsx`，`MainLayout.tsx:1489` 常驻挂载）。

**为什么说它对 AWB 无用**：AWB 没有 Cindy 云账号体系（合成 `awb:<operator>` 身份），「我的设备」面板要么空、要么无法工作；而创建 device-link 会话的入口**已被 AWB 隐藏**（`AddRemoteProjectDialog.tsx:97` `awbHideDeviceLinkEntry()`），被控场景也不会出现——横幅属于空挂载的旧逻辑。

**处理建议**：AWB 模式隐藏「我的设备」子块（保留 SSH 子块）+ 不挂 `ControlledBanner`。等你确认。

---

## 二、原版有、AWB 下用不到，但已正确隐藏（不用动）

| 功能 | 门禁位置 | 说明 |
|---|---|---|
| IM 机器人设置 tab | `awbHiddenSettingsTabs=['im-bot']`，`SettingsView.tsx:76` | 已隐藏 ✓ |
| 手机下载入口 | `UserInfoSection.tsx:93` `mobileDownloadEntry = isAwbProductModeEnabled() ? null : …` | 已隐藏 ✓ |
| Codex / Pi 新建入口 | `NewMakerDraftRoute.tsx:820` `hiddenSwitcherVendors`（`awbHiddenVendors()`） | 只留 Claude ✓ |
| 本机项目 / 本地空目录对话 | `requireRemoteWorkspace=true`，`NewMakerDraftRoute.tsx:2929/3841` + `FolderPickerPopover hideLocalWorkspaceActions` | 拦截 ✓ |
| 插件管理页 | `router.tsx:157` AWB 下换 `AwbClaudePluginPage`（远程插件） | 不走 Ghost ✓ |
| Skillhub 市场 | `features/skillhub/lib/marketAccess.ts` 仅 xd org 可见；AWB 合成身份是 personal → 自动不可见 | ✓ |
| 设置「工具密钥 / 第三方平台」旧 tab | 已从 `TAB_IDS` 移除（`renderer/lib/tabLabels.ts`） | ✓ |

---

## 三、AWB 模式能用、值得改造的实用功能

### 1. Skillhub / 插件管理合并（`/plugins` + `/skillhub`）

- 已做：`AwbClaudePluginPage`（远程装 Claude 插件到 operator HOME）+ skillhub「远程个人」安装目标（`features/skillhub/components/InstallTargetPicker.tsx:259` `awbConfigured` 分支）。
- 改造点：
  1. `/plugins`（AWB 插件页）与 `/skillhub`（技能页）两个入口合并为统一的「远程能力管理」。
  2. skillhub market 的可见性判定从「xd org」改为「AWB 已配置」——你们自己的 Server 就是市场（与 §一.2 的 GitLab 内网改造同思路：自建平台即市场/服务源）。

### 2. 自动任务 / Scheduler（`/cc-agent/scheduled`）

- 已做：`scheduler` 已 AWB 适配（`features/scheduler/components/ScheduleChips.tsx:32` 用 `resolveProductDialogueWorkingDir` 把任务绑到 AWB default 工作区）。这是原版功能里最完整的 AWB 适配。
- 改造点：任务执行结果回推客户端 / 通知闭环；UI 展示调度执行成本（可接 `AwbUsageSection` 的用量数据）。

### 3. 文件浏览器 + 终端（RSB 内置面板）

- 已做：两者都是 AWB-aware：
  - `features/right-sidebar/plugins/file-browser/FileBrowserBody.tsx:167` 按 `remoteHostId` 走远程文件树（AWB 走 Server fs RPC）。
  - `features/right-sidebar/plugins/terminal/TerminalTabBody.tsx:127` 明确「AWB workdir 是逻辑路径，main 开 WS /term」。
- 改造点：
  - 文件浏览器：加「上传 / 下载」「在 Server 上打开」操作（现在只有浏览）。
  - 终端：跟随当前会话工作区、在 Server 侧执行命令等。

### 4. Review / 代码审查面板（`features/right-sidebar/plugins/review`）

- 已做：`ReviewTabBody.tsx:462` `remoteTurnReviewAllowed = remoteHostId===null || isAwbRemoteHostId(...)`——**已专门为 AWB 放开**。上游功能里「专为 AWB 适配过」的证明。
- 改造点：作为招牌功能继续打磨（diff 展示、git apply 等）。

### 5. 用量面从设置 tab 提升为独立入口

- 已做：「用量和计费」设置 tab 的 AWB 用量页（`components/settings/AwbUsageSection.tsx`：7/30 天切换、6 统计卡、活跃热力图、按天堆叠柱、模型环图——最近提交都在改它）。
- 改造点：从「设置页 tab」提升为侧栏 / 顶栏独立入口，operator 随时看用量，不必进设置翻 tab。

---

## 四、行动清单（按负责人裁决整理）

**待做：**
1. **改造 /issues → 内网 GitLab**（§一.2）——推荐方案 A（Server 代理），先出 Server `gitlab` 能力 + 客户端数据源替换。
2. **改造自更新 → 内网更新源**（§一.3）——推荐方案 A（Server 作为客户端发布源，第一版整包更新）；改造完成前先隐藏更新入口。
3. **隐藏资源用量窗口菜单项**（§一.4）——待确认。
4. **隐藏「我的设备」子块 + 被控横幅**（§一.5）——待确认。

**后续优化（不急）：**
5. skillhub 市场可见性改「AWB 已配置」+ 插件/技能入口合并（§三.1）。
6. Scheduler 结果闭环（§三.2）；文件浏览器/终端增强（§三.3）；Review 打磨（§三.4）；用量入口提升（§三.5）。

> 改动涉及多文件、改变用户可见行为，按仓库规矩需先方案后动手。
