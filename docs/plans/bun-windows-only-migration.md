# Bun 全面迁移与 Windows-only 收口计划

**目标：** Beatrice 仓库的 JavaScript/TypeScript 包管理统一为 bun，并把客户端产品支持面收成唯一的 `win32-x64`，删除 iOS、macOS、Linux、Android 设备自动化相关的依赖、源码入口、CI、打包与维护文档。
**目标状态：** Windows 开发、测试、Admin UI 构建、客户端打包、离线导出全部走 bun；仓库没有本仓包管理语义的 pnpm/npm/npx/corepack 入口；依赖树只安装 Windows x64 需要的 optional 包；活跃文档只描述 Windows x64 现状。
**技术栈 / 上下文：** Bun 1.3.14、Node.js 22、Electron 41、Electron Forge、Vite/Vitest。正式客户端产物事实源是 `out/Beatrice-win32-x64`，历史版本也只有 `win32-x64`。

## 文档边界

本文档是执行地图；`/goal` 提示词是执行契约。本文档保留目标设计、任务拆分、对象/路径映射、分工和阶段；First action、Done when、Stop if、token budget 以 `/goal` 为准。

本计划完成后删除本文档。`docs/plans/` 只放在办方案，不保留完成历史。

## 固定约束

- 禁止使用批量迁移脚本、AST 自动改写脚本或正则批量替换脚本；逐处判断语义后修改。
- 禁止做兼容性操作，禁止写 fallback/default/unknown，禁止新旧双读、旧路径 re-export、双写或间接适配；直接删除旧入口并修改真实调用路径。
- 必须启用多个子 agent，按互不重叠的模块或目录并行处理；主 agent 负责共享文件、依赖树、lockfile、Forge 配置、冲突整合和最终一致性检查。
- 必须按计划一次性推进到最终验收，不做一步就停下来确认；只有触发 `/goal` Stop if 才能停止。
- 所有改动在新建 `task/*` worktree 中完成。一个逻辑单元一次中文 commit；最后 rebase 到最新 `Beatrice`、重新验证、`--ff-only` 合回、删除 worktree 和任务分支。
- 禁止 `git stash`，禁止全量 client typecheck、desktop typecheck 和全量 client 单测；只跑改动文件的定向测试和受影响的非 desktop 单包 typecheck。
- Docker/Admin UI 镜像只在远程测试机以验证专用 tag 构建，不重启或覆盖共享 lab；Electron、Windows 安装包和 UI 只在本机验证。
- 不改历史 `CHANGELOG.md` 叙事中的原命令；历史记录是当时事实。活跃 `1.2.0` 未发版段可按当前事实更新。
- 不把第三方生态名词当成本仓包管理残留：npm registry、npm package、Node 模板禁止执行 `npm install` 的安全规则、用户任务中的任意命令文本均可存在。

## 目标结构

### 包管理与安装

- `client/package.json` 固定 `packageManager: bun@1.3.14`，workspace 只包含 Windows 产品实际依赖的包。
- `client/bun.lock` 是客户端唯一锁文件；Admin UI 仅保留 `server/control-plane/frontend/bun.lock`。
- `client/bunfig.toml` 固定 hoisted 布局；`client/scripts/bun-install.mjs` 是唯一 client 安装入口。
- 安装目标固定 `--os=win32 --cpu=x64`，不再安装 darwin/linux/arm64 optional 包。
- CI、开发启动、依赖修复、第三方 notices、离线导出和文档全部调用 `bun run install:deps` 或明确的 `bun run ...`。

### Windows 客户端

- `client/apps/desktop/scripts/ci/package-lib.mjs` 只接受 `win32/x64`。
- `client/apps/desktop/scripts/package-desktop.mjs` 只打 Windows x64，并用 bun 运行本地 Electron Forge，不调用 npx。
- `client/apps/desktop/forge.config.ts` 只保留 Windows maker、Windows 资源、Windows native 模块和 `win32-x64` 校验。
- Windows 安装包仍只走 `bun run release:package`，产出 `out/Beatrice-win32-x64` 和官方 NSIS 产物。

### 退役平台能力

