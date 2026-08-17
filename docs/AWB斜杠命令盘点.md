# Beatrice 客户端斜杠命令盘点（AWB）

> 扫描日期：2026-08-17。范围：聊天输入框 `/` 面板（「应用」组 + Agent / 技能 / 插件）。
> 依据：仓库实际代码，不是帮助文档原文。帮助卡 `client/apps/desktop/help-knowledge/commands.md` 比代码少列了 `/plan`、`/review`。
> 状态：**只盘点，未改代码。** 藏坏命令还是先改 `/cmd` `/context` `/compact`，等拍板。

## 结论速览

`/` 的「应用」组来自桌面 `DesktopCommandRegistry`。`AWB_PRODUCT_MODE` **不过滤**这条名单，所以菜单里有 ≠ AWB 会话里真能跑。

截图只露出前 6 条。完整「应用」组按字母序是：

`plan`（能力允许时插到最前）+ `clear` / `cmd` / `goal` / `help` / `issue` / `jump-session` / `learn` / `review` / `workflows`

后 4 条在 320×~400px 面板下面，要往下滚。

| 分类 | 命令 |
|---|---|
| 现在就能用 | `/help` `/clear` `/plan` `/goal` `/jump-session`；`/workflows` 当本机面板开关；`/compact`（手打和圆环都能压，圆环更稳）；技能 / 插件 |
| 菜单有、AWB 基本坏 | `/cmd` `/context` `/review` `/learn` `/issue` |
| 半可用，可改成真可用 | `/cmd` `/context` `/learn` `/review` `/issue` `/workflows`（若要看 Server 任务） |
| 能用，体验可再收 | 手打 `/compact`：已经打进同一条 live query，可改成走圆环那套静默控制回合，别当普通用户消息发出去 |

`/help`、`/clear`、`/jump-session`、`/plan`、`/goal` 没有必要为 AWB 再造一轮。

---

## 菜单从哪来

`/` 是四源合并，不是一张死表。合并与派发在 `client/apps/desktop/src/renderer/lib/slashCommands.ts`。

| 分组（UI） | `kind` | 来源 | AWB 会话怎么取 |
|---|---|---|---|
| 技能 | `agent-skill` | 本机 `~/.claude`，或 AWB `skill_list` | 走 Server，不扫本机 |
| 插件 | `agent-skill` + `source: plugin` | AWB `plugin_list.commands` | 只有 `workingDir` 以 `awb://` 开头才出现 |
| 应用 | `desktop` | 主进程 `DesktopCommandRegistry` | **全量列出，不过滤** |
| Agent | `agent-builtin` | Claude 白名单 | 仍用本机 Claude 白名单（无 `deviceId`，不走设备互联隧道） |

同名冲突优先级：**技能 > 插件 > 应用 > Agent 内置**。

关键文件：

| 路径 | 职责 |
|---|---|
| `client/apps/desktop/src/main/commands/builtins.ts` | 桌面内置命令注册与执行 |
| `client/apps/desktop/src/main/commands/registry.ts` | 注册表 |
| `client/apps/desktop/src/renderer/lib/slashCommands.ts` | 四源合并、load、dispatch |
| `client/apps/desktop/src/renderer/components/new-chat/SlashCommandPalette.tsx` | `/` 面板 UI |
| `client/apps/desktop/src/renderer/components/new-chat/planModeComposerCommand.ts` | `/plan` 合成项 |
| `client/apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx` | 发送时拦截与回流处理 |
| `client/packages/maker-core/src/agents/claude-code/commands.ts` | Agent 白名单 `/compact` `/context` |
| `server/awb_server/models.py` `agent_capabilities()` | Server 宣告 `planMode` / `manualCompact` |

`AWB_PRODUCT_MODE`（`client/apps/desktop/src/shared/awbProductMode.ts`）只藏 Codex/Pi、设备互联建会话、本机工作区这类入口，**不管斜杠菜单**。`listDesktopCommands` 返回全表。

发送顺序：

1. `/jump-session` — renderer 导航拦截
2. `/context` — renderer 先拦，再问主进程占用图
3. desktop 命中 — IPC `maker:execute-desktop-command`（`/review` 特例走 `maker.startReview`）
4. 其余（含 `/compact`、技能、插件）— 原文当 prompt 发给 Agent

---

## 每条命令做什么

### 应用组（桌面内置）

