# Beatrice 客户端斜杠命令盘点（AWB）

> 扫描日期：2026-08-17。范围：聊天输入框 `/` 面板（应用、Agent、技能、插件）。
> 依据：仓库当前代码与 AWB 实测结果。

## 结论

AWB 产品模式不会过滤斜杠菜单。应用组完整名单为：

`plan`（能力允许时插到最前）+ `clear` / `cmd` / `goal` / `help` / `issue` / `jump-session` / `learn` / `review` / `workflows`

Agent 组另有 `/compact`、`/context`。技能和插件命令从 Server 加载。

| 状态 | 命令 | 说明 |
|---|---|---|
| 稳定可用 | `/help` `/clear` `/plan` `/goal` `/cmd` `/jump-session` `/workflows` | AWB 主链路已接通；`/workflows` 已完成运行期和重载后逐 agent 树验收 |
| 条件可用 | `/context` `/issue`；技能、插件 | `/context` 要求会话已经 spawn；`/issue` 要求管理端 GitLab 三项配置齐全；技能、插件要求 Server 已安装并启用对应资源 |
| 能用但体验未收口 | 手打 `/compact` | 仍作为普通用户消息发送并留下气泡；圆环才走静默压缩控制回合 |
| 已接 AWB，但闭环仍未验收 | `/review` `/learn` | `/review` 仍需确认 daemon 稳定后的连续创建；`/learn` 仍需完成“蒸馏→审查→应用→operator HOME”实测 |
| 明确不可用 | `/learn hub:<slug>` | AWB 产品模式没有 Cindy SkillHub 市场，controller 直接拒绝 |

`/workflows` 已对齐原版本地效果：运行期显示逐 agent 树，客户端重开后可从 Server 容器里的 `wf_*.json` 恢复。

## 菜单来源

`/` 面板合并四类命令。合并与派发在 `client/apps/desktop/src/renderer/lib/slashCommands.ts`。

| UI 分组 | `kind` | 来源 | AWB 会话 |
|---|---|---|---|
| 技能 | `agent-skill` | 个人或工作区 Claude skill | 走 Server `skill_list`，不扫本机目录 |
| 插件 | `agent-skill` + `source: plugin` | 已启用插件导出的命令 | 走 Server `plugin_list.commands` |
| 应用 | `desktop` | `DesktopCommandRegistry` | 全量列出，不按产品模式过滤 |
| Agent | `agent-builtin` | Claude 命令白名单 | 当前可见 `/compact`、`/context` |

同名命令优先级：技能 > 插件 > 应用 > Agent 内置。

关键文件：

| 路径 | 职责 |
|---|---|
| `client/apps/desktop/src/main/commands/builtins.ts` | 桌面命令注册与执行 |
| `client/apps/desktop/src/main/commands/registry.ts` | 桌面命令注册表 |
| `client/apps/desktop/src/renderer/lib/slashCommands.ts` | 多来源命令合并、加载与派发 |
| `client/apps/desktop/src/renderer/components/new-chat/SlashCommandPalette.tsx` | `/` 面板 UI |
| `client/apps/desktop/src/renderer/components/new-chat/planModeComposerCommand.ts` | 临时合成 `/plan` |
| `client/apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx` | renderer 拦截、命令回流与发送 |
| `client/packages/maker-core/src/agents/claude-code/commands.ts` | Claude 命令白名单 |
| `server/awb_server/models.py` | Server 宣告 `planMode`、`manualCompact` 等能力 |

发送顺序：

1. `/jump-session` 由 renderer 导航拦截。
2. `/context` 由 renderer 拦截，再向主进程查询上下文占用。
3. desktop 命令走 `maker:execute-desktop-command`；`/review` 走专用 `maker.startReview`。
4. `/compact`、技能和插件命令作为 Agent 输入发送。

## 应用组

| 命令 | AWB 下的实际行为 |
|---|---|
| `/plan` | 开关计划模式。ChatInput 在 `planMode.supported=true` 时临时插入，不进桌面命令注册表。切换后，有 live Session 立即生效；未 spawn 时落库，首次发送时带入 cc-mgr。 |
| `/help` | 插入帮助卡，列出当前加载到的命令。 |
| `/clear` | 清消息投影、输入队列、`cleared_at` 和本地 `sdkSessionId`，同时调用 `session_set_resume(resume_id=null)` 清 Server `sessions.resume_id`。下一条消息从新 Claude 上下文开始；不删除旧 Server session 行。 |
| `/cmd <命令>` | `awb://` 工作区走 Server `workspace_exec`。30 秒超时，stdout/stderr 各 64KB，结果显示在聊天卡片。它是一次性命令，不是交互 PTY。 |
| `/goal [条件]` | 使用本机 `GoalController` 管理当前 AWB 会话目标。续跑消息进入当前 cc-mgr Session；休眠恢复会按 `remoteHostId=awb` 重建会话，不把 `awb:<serverId>` 当 Claude uuid。无参打开目标弹窗，`clear/stop/off/cancel/reset/none` 清除目标。目标状态不跨客户端同步。 |
| `/issue [描述]` | 向当前 AWB 会话发送反馈整理指令。远端 Claude 通过桌面 HTTP 桥使用原版 `cindy_helper.submit_github_issue`；提交前仍弹确认卡。后端根据管理端配置向 GitLab 业务主仓建 issue。 |
| `/learn [说明]` | 从当前会话或自由文本蒸馏 skill。AWB 使用独立 `learn-<runId>` Server 工作区；完成后同步到本机 staging 供 diff 审查，用户应用后通过 `skill_install_package` 安装到当前 operator HOME。临时工作区清理，蒸馏会话保留。 |
| `/review [焦点]` | 为当前 AWB 会话创建独立、无记忆、只读评审会话。对话和附件来自桌面，git 证据走 Server `review_evidence`；评审会话继续使用 AWB 工作区。SSH 远程评审仍拒绝。 |
| `/workflows` | 打开右侧“后台任务”，聚焦当前会话最近一条 `local_workflow`。运行期逐 agent 树来自 cc-mgr 的 `workflow_progress`；重载后通过 Server `workflow_progress_get` 读取 operator `CLAUDE_CONFIG_DIR` 下的 `wf_*.json`。 |
| `/jump-session <id>` | 按桌面 sessionId 跳转。注册表里的 execute 为空，实际由 renderer 在发送前处理。 |