- 删除 macOS/Linux 打包、签名、公证、DMG、Swift helper、非 Windows sqlite-vec 二进制及对应测试/文档。
- 删除 iOS Simulator workspace、desktop IPC/preload/renderer/main 接线、MCP 能力、WDA/sidecar 资源、CI、测试与文档。
- 删除 Android 设备自动化能力：Platform Tools 下载/打包、ADB 资源、desktop handler/UI、MCP 实现、测试与 notices。
- 删除只为上述平台存在的依赖和 scripts，重新生成 bun lockfile 和 Windows notices。
- 不删除 Linux Server/execution-node 运行时；“Windows-only”只约束桌面客户端产品，不影响 Server 在 Linux 容器中的生产部署。

### 文档

- 根 `AGENTS.md`、client README/CONTRIBUTING、`docs/guides/`、`docs/release/发版说明.md`、`client/docs/dev-rules/`、依赖补丁说明、脚本 usage/error 文案只描述 bun + Windows x64。
- 删除纯 iOS/macOS/Android/Linux desktop 文档；共享文档删除相应章节和交叉链接。
- 生成型文档必须修改生成器后重生成，不直接只改产物。

## 依赖规则

- 允许：bun 负责本仓安装、workspace 调度与本地 bin；Node/Electron 继续执行 Node shebang、主进程和原生模块，不强制改成 bun runtime。
- 允许：Docker 通过 npm registry 获取 bun 或 Claude Code，因为这是引导 bun/安装第三方 CLI，不是本仓依赖管理。
- 允许：`packages/lizi-mcps/src/lsp/installer/npm-installer.ts` 为用户安装外部 LSP server；保留 `NpmInstaller` 名称与 npm 行为。
- 允许：Server execution-node 暴露 Node/npm/corepack 给 agent 操作任意外部项目；它不是 Linux 桌面包管理链。
- 允许：外部项目识别、安全策略、命令分类、路径识别、测试夹具中的 npm/pnpm/yarn/npx 字符串；这些是用户项目兼容或安全输入。
- 禁止：仓库脚本、CI、Docker 的本仓构建、release、dev、测试命令通过 pnpm/npm/npx/corepack 调本仓 workspace 或本地 bin。
- 禁止：`pnpm-lock.yaml`、`package-lock.json`、`.npmrc`、`pnpm-workspace.yaml`、pnpm invocation helper、npm client 安装指引重新出现。
- 禁止：为了保留已退役平台而继续安装跨平台 optional 依赖、保留 workspace 依赖或生成 notices。

## 命名规则

- 安装入口统一叫 `install:deps`；文档命令统一写 `bun run <script>`。
- 本地 workspace binary 统一写 `bun run --cwd <目录> <binary>`；workspace script 统一写 `bun run --filter <package> <script>`。
- 平台键只出现 `win32-x64`；安装目标函数不再叫 `supportedArchitectures`，改为明确的 Windows install target 名称。
- 只剩 Windows 的函数、数组和错误消息不保留 `platform`/`arch` 可选分支；直接表达 Windows x64 契约。

## 任务映射

| 当前 | 目标 | 说明 |
|---|---|---|
| `task/bun-install-matrix` 的跨平台矩阵 | 审计后只复用 install wrapper、CI 统一入口、无效 override 守卫 | 不直接合并该分支；其 darwin/linux/arm64 矩阵与新目标冲突 |
| `SUPPORTED_ARCHITECTURES` 三 OS × 两 CPU | Windows x64 单目标 | bun install 只带 `--os=win32 --cpu=x64` |
| CI 的 Linux unit/verify/git-integration + Windows unit | Windows runner 上的定向检查与单测门禁 | 删除非 Windows runner，不改跑被禁的 desktop 全量测试 |
| `npx electron-forge make` | bun 调本地 `electron-forge` | 不经 npm runner |
| `client/apps/desktop/cindy-updater/pnpm-lock.yaml` | bun lock 或纳入根 workspace | Windows updater 是活跃嵌套包，不能遗漏 |
| `@cindy/ios-simulator-runtime` 及桌面/MCP 接线 | 删除 | 包、workspace 依赖、UI/IPC、WDA/sidecar、测试、文档同删 |
| Android Platform Tools + Android MCP/UI | 删除 | 用户已明确不用 Android 设备自动化，即使它目前打进 Windows 包也下架 |
| macOS/Linux package/sign/notarize/helper | 删除 | `release:package` 只接受 win32-x64 |
| pnpm/npm/npx 活跃命令和提示 | bun 等价命令或删除 | 历史 CHANGELOG、外部安装能力、命令解析夹具按例外保留 |
| pnpm patch 维护说明 | bun patchedDependencies 维护流程 | 以 bun 1.3.14 实际支持的命令/格式为准，不凭记忆造命令 |

