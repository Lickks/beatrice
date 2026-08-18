# Beatrice 客户端斜杠命令盘点（AWB）

> 扫描日期：2026-08-18。范围：聊天输入框 `/` 面板（应用、Agent、技能、插件）。
> 只记录当前仍不可用、依赖外部条件或存在实现边界的项目。

## 当前结论

当前代码中没有其它“菜单显示但 AWB 执行链缺失”的斜杠命令。

| 状态 | 命令或来源 | 说明 |
|---|---|---|
| 不可用 | `/learn hub:<slug>` | AWB 产品模式没有 Cindy SkillHub 市场；来源会话为 `awb://` 时，`LearnController` 明确拒绝 |
| 条件可用 | `/plan` | 取决于 Agent capability 和设置锁定状态 |
| 条件可用 | `/goal` | 要求当前已经创建会话并取得 sessionId |
| 条件可用 | `/context` | 要求 Claude 运行时存在可查询或可恢复的 cc-mgr Session |
| 条件可用 | `/issue` | 要求 GitLab 地址、业务主仓路径和 Project Access Token 配置齐全 |
| 条件可用 | 技能命令 | 要求 Server operator HOME 或当前工作区存在可发现的 skill |
| 条件可用 | 插件命令 | 要求插件已安装、启用并声明 slash command |

## 不可用项

### `/learn hub:<slug>`

AWB 产品模式没有 Cindy SkillHub 市场。`LearnController` 检测到来源会话是 `awb://` 后抛出 `INVALID_PARAMS`，不进入蒸馏。

相关代码：

- `client/apps/desktop/src/main/learn-host/controller.ts`
- `client/apps/desktop/src/main/commands/builtins.ts`

## 条件项

| 命令或来源 | 前置条件 | 条件不满足时 |
|---|---|---|
| `/plan` | 当前 Agent capability 声明支持 plan mode，且设置未锁定 | 不向 `/` 菜单注入 `/plan` |
| `/goal` | 当前已经创建会话并取得 sessionId | 返回用法或无会话提示，不创建游离目标 |
| `/context` | 当前是支持 context usage 的 Claude 运行时；AWB 会话存在可查询或可恢复的 cc-mgr Session | 提示先发一条消息；Codex 不提供该命令 |
| `/issue` | 管理端同时配置 GitLab 地址、业务主仓路径和 Project Access Token | Server 返回 `gitlab_not_configured` |
| 技能命令 | Server operator HOME 或当前工作区存在可发现的 skill | 菜单不显示对应命令 |
| 插件命令 | Server 已安装、启用插件，且插件声明 slash command | 菜单不显示对应命令 |
| `/workflows` | 当前会话实际运行过 Workflow 工具 | 后台任务面板为空 |

## 实现边界

- `/workflows` 依赖 Claude Code 内部 `wf_*.json` 格式。文件不存在或 schema 变化时，reader 返回 null，界面退回事件流卡片。
- `/cmd` 是一次性隔离命令，不是 `/term` 交互 PTY。
- `/goal` 状态存在当前桌面客户端，不跨客户端同步。
- `/learn` 清理临时 Server 工作区采用尽力而为策略；删除失败可能残留 `learn-*` 工作区。

## 测试缺口

以下链路已有单元或模块测试，但缺少连接真实 AWB Server 的自动化 E2E：

- `/learn` 从蒸馏、审查、应用到临时工作区清理的完整流程。
- `/review` 从 UI 启动到展示评审结果的完整流程。
- `/issue` 从确认卡到 GitLab 创建 issue 的完整流程。
- 手动输入 `/compact` 后由 Claude SDK 执行压缩。
- `/context` 查询真实 cc-mgr Session 的上下文占用。
