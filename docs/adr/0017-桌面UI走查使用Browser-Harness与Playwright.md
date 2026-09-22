# ADR-0017：桌面 UI 走查使用 Browser Harness 与 Playwright

- 状态：Accepted
- 日期：2026-09-22
- 相关：ADR-0004（beatrice_ssh 工具）、[`docs/guides/测试规范.md`](../guides/测试规范.md)

## 背景

Beatrice 桌面是 Windows-only 的 Electron 客户端。走查分成两类：Agent 临时探索真实界面，
以及仓库内可重复执行的自动化脚本。两类都通过 dev 实例开放的 CDP 操作真实 renderer，但对
交互效率、断言稳定性和依赖位置的要求不同。

Jev Ultrafast `0.1.0` 随附的 `browser-harness 0.1.13` 支持用 `BU_CDP_URL` 连接浏览器级
CDP endpoint，并能从 `Target.getTargets` 选择现有 renderer。Jev 自身的 `Agent` 则会创建、
导航并关闭新 target，不适合走查已有的 Beatrice BrowserWindow。

## 决策

1. **Agent 交互式走查默认使用 Browser Harness。** 它作为 Jev Ultrafast 用户级工具安装，
   用 `BU_CDP_URL=http://127.0.0.1:<port>` 连接现有 dev，再按 URL 中的 `#/cc-agent`
   精确选择主窗口。设置 `BH_TAB_MARKER=0`，不得改窗口标题；设置 `NO_PROXY`，保证 Python
   不把 loopback CDP 发给 Windows 系统代理。
2. **不设置 `BU_NAME`。** 命名 daemon 会尝试创建专属 Chrome tab，而 Electron 对该路径返回
   `Not supported`。切换 dev/CDP 端口前先执行 `browser-harness --reload`，再启动默认 daemon。
3. **不使用 Jev `Agent` 走查 Beatrice。** 它的新 target 没有当前 BrowserWindow 的 preload、
   登录态与窗口状态，验证的不是用户正在使用的界面。
4. **仓库内自动化脚本继续使用 Playwright。** 既有 `connectOverCDP` 脚本保留；可独立执行的
   新脚本首选 `_electron.launch()`，由框架管理应用生命周期并产出稳定断言。
5. **不引入 WebdriverIO、Selenium 或自定义 STDIO 驱动。** 现有两条 CDP 路径已覆盖交互式
   走查和可重复脚本，不再增加运行时依赖与维护面。
6. **不追求无头 CI 的 Electron E2E。** 客户端是 Windows 应用并在本机运行，L4 结论落在
   可观察状态上，不以截图替代断言。

## 影响

- 交互式 CDP 操作统一从 Jev 工具链的 `browser-harness` 进入；Playwright 只负责仓库自动化脚本。
- 仓库不新增依赖。Jev Ultrafast 安装在用户级工具目录，`playwright-core` 继续使用仓库已有版本。
- 连接 dev 时使用默认 daemon，按实际 CDP 端口设置 `BU_CDP_URL`，并精确筛选主窗口。
- 断言口径仍要求落在可观察状态上；截图只作辅助证据，不替代状态断言。