## 子 Agent 并行计划

| 子 agent | Scope | 禁止触碰 | 主要任务 |
|---|---|---|---|
| A：包管理与 CI | `client/scripts/**`、`client/.github/workflows/**` | package manifests、lockfile、Forge、产品源码 | Windows-only 安装入口、CI、脚本测试、帮助串 |
| B：移动能力退役 | `client/packages/ios-simulator-runtime/**`、`client/packages/lizi-mcps/src/{ios-simulator,android}/**`、desktop 对应 main/preload/renderer/shared 文件 | manifests、lockfile、Forge、docs | 删除 iOS/Android 能力和引用；列出共享文件交主 agent 处理 |
| C：平台打包退役 | macOS/Linux 专属 native/resources/scripts/tests | Forge、package manifests、lockfile、docs | 删除签名/公证/DMG/helper/非 Windows native 资源 |
| D：文档清理 | `docs/**`、`client/docs/**`、README/CONTRIBUTING、错误/usage 清单 | 源码、manifests、lockfile | 删除平台文档、改 bun 命令；对生成文档只报生成器位置 |
| 主 agent | `package.json`、`bun.lock`、`bunfig.toml`、`forge.config.ts`、共享 barrel/config、AGENTS、整合测试 | 无 | 依赖树与共享引用收口、生成物重建、验证、commit、rebase/ff、清理 |

子 agent 不得在同一文件并行写入。共享文件由主 agent 单点修改。

## 实施计划

### Phase 1：基线扫描与分支处理

- [ ] 新建独立 task worktree；读取本计划、根/客户端 AGENTS、测试规范、发版说明。
- [ ] 统计并记录：活跃 pnpm/npm/npx/corepack 调用、旧 lock/config、非 Windows workspace、CI job、package script、Forge hook、平台文档和产品引用数量。
- [ ] 逐项分类残留为：必须迁移、随平台删除、刻意保留。刻意保留项必须写出路径、行号、运行主体和理由。
- [ ] 审计 `task/bun-install-matrix` 相对最新 `Beatrice` 的 diff；只移植与 Windows-only 目标一致的变更，不直接 merge/cherry-pick 整个 commit。

### Phase 2：退役非 Windows 产品能力

- [ ] 删除 iOS Simulator workspace 及 desktop、lizi-mcps、Ghost/Brain、IPC/preload/renderer 接线和测试。
- [ ] 删除 Android Platform Tools、Android MCP/desktop 接线和测试。
- [ ] 删除 macOS/Linux desktop 打包、签名、公证、DMG、Swift helpers、native 资源和测试；保留 Linux Server/execution-node。
- [ ] 收紧共享 barrel、类型、locale、help knowledge、legal notices，不能留无法到达的导出或裸 key。
- [ ] 删除纯平台文档和其余文档中的交叉链接。
- [ ] 独立 commit：`refactor(client): 客户端只保留 Windows x64 产品能力`。

### Phase 3：包管理链收口

- [ ] 安装目标改为 Windows x64；删跨平台矩阵命名和配置。
- [ ] CI 只保留 Windows runner，并统一走 `bun run install:deps`。
- [ ] 开发、restart、打包、补丁、notices、release、Docker/Admin UI、离线导出均改为 bun 真实入口。
- [ ] 删除 `npx electron-forge`、corepack/pnpm PATH 修补、孤儿 `scripts/dev.sh` 等旧链。
- [ ] 清掉 bun 不支持且静默无效的 override；用 lockfile 实际解析版本和测试守卫替代假约束。
- [ ] 迁移 Windows updater 的残留 pnpm lock。
- [ ] 更新 manifests 后通过 `bun run install:deps --no-frozen-lockfile --lockfile-only` 重建锁文件，再冻结安装验证。
- [ ] 独立 commit：`build(client): 包管理链只保留 bun 与 Windows x64 依赖`。

