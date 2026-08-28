# Cindy 上游接入 C 档执行计划

**目标：** 把 [`Cindy上游接入清单-2026-08-26.md`](Cindy上游接入清单-2026-08-26.md) 的 C 档 32 条上游提交，按 8 个批次接进 `Beatrice` 分支，每批在用户本机 Windows 上逐条验证通过后才算完成。
**目标状态：** 8 批全部合入 `Beatrice` 并 push；清单文档里对应行被删除；接入手册的「当前基线 / 接入历史」补齐 8 行；每批都有用户在本机确认过的逐条验收结论。
**上下文：** `client/` 是 makecindy/cindy 的桌面 fork，无共同祖先，只能用 `git cherry-pick -x -X subtree=client`。代码改在 Server 侧 Linux 工作区，客户端跑在用户本机 Windows `C:\Document\项目管理系统\beatrice`。

## 文档边界

本文档是执行地图；`/goal` 提示词是执行契约。First action、Done when、Stop if、token budget 以 `/goal` 为准。**`/goal` 每次只跑一个批次**，按下面的执行顺序跑 8 次。

## 固定约束

- 禁止批量迁移脚本、AST 自动改写脚本、正则批量替换脚本。冲突逐个手工解。
- 禁止兼容性操作：不写 fallback、不做新旧双读、不留旧路径 re-export、不做双写或间接适配。上游 delta 直接落在真实实现路径上。
- 禁止「整边取舍」解冲突（`--ours` / `--theirs` 整文件），只移植上游 delta。
- 必须启用子 agent 并行做**只读 diff 预研**（agent type `sync-intake`），主 agent 独占 git 索引做 cherry-pick、解冲突、合并。
- 一个批次内不中途停下来问；只有触发 `/goal` Stop if 才停。批次交接点例外（见「本机验证」）。
- 全量 typecheck 禁止（本机内存不够）。只跑单包 / 指定目录。
- commit message 说明段必须中文。
- 不杀 `Beatrice.exe`（用户在用的发行版，也是 host_exec 通道），只杀 `electron.exe`。

## 批次定义

执行顺序：**`1 → 2 → 3 → 5 → 8 → 7 → 6 → 4`**。低中风险、用户感知强的先闭环；`f37e0d21b` 会踢在线会话且要重 build 镜像，压到最后。

| 批 | 主题 | 提交 | 风险 | 分支 |
|---|---|---|---|---|
| 1 | 侧栏排序 | `a9241731c` → `687e6ac91` → `426c68062` → `74b08e42a` → `27878048d` → `74812cc76` → `6f5658f4b` | 中 | `sync/c-1` |
| 2 | 工具循环护栏模型判定 | `846fa0590` | 低 | `sync/c-2` |
| 3 | 会话层修复 | `6ccc880f4` → `e6225fb52`；`584a13bd1`、`4be8eb2a3`、`d67baa871`、`c53e06d9d`、`e679d626a`、`dc76eca5a`、`2ad9d2de3`、`67afe4914` | 中 | `sync/c-3` |
| 5 | UI 零碎 | `4a5dccb3d`、`adb363905`、`726f52f0f`、`612cdb7a0`、`c3f1e6a57`、`52050d269` | 低 | `sync/c-5` |
| 8 | 输入框推荐提示词 | `f97944a3b` → `1d2383b12` → `c723fd3c7` → `b62bdaf66` + 本仓自有补丁 | 中 | `sync/c-8` |
| 7 | 子代理任务卡 | `3b8d01b86`（减法摘取，不 pick） | 中 | `sync/c-7` |
| 6 | 右侧栏拆独立窗口 | `5e7efcec7` → `917a5fc56`（+ 解锁 `3f772bece`） | 高 · 面广 | `sync/c-6` |
| 4 | cc-mgr 协议升级 | `f37e0d21b` | 高 · 会断线 | `sync/c-4` |

线内顺序不能跳、不能并。`426c68062`、`6f5658f4b` 是 merge commit，`cherry-pick` 要带 `-m 1`。

## 每批必须手工处理的点

清单文档里的「手改」条目是硬要求，逐批照做：