## Agent 组

| 命令 | AWB 下的实际行为 |
|---|---|
| `/compact [说明]` | 作为普通用户消息进入当前 live cc-mgr query，聊天中保留输入气泡。圆环压缩走 `inputCoordinator.compact()` 的静默控制回合，不插用户消息。产品主路径不使用 LEGACY `session_compact`。 |
| `/context` | 展示 system、tools、messages、free space 占用。有 live AWB Session 时走 cc-mgr `query/getContextUsage`；会话尚未 spawn 时提示先发一条消息。 |

## 动态命令

| 来源 | AWB 行为 |
|---|---|
| 技能 | Server `skill_list` 返回个人与工作区命令，选中后作为 prompt 发给 Claude |
| 插件命令 | Server `plugin_list.commands` 返回已启用插件命令 |
| `/learn hub:<slug>` | AWB 产品模式没有 Cindy SkillHub 市场，controller 明确拒绝 |
| `$` 幽灵命令 | 属于另一套面板，不计入本盘点 |

IM 机器人使用的 `/start`、`/model`、`/permission` 是另一套交互，也不计入聊天输入框 `/`。

## `/workflows` 数据链

Workflow 工具在父会话里表现为一个 `local_workflow` 任务，子 agent 明细来自两处：

| 场景 | 数据源 |
|---|---|
| 正在运行 | cc-mgr 的 `task_progress.workflow_progress`，经 maker-core translator 进入 `taskUpdates` |
| 客户端重开、事件内存已丢 | Server `workflow_progress_get` 读取 `<operator home>/.xdt-server/v1/claude-home/projects/<slug>/<sdkSessionId>/workflows/wf_*.json` |
| LEGACY TurnRuntime / SSE | `server/awb_server/stream_parse.py` 透传 `workflow_progress` |

界面效果：聊天区域显示 Workflow 摘要卡；右侧“后台任务”显示 phase、agent、状态、模型、最近工具和耗时。没有运行过 Workflow 的会话，面板为空。

## 不可用与未收口项

### 明确不可用

| 命令 | 原因 | 当前处理 |
|---|---|---|
| `/learn hub:<slug>` | AWB 产品模式没有 Cindy SkillHub 市场 | `LearnController` 检测到来源会话是 `awb://` 后直接拒绝，不进入蒸馏 |

### 已接 AWB，但仍算半成品

| 命令 | 已有能力 | 还缺什么 |
|---|---|---|
| `/review` | 能取当前对话、Server git 证据和附件快照，并创建 AWB 只读评审会话 | 曾在连续重启 cc-mgr / Server 后出现 `[REMOTE_DAEMON_CLOSED]`；还要在 daemon 稳定状态下连续创建多条评审会话回归，才能标为稳定可用 |
| `/learn` | 能用独立 `learn-*` 工作区蒸馏，多文件产物进入本机 diff 审查；应用时写当前 operator HOME；临时工作区清理、蒸馏会话保留 | async 目录解析问题已修，但还缺一次完整“蒸馏→审查→应用→确认 `$HOME/.claude/skills/<name>`”验收，因此不能写成稳定交付 |
| 手打 `/compact` | 能进入当前 live cc-mgr query并触发压缩 | 仍是普通用户消息，聊天里有 `/compact` 气泡；计划模式和新 query 下的行为也不如圆环清晰。若要统一体验，应拦截后复用圆环 `inputCoordinator.compact()` |

### 有前置条件，不算半成品

| 命令或来源 | 前置条件 | 条件不满足时 |
|---|---|---|
| `/context` | 当前 AWB 会话已有 live cc-mgr Session | 提示先发一条消息，不创建只为查询占用的空 Session |
| `/issue` | 管理端已配置 GitLab 地址、业务主仓路径和 Project Access Token | `cindy_helper.submit_github_issue` 返回 GitLab feedback 未配置错误 |
| 技能 | Server operator HOME 或当前工作区已有 skill | 菜单不显示对应命令 |
| 插件命令 | Server 已安装并启用插件 | 菜单不显示对应命令 |
| `/workflows` | 当前会话实际运行过 Workflow 工具 | 后台任务面板为空；这不是读取失败 |

### 实现边界

- `/workflows` 依赖 Claude Code 内部 `wf_*.json` 格式。文件不存在或 schema 变化时，reader 返回 null，界面退回事件流卡片。
- `/cmd` 是一次性隔离命令，不是 `/term` 交互 PTY。
- `/goal` 状态存在当前桌面客户端，不跨客户端同步。