| 命令 | 作用 | 执行路径 |
|---|---|---|
| `/plan` | 开关计划模式。不进注册表，ChatInput 在 `planMode.supported === true` 时临时插入。选中后删掉输入框里的 `/plan`，只切模式。 | 不走 `executeDesktopCommand`。AWB Server 已声明 `planMode.supported=true`；切模式走 `maker.setPlanMode`（有 live Session 立即生效，未 spawn 只落库，下次 cc-mgr spawn / send 带上）。 |
| `/help` | 弹出帮助卡，列出当前菜单里所有命令。 | 广播 → renderer `insertSystemCard('help')` |
| `/clear` | 原地清空当前会话上下文，不新建、不切走。清桌面消息、队列、`cleared_at`，并把本地 `sdkSessionId` 置空（AWB 里这是 `awb:<serverId>` 绑定）。下次发送会 `session_create` 一条新的 Server session，桌面侧不会续上旧 Claude 上下文。不删 Server 上旧 session 行，也不清那边的 `resume_id`。 | 广播 → `clearSession()` → `INPUT_CLEAR_SESSION` |
| `/cmd <命令>` | 在会话工作目录跑一条 shell。Windows `cmd.exe`，其它 `/bin/sh`。30s 超时，stdout/stderr 各 64KB。 | 有 `deviceId` 走设备互联 `desktop-cmd:run`；否则本机 `spawn`。AWB 没有 `deviceId`。 |
| `/goal [条件]` | 给当前会话挂跨回合续跑目标。无参弹窗；`/goal clear\|stop\|off\|cancel\|reset\|none` 清除。 | AWB 没有 `deviceId`，走本机 `GoalController`。续跑 `session.send` 打进当前 live cc-mgr Session，和聊天同一条路。休眠恢复走 `restoreSessionForGoal`：有 live Session 直接用；没有就按 `remoteHostId=awb` / `awb-server` 再 `createSession`，且不会把 `awb:<serverId>` 误当 Claude resume uuid。 |
| `/issue [描述]` | 往当前会话塞「整理反馈并提交 GitHub issue」指令。真正提交靠本机 in-process 工具 `submit_github_issue`。从 Issue 页预填时会把工作区打回本机。 | 只回发起窗口 → `handleSend(issueAgent.command.instruction)` |
| `/learn [说明]` | 从当前对话、自由文本或 `hub:<slug>` 蒸馏 skill。证据、暂存、落盘都在本机 `~/.agents/skills`。 | 本机 `LearnController`；设备互联走 `learn:start` |
| `/review [焦点]` | 另开一个无记忆、只读评审会话。注册表 `execute()` 会抛错；真入口是 `maker.startReview()`。 | 设备互联 toast 拦截；AWB 没拦，但仍是本机评审会话 |
| `/workflows` | 打开右侧「后台任务」，看 Workflow 子任务树。原生 Claude `/workflows` 在非交互 SDK 里不可用，桌面自己拦。 | 广播 → 开本机右侧栏 |
| `/jump-session <id>` | 按 sessionId 跳任务。注册表 execute 是空的，只为出现在菜单里。 | 发送前 `tryHandleNavigationCommand` |

### Agent 组（Claude 白名单）

| 命令 | 作用 | 执行路径 |
|---|---|---|
| `/compact [说明]` | 让 Claude 压缩历史。手打和圆环都打进同一条 live cc-mgr query，不是两套后端。 | 手打：当普通用户消息发出去，聊天里看得见，可带说明。圆环：`inputCoordinator.compact()` 静默控制回合，不插用户气泡。`session_compact` 是 LEGACY TurnRuntime，不是产品圆环。 |
| `/context` | 画上下文占用图（system / tools / messages / 空闲）。 | renderer 拦截后调 `GET_CONTEXT_USAGE`。AWB 这条 IPC **写死拒绝**。 |

Codex / Pi 的 Agent 白名单是空的。AWB 产品模式只跑 Claude，所以菜单里能看到这两条。

### 动态项（同一份 `/`，不是桌面内置）

| 来源 | 作用 | AWB |
|---|---|---|
| 技能 | 个人 / 工作区 skill，选中后把 `/名字` 当 prompt 发给 Claude | Server `skill_list`，正路 |
| 插件命令 | 已启用插件导出的 slash | Server `plugin_list.commands`，正路 |
| `$` 幽灵命令 | 另一套面板，不是 `/` | 扫本机 ghost，AWB 不该当产品能力 |

IM 机器人那套 `/start` `/model` `/permission` 是另一块界面，跟聊天输入框这个 `/` 无关。

---

## AWB 下怎么分

判定口径：`remoteHostId === 'awb'`，**没有** `deviceLinkDeviceId`。桌面命令只有带 `deviceId` 才会隧道到对面；AWB 因此走本机分支。工作目录是逻辑路径 `awb://<workspace>`，不是本机真实目录。

### 现在就能用

| 命令 | 原因 |
|---|---|
| `/help` | 纯本机 UI |
| `/clear` | 清桌面上下文，并把本地 `sdkSessionId`（`awb:<serverId>`）置空；下次发送会新建 Server session，桌面侧不续旧 Claude 上下文。不删 Server 旧行，也不清那边的 `resume_id` |
| `/plan` | Server `agent_capabilities.planMode.supported = true`；`maker.setPlanMode` 已接上。桌面 fallback catalog 默认 `false`，但活目录以 Server 为准，所以 AWB 会话里看得到 `/plan` |
| `/goal` | 本机 `GoalController` 已接 AWB：设目标、续跑、暂停/恢复都打当前 cc-mgr Session。目标状态存在本机桌面进程/库里，换机不同步，但不影响这台客户端上能用 |
| `/jump-session` | 只跳本机侧栏 |
| `/workflows` | 只开本机右侧栏；没有 workflow 数据时也只是空列表 |
| `/compact` | 手打和圆环都进同一条 live cc-mgr query。手打会在聊天里留一条用户消息，还可以带说明；圆环走静默控制回合，不插气泡。日常点圆环更稳 |
| 技能 / 插件 | 列表和执行都在 Server / 容器 HOME |