| 批 | 手改点 |
|---|---|
| 1 | `liveTaskPriority.ts` 从 `apps/desktop/src/shared/` 迁到 `packages/maker-shared/`，中间几条的 import 以 `6f5658f4b` 的新位置为准；`ProjectsSection.tsx` 丢弃 `splitEntriesByDevice` / `collapseEntries` / `deviceSections`（本仓无设备分组层），只留优先级 hold；`projectsSidebarSection.test.ts` 里校验设备分组源码文本的断言删掉；`client/docs/product-rules/sidebar-redesign-plan.md` 保持删除；新 i18n 文案 Beatrice 化 |
| 2 | 上游改按家族前缀匹配，本仓 catalog 是裸 `deepseek-v4-flash`（无 `deepseek/` 前缀）。接完必须确认 `claude-code/index.ts` 的 `shouldUseToolLoopGuard` 真命中裸模型名，命不中就补本仓自己的匹配 |
| 3 | `67afe4914` 只摘引擎中立那半，Codex 分支丢弃；`makerChatStore.ts` / `register.ts` 是冲突热点，拆两次 commit 便于二分 |
| 5 | `52050d269` 的 `OFFICIAL_USER_DATA_DIR_NAMES` 硬编码 `Cindy*`，**必须改成 `Beatrice*`**，否则开发版隔离保险静默失效 |
| 8 | ① `title-one-shot.ts` 的 `OneShotRequest` 扩 `systemPrompt` / `maxOutputChars` / `maxVisualChars`；② `awbOneShotResult`（`title-one-shot.ts:443`）只透传 `prompt` + `maxTokens`，`systemPrompt` 会被丢，Server `model_oneshot.py` 也只收 `prompt`/`model`/`max_tokens` —— **在 `awbOneShotResult` 里把 system 拼进 prompt，不动 Server**。产品模式在 `title-one-shot.ts:481` 短路，本机 catalog 分支到不了 |
| 7 | 不 cherry-pick，用 `git show 3b8d01b86 -- '*right-sidebar/plugins/subagents/*' \| git apply --directory=client`；丢掉 Pi 侧全部改动（本仓无 `maker-pi-manager`）；**丢掉自带的 migration `0093`**——本仓 `client/apps/desktop/drizzle/meta/_journal.json` 已占到 idx 93，要接必须重编为 `0094` 并同步改 journal |
| 6 | **剔掉 `right-sidebar/plugins/orca-workers/*` 全部文件**（AWB 下 `collab` 在 `AWB_HIDDEN_PLUGIN_IDS`，接进来是死 UI），剔完确认 registry 注册处无悬空引用；顺手接 B8 挂起的 `3f772bece` |
| 4 | `packages/maker-cc-manager/src/protocol.ts:53` `PROTOCOL_VERSION` 4 → **5**（上游那个 4 与本仓 `17c9604c2` 的 4 语义不同）；`:62` `CC_MGR_BUNDLE_VERSION` `0.0.23` → **`0.0.24`**，注释块追加 0.0.24 说明；bundle 烘焙在 `deploy/docker/Dockerfile:79`，要 `pnpm --filter @cindy/maker-cc-manager build` → 重 build `awb-server` 镜像 → `docker compose up -d awb-server` → 杀掉存活的 per-operator daemon |

## 通用坑（每批都过一遍）

1. **subtree cherry-pick 会把大文件整份合空**（已踩三次）。每接完一条 `git diff --stat` 扫一眼，凡是「N 行全删」的文件用 `git merge-file --diff3` 三方重建。
2. **只搬调用、没搬定义**是最高频漏接，单包 typecheck 和单测都拦不住。起客户端前必须跑两个静态扫描：① 遍历本批改动的 `.ts/.tsx`，把相对 import 解析成路径确认文件存在；② 被调用的 `this.foo()` 减去本文件定义 / 字段 / 构造器参数属性，剩下的逐个确认继承自基类。
3. **上游改了 props / 函数签名，调用方必须一起改**；子 agent 避让跳过的文件尤其要复查。
4. **上游测试会带进我们没有的能力**。解冲突时「我们侧为空、上游侧有内容」不要整块取 theirs，先看这条提交自己改了哪些用例：`git show <sha> -- <测试文件> | grep '^+.*it('`。
5. **`git apply --check` 一律假报失败**（无共同祖先）。判干净度只能用三方合并：`git merge-file --diff3 <(git show HEAD:client/<路径>) <(git show <sha>^:<上游路径>) <(git show <sha>:<上游路径>)`；merge commit 用 `<sha>^1`，且 `git show` 对 merge 默认不出 diff，要用 `git diff <sha>^1 <sha>`。
6. **i18n 文案**：上游新增文案写 "Cindy"，本仓已全量 Beatrice 化。
7. **`client/apps/mobile`**：本仓没有移动端，上游移动端文件一律丢弃。
8. **git-lfs**：远端工作区 git-lfs 在 `~/.local/bin/git-lfs`，push 前确认 PATH 里有。

