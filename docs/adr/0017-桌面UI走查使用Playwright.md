# ADR-0017：桌面 UI 走查使用 Playwright

- 状态：Accepted
- 日期：2026-09-27
- 相关：ADR-0004（beatrice_ssh 工具）、[`docs/guides/测试规范.md`](../guides/测试规范.md)

## 背景

Beatrice 桌面是 Windows-only 的 Electron 客户端。走查分成两类：Agent 临时探索真实界面，
以及仓库内可重复执行的自动化脚本。两类都要操作真实 renderer，并把结论落在可观察的状态上。

dev 实例开着 CDP（默认 `9222`，`XDT_CDP_PORT` 可覆写），`client/node_modules` 里已有
`playwright-core`，不需要再装别的驱动。

## 决策

1. **Agent 交互式走查用 Playwright 附着 dev 实例。** 在本机临时目录写一次性脚本，
   `chromium.connectOverCDP('http://127.0.0.1:9222')`，从 `playwright-core` 取定位器、等待与截图。
2. **只附着现有主窗口。** 按 URL 前缀 `http://localhost:5173/#/` 选 page，排除语音浮层、
   资源用量窗口和 data URL。不新建、不关闭 BrowserWindow；需要换页面时在 renderer 里改
   `location.hash`。脚本结束用 `process.exit()` 断开，不调 `page.close()` / `context.close()`。
3. **仓库内自动化脚本同样用 Playwright。** 可独立执行的新脚本首选 `_electron.launch()`，由框架
   管理应用生命周期并产出稳定断言。
4. **不用裸 CDP、`cdp-eval.mjs`，不引入 WebdriverIO、Selenium 或模型驱动的走查工具。**
   Playwright 已覆盖两类场景，不再增加运行时依赖、模型额度与维护面。

## 影响

- 仓库不新增依赖，`playwright-core` 沿用 `browser-control-runtime` 带进来的版本。
- 走查脚本是一次性的，放本机临时目录，不进仓库。
- 断言口径要求落在可观察状态上；截图只作辅助证据，不替代状态断言。