### Phase 4：文档与防回归门禁

- [ ] 修改活跃 AGENTS、README、CONTRIBUTING、开发/测试/发版文档、补丁说明、脚本 usage/error。
- [ ] 修改生成器并重生成 glossary/help/notices；删除不再成立的文档条目，不标记“已废弃”。
- [ ] 增加静态契约测试：唯一 lock/config、packageManager 版本、Windows-only install flags、CI runner、打包平台、禁止真实 pnpm/npm/npx/corepack 入口、例外 allowlist。
- [ ] 删除本文计划并独立 commit：`docs: 文档只描述 bun 与 Windows x64 现状`。

### Phase 5：验证、合并与清理

- [ ] L0：只跑受影响的非 desktop package typecheck；禁止 desktop 全包 typecheck。
- [ ] L1：逐文件运行相关 Node test/Vitest 文件，覆盖 install wrapper、CI/docs contract、package args、Forge/Windows package、notices、移除后 barrel/import 契约。
- [ ] 干净目录运行冻结 `bun run install:deps`，验证只有 Windows x64 optional/native 包，patchedDependencies 生效，better-sqlite3/node-pty/sharp/@parcel/watcher 加载。
- [ ] 本机按唯一正式命令跑 Windows x64 release package；核对 `out/Beatrice-win32-x64`、NSIS、hotfix、Windows notices 和原生 DLL。
- [ ] 远程测试机以验证 tag 构建 Admin UI、control-plane、execution-node 镜像并跑镜像内 bundle/version 探针；不重启共享 lab。
- [ ] 对最终 tracked tree 做残留扫描，逐项对照 allowlist；不存在“未分类残留”。
- [ ] rebase 到最新 `Beatrice` 后重跑定向门禁，再 `--ff-only` 合回并 push；删除 task worktree/branch 和旧 `task/bun-install-matrix`（确认其有效改动均已包含后）。

## 验证清单

- [ ] `client/package.json` 只有 bun packageManager，workspaces 不含 iOS runtime，scripts 不含本仓 pnpm/npm/npx/corepack 调用。
- [ ] `client/bun.lock` 与 Admin UI `bun.lock` 是仅有的 JS lockfile；不存在 `.npmrc`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`package-lock.json`。
- [ ] `bun run install:deps` 实际命令只包含 `--os=win32 --cpu=x64 --frozen-lockfile`。
- [ ] `git ls-files` 不再包含 iOS Simulator、Android device automation、macOS/Linux desktop packaging/native 专属路径。
- [ ] CI workflow 不含 macOS/Linux runner和 iOS compatibility workflow，Windows job 全部调用统一安装入口。
- [ ] `release:package` 不提供任何非 `win32-x64` 目标；不调用 npx。
- [ ] 活跃文档没有 pnpm/npm/npx/corepack 操作指令或非 Windows 发布说明。
- [ ] 残留文本报告只含已批准例外：历史事实、外部用户依赖安装、第三方 CLI bootstrap、Server 外部项目工具链、安全规则、命令解析/测试夹具。
- [ ] 定向测试全部退出码 0，未新增 `.skip`/`.only`/放宽断言；改坏关键门禁时 mutation 对照会红。
- [ ] Windows 包和三个远程镜像验证通过，运行中的共享 lab 未被重启或覆盖。

## 最终报告要求

执行完成后仍按仓库四行格式报告；详细证据写进 commit/验证记录，不扩写最终回复。

| 模块 | 子 agent | 修改范围 | 关键变更 | 验证结果 | 遗留项及原因 |
|---|---|---|---|---|---|
| 平台能力 | B/C | iOS/Android/macOS/Linux desktop | 删除源码、资源、CI、打包和依赖 | 定向测试 + tracked path 扫描 | 必须为空 |
| 包管理 | A/主 agent | scripts/CI/manifests/lock | bun + win32-x64 单链 | 干净安装 + 契约测试 | 必须为空 |
| 发布 | 主 agent | Forge/release/offline/Docker | Windows x64 与 Admin UI | 本机 package + 远程镜像 | 必须为空 |
| 文档 | D/主 agent | AGENTS/README/docs/help | 只写现状 | 残留扫描 + 生成器重建 | 仅允许明确列出的语义例外 |