### 菜单有，AWB 下基本是坏的

| 命令 | 实际会怎样 |
|---|---|
| `/cmd` | 没有 `deviceId`，主进程用 `awb://工作区` 当本机 cwd 去 `spawn`。路径不存在，命令失败。`CCAgentSessionView` 注释写明：没 deviceId 就会拿远程路径在本机跑。 |
| `/context` | 主进程直接抛 `UNSUPPORTED_CAPABILITY`：「Context usage is not available for Agent Workbench Server sessions」。避免误走 SSH/本机 spawn。 |
| `/review` | 设备互联会 toast 拦截；AWB 会放行，但开出来的是本机只读评审会话，不是 Server 工作区。 |
| `/learn` | 蒸馏、暂存、skill 都落本机 `~/.agents/skills`，不是 operator HOME。 |
| `/issue` | 提示词能发进 AWB 会话，但 `submit_github_issue` 是本机 in-process MCP（`type: 'sdk'`）。远程 Claude 启动时这类 MCP 会被丢掉，所以聊得起来、提交走不通。Issue 页预填还会把工作区打回本机。 |

### 半可用，改一改能变成真可用

| 命令 | 现在卡在哪 | 改造方向 |
|---|---|---|
| `/cmd` | 执行面在本机，cwd 是逻辑路径 | Server RPC：在 operator 工作区真实路径里跑，超时/截断语义对齐现有 `runShellCommand`。设备互联已有 `desktop-cmd:run` 先例。 |
| `/context` | 明确拒 AWB | Server 若能吐 token 分项（system / tools / messages / free），桌面那张占用卡可直接复用。圆环已经在用 Server catalog 的窗口大小，缺的是分项拆解。 |
| 手打 `/compact` | 已经打进同一条 live query，但当普通用户消息发出去：进聊天记录、计划模式开着时行为更含糊。空 query / 新 resume 时手打和圆环都可能打空 | 拦截斜杠，改走圆环那套 `inputCoordinator.compact()` 静默控制回合。不要并进 LEGACY `session_compact` |
| `/learn` | 整条管线都是 Cindy 本机 | 证据从 AWB 会话取，skill 写进 operator HOME，审查 diff 仍可留在桌面。 |
| `/review` | `startReview` 默认开本机会话 | 评审会话也建成 `remoteHostId=awb`，cwd 用同一个 `awb://` 工作区，权限锁只读。 |
| `/issue` | 提示词在 AWB，提交工具不在 AWB | 两条路：给 AWB 桥一条可序列化的提交 RPC（内网 GitLab / 反馈通道）；或者 `/issue` 在 AWB 下改走本机旁路会话，只负责交 issue，不混进当前远程对话。 |
| `/workflows` | UI 可用，数据取决于 AWB Claude 会不会打出 Workflow 子任务 | 若要「看 Server 上的后台任务」，得另接 Server 任务表，不能只扫本机 `taskUpdates`。 |

---

## 和截图的对应关系

聊天输入 `/` 看到的 6 条：

| 命令 | AWB |
|---|---|
| `plan` | 能用 |
| `clear` | 能用 |
| `cmd` | 基本不可用 |
| `goal` | 能用：本机 GoalController 续跑当前 AWB cc-mgr 会话 |
| `help` | 能用 |
| `issue` | 半截：能开场，不能提交 |

没露出来的 4 条：

| 命令 | AWB |
|---|---|
| `jump-session` | 能用 |
| `learn` | 会跑到本机，语义不对 |
| `review` | 会跑到本机，语义不对 |
| `workflows` | 当面板开关能用 |

Agent 组：手打 `/compact` 能用，但会当普通消息发出去，不如点圆环稳；`/context` 现在是硬拒绝。

---

## 不改什么（本次文档范围）

- 不藏菜单、不改派发、不改 Server RPC。
- 不把 IM 机器人斜杠、`$` 幽灵命令、手机 `composerPalette` 算进这份聊天 `/` 名单。
- 不把「菜单里有」写成产品已交付。

## 下一步（等拍板）

1. **先藏**：AWB 会话里把 `/cmd` `/context` `/review` `/learn` `/issue` 从菜单拿掉或标不可用，避免点到假功能。
2. **先改三条短路径**：`/cmd` → Server 工作区 RPC；`/context` → Server token 分项；手打 `/compact` 拦截后走圆环那套静默压缩，不要当普通用户消息发出去。
3. **后改产品能力**：`/goal` 状态上 Server；`/learn` 落到 operator HOME；`/review` 建成 AWB 只读会话；`/issue` 跟内网 GitLab 方案一起做。