## 子 Agent 并行计划

git 索引不能并发写，**cherry-pick / 解冲突 / 合并全部由主 agent 串行做**。子 agent 只做只读预研和只读复查，agent type 用 `sync-intake`。

| 子 agent | Scope | 禁止触碰 | 主要任务 |
|---|---|---|---|
| `intake-diff-<sha>`（每条提交一个，并行） | `git show <sha>` / `git diff <sha>^1 <sha>` 的只读分析 | 任何写操作、任何 git 状态变更命令 | 输出：落在本仓存在的文件清单、落在本仓不存在路径的文件清单（应丢弃）、新增文件清单、是否带 migration、是否改测试用例、三方合并冲突预判 |
| `intake-import-scan` | 本批 `git diff --name-only Beatrice..HEAD` 的 `.ts/.tsx` | 写操作 | 通用坑 2 的两个静态扫描，输出未解析 import 和无定义方法调用清单 |
| `intake-baseline` | `Beatrice` 基线上的 typecheck / vitest 结果采集 | 接入分支 | 在主检出 `git checkout Beatrice` 单跑基线（**不要用 worktree**），产出失败用例名集合供比对 |

主 agent 负责：分支创建、cherry-pick、冲突解决、手改点落地、commit、merge、push、本机重启与验证引导。

## 实施计划（单批次）

### Phase 1: 预研

- [ ] `git rev-parse --is-shallow-repository` 必须是 `false`
- [ ] `git status` 干净；当前在 `Beatrice` 且与 `origin/Beatrice` 同步
- [ ] 并行拉起 `intake-diff-<sha>` 子 agent（本批每条提交一个），汇总落点与冲突预判
- [ ] 拉起 `intake-baseline` 采集本批验证范围的基线失败集合，记录到批次笔记

### Phase 2: 接入

- [ ] `git checkout -b sync/c-<N> Beatrice`
- [ ] 按线内顺序逐条 `git cherry-pick -x -X subtree=client <sha>`（merge commit 加 `-m 1`；批 7 走 `git apply`）
- [ ] 每条 pick 后 `git diff --stat`，「N 行全删」的文件用三方合并重建
- [ ] 落地该批「手改点」表格里的全部条目
- [ ] 冲突热点文件按上游父子链顺序处理，一个逻辑单元一次 commit，中文 message

### Phase 3: 静态验证

- [ ] `intake-import-scan` 两个扫描零未解析项
- [ ] 单包 typecheck（`cd client/packages/<包> && ../../node_modules/.bin/tsc --noEmit`）报错集合与基线逐条一致
- [ ] desktop typecheck 需要时：`NODE_OPTIONS=--max-old-space-size=12288`，基线是 0 error
- [ ] 相关 vitest 失败集合与基线逐条一致

### Phase 4: 合并与推送

- [ ] `git checkout Beatrice && git merge --no-ff sync/c-<N>`
- [ ] `git push origin Beatrice`

### Phase 5: 本机验证（用户 Windows）

全部走 `mcp__beatrice_host__host_exec`，`cwd` 用 `C:\Document\项目管理系统\beatrice`：

- [ ] `git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice`（失败就停下来问用户，禁止 `reset --hard` / `stash`）
- [ ] `taskkill /F /IM electron.exe /T`（**不碰 `Beatrice.exe`**）
- [ ] 删 `client/apps/desktop/.vite` 与 `client/apps/desktop/node_modules/.vite`
- [ ] 在 `client/` 下按隔离命令起 dev（`shell: 'gitbash'`）：
      `XDT_ISOLATED=1 XDT_ISOLATED_NAME=dev AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788 pnpm --filter desktop run dev`
