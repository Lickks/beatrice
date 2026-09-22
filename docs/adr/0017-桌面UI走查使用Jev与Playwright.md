# ADR-0017：桌面 UI 走查使用 Jev 与 Playwright

- 状态：Accepted
- 日期：2026-09-22
- 相关：ADR-0004（beatrice_ssh 工具）、[`docs/guides/测试规范.md`](../guides/测试规范.md)

## 背景

Beatrice 桌面是 Windows-only 的 Electron 客户端。走查分成两类：Agent 用模型临时探索真实
界面，以及仓库内可重复执行的自动化脚本。两类都通过 dev 实例开放的 CDP 操作真实 renderer，
但对模型决策、断言稳定性和应用生命周期的要求不同。

Jev Ultrafast `0.1.0` 使用 TypeSafe 模型选择动作，并在输入动作中调用 OpenAI-compatible
文本模型生成字段值。上游 `Agent(url, ...)` 固定创建、导航并关闭新 target，不适合已有的
Beatrice BrowserWindow；本机安装增加了 `jev-electron` 入口，附着现有主窗口并在退出时只 detach。

## 决策

1. **Agent 交互式走查默认使用 `jev-electron`。** Jev/TypeSafe 负责观察与选择动作，配置的
   文本模型只在 `TYPE_TEXT` 动作中生成字段值。常规走查运行完整循环；只验证模型决策时使用
   `--predict-only`。
2. **入口只附着现有主窗口。** 默认匹配 `http://localhost:5173/#/`，覆盖登录、设置和任务路由，
   同时排除语音浮层、资源用量窗口及 data URL。匹配必须唯一，否则拒绝运行。
3. **不创建、不导航、不关闭 BrowserWindow。** 附着模式不调用 `Target.createTarget`、
   `Page.navigate` 或 `Target.closeTarget`，退出只发送 `Target.detachFromTarget`。
4. **模型密钥只保存在用户级 Jev `.env`。** 仓库不保存 key；入口关闭 Harness 标题标记，并绕过
   loopback 与私网文本模型地址的系统代理。公网 TypeSafe 请求仍沿用系统代理。
5. **仓库内自动化脚本继续使用 Playwright。** 既有 `connectOverCDP` 脚本保留；可独立执行的
   新脚本首选 `_electron.launch()`，由框架管理应用生命周期并产出稳定断言。
6. **不引入 WebdriverIO、Selenium 或自定义 STDIO 驱动。** Jev 与 Playwright 已覆盖交互式模型
   走查和可重复脚本，不再增加运行时依赖与维护面。

## 影响

- 交互式 L4/CDP 走查由 Jev 模型执行，Browser Harness 只作为底层 CDP 传输与动作执行层。
- 仓库不新增依赖。Jev Ultrafast 安装在用户级工具目录，`playwright-core` 继续使用仓库已有版本。
- 断言口径仍要求落在可观察状态上；截图只作辅助证据，不替代状态断言。
