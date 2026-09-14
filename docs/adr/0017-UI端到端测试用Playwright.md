# ADR-0017：桌面 UI 端到端测试用 Playwright，不引 WebdriverIO / Selenium

- 状态：Accepted
- 日期：2026-09-14
- 相关：ADR-0004（beatrice_ssh 工具）、[`docs/guides/测试规范.md`](../guides/测试规范.md)

## 背景

Beatrice 桌面是 Windows-only 的 Electron 客户端。UI 走查长期靠手工点，直到 2026-09-11
才形成可复现的自动化路径：dev 实例带 `--remote-debugging-port=9222` 起，用
`client/packages/browser-control-runtime` 里已装的 `playwright-core` 走
`chromium.connectOverCDP` 驱动真实 IDE 窗口（新建项目、远程连接、文件树）。

Electron 官方自动化测试文档（`electronjs.org/docs/latest/tutorial/automated-testing`）给出
四条路线并声明 Electron 不再维护自己的测试方案：

1. WebdriverIO
2. Selenium + `electron-chromedriver`
3. Playwright（`_electron.launch()`，实验性 Electron 支持，自带 runner / TS / 截图）
4. 自定义 STDIO / IPC 驱动

要在规范里把 UI 走查固定成一条可复现的路径，就得先在这四条里做一次选型并留痕。

## 决策

**桌面 UI 端到端走查以 Playwright 为唯一框架**：

1. **已落地的走查（`connectOverCDP`）是主路径。** 直接复用 `browser-control-runtime`
   依赖里的 `playwright-core`，不新增依赖；dev 实例照现有隔离命令起，CDP 端口连上即驱动。
2. **可独立成脚本的新走查首选 `_electron.launch()`。** 让框架自己起停应用，省掉手工
   起 dev、手工连 CDP 的样板与状态泄漏。
3. **不引入 WebdriverIO 与 Selenium。** 两者都要 `electron-chromedriver` 等额外依赖，
   对 Windows-only 客户端没有收益；现有 CDP 路径覆盖同等场景。
4. **不引入自定义 STDIO 驱动。** 需要为被测应用写额外 RPC 代码，维护成本高于收益。
5. **不追求无头 CI 的 Electron E2E。** 客户端是 Windows 应用、在本机跑，本仓没有
   `.github/` CI 门禁，官方 CI 章节（xvfb / Travis / Jenkins）不适用。
6. Vercel `agent-browser` 的 Electron Skill 同样走 CDP，定位为可选的 agent 交互式调试
   入口，不作为标准驱动。

## 影响

- UI 走查的驱动方式固定，`docs/guides/测试规范.md` 第 4 节据此写。
- 不新增任何依赖；`playwright-core@1.60.0` 已在仓库内。
- 断言口径要求「落在可观察状态、不拿截图当验证」：截图会被缓存 / 连接状态影响而不稳定，
  要单独验证连接层行为时用独立判据（如 daemon ping），别只靠点刷新。