- [ ] 日志出现 `Maker initialized` / `registering maker:* IPC handlers`，无白屏、无模块解析错误
- [ ] 输出该批**逐条**验收清单交给用户，停下等确认

批 4 额外：重 build `awb-server` 镜像，容器里 `node /opt/awb/cc-mgr/cc-mgr.mjs --version` 出 `0.0.24`，动手前确认没人在跑长会话。

### Phase 6: 收尾

- [ ] 用户逐条确认通过后：删掉 `Cindy上游接入清单-2026-08-26.md` 里本批对应行
- [ ] 更新 `Cindy上游接入手册.md` 的「当前基线」表和「接入历史」追加一行
- [ ] 文档改动单独 commit + push

## 本机逐条验收清单（交给用户的话术）

用户要求「挨个验证」，每批 Phase 5 结尾必须输出下表对应行，一条一个可勾选动作：

| 批 | 逐条验收项 |
|---|---|
| 1 | ① 侧栏按四档优先级排序 ② 项目可手动拖序且刷新后保留 ③ 刚发送的任务立刻按「运行中」排 ④ 自动任务在平铺列表里聚合成一组 |
| 2 | ① 跑一个 deepseek-v4-flash 会话，工具循环护栏起作用 ② 跑一个带异模型 subagent 的 Claude 主会话，**不再**被误判硬中断 |
| 3 | ① 到压缩线先压缩、满窗或压失败才换窗 ② 侧栏任务预览回合结束后不跳回上一轮 ③ 暂停回复不重复持久化 ④ 发送后聊天区继续自动跟随最新消息 ⑤ AskUserQuestion 在 turn 结束后仍可选 ⑥ 流中断不再报 "OpenAI API error" ⑦ 图片附件能正常发出 |
| 5 | ① 侧栏显示 PR 未解决评论数 ② Windows Acrylic 窗口缩放不卡 ③ 浅色侧栏玻璃遮盖 85% ④ 审查面板能看出结果来自哪次改动 ⑤ 设置页头部与上游一致 ⑥ dev 的 userData 落在 `-dev2-dev` 目录而非正式目录 |
| 8 | ① 一轮回复结束后输入框出现建议 ② 按 Tab 采用 ③ 快捷键徽标正确 ④ Server 日志里 `model_oneshot` 收到的 prompt 含 system 段 |
| 7 | ① 子代理任务卡变紧凑 ② 点开能看到子对话全文 ③ 数据库迁移未跳号（启动无 migration 报错） |
| 6 | ① 右侧栏能拆成独立窗口 ② 拖到第二块屏正常 ③ 关掉再开状态正确 ④ 插件面板同样可拆 ⑤ 图标按钮 hover 提示都在 ⑥ 界面上找不到协同 / Worker 面板残留入口 |
| 4 | ① 新开 AWB 会话正常起流 ② 跑到有 subagent 的场景，反向请求不报 unknown method ③ 容器里 cc-mgr 版本是 0.0.24 |

## 验证清单（机器可判）

- [ ] `git log --oneline Beatrice ^origin/Beatrice` 为空（已 push）
- [ ] `git diff --stat` 无「N 行全删」的意外空文件
- [ ] 本批相关单包 `tsc --noEmit` 报错集合 == 基线集合
- [ ] 本批相关 vitest 失败用例名集合 == 基线集合
- [ ] `rg -n 'Cindy' <本批新增 i18n 文件>` 无残留
- [ ] `rg -n 'orca-workers' client/apps/desktop/src` 无引用（批 6）
- [ ] `grep -c '"idx"' client/apps/desktop/drizzle/meta/_journal.json` 与接入前一致或 +1 且编号连续（批 7）
- [ ] 客户端启动日志含 `Maker initialized`

## 最终报告要求

每批结束输出：

| 批次 | 提交条数 | 实际落地文件数 | 丢弃的上游文件 | 手改点落地情况 | 静态验证 vs 基线 | 本机逐条验收 | 遗留项及原因 |
|---|---|---|---|---|---|---|---|
