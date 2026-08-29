# Cindy 上游接入 C 档执行计划

**目标：** 把 [`Cindy上游接入清单-2026-08-26.md`](Cindy上游接入清单-2026-08-26.md) 的 C 档 32 条上游提交，按 8 个批次接进 `Beatrice` 分支，每批接完在用户本机 Windows 上起一次客户端做启动冒烟。
**目标状态：** 8 批全部合入 `Beatrice` 并 push；清单文档里对应行被删除；接入手册的「当前基线 / 接入历史」补齐 8 行；8 批接完后向用户一次性交付整份逐条验收清单。
**验收时机：** 用户验收在 8 批全部接完后一次性做。每批自己只跑到「客户端能正常起来」为止，不停下等确认。

**上下文：** `client/` 是 makecindy/cindy 的桌面 fork，无共同祖先，只能用 `git cherry-pick -x -X subtree=client`。代码改在 Server 侧 Linux 工作区，客户端跑在用户本机 Windows `C:\Document\项目管理系统\beatrice`。

## 文档边界

本文档是执行地图；`/goal` 提示词是执行契约。First action、Done when、Stop if、token budget 以 `/goal` 为准。**`/goal` 每次只跑一个批次**，按下面的执行顺序跑 8 次。

## 固定约束

- 禁止批量迁移脚本、AST 自动改写脚本、正则批量替换脚本。冲突逐个手工解。
- 禁止兼容性操作：不写 fallback、不做新旧双读、不留旧路径 re-export、不做双写或间接适配。上游 delta 直接落在真实实现路径上。
- 禁止「整边取舍」解冲突（`--ours` / `--theirs` 整文件），只移植上游 delta。
- 必须启用子 agent 并行做**只读 diff 预研**（agent type `sync-intake`），主 agent 独占 git 索引做 cherry-pick、解冲突、合并。
- 批次之间不停下来问；只有触发 `/goal` Stop if 才停。用户验收统一放到 8 批全部接完之后。
- 全量 typecheck 禁止（本机内存不够）。只跑单包 / 指定目录。
- commit message 说明段必须中文。
- 不杀 `Beatrice.exe`（用户在用的发行版，也是 host_exec 通道），只杀 `electron.exe`。

## 批次定义

执行顺序：**批 4 代码已就绪、等发布窗口**，之后统一处理「大重构待办」：`3 余留`（上下文溢出换窗）、`5 余留`（审查面板来源 / Acrylic 缩放）、`8 余留`（推荐提示词）。批 1、2、7 已接入，批 3 接入 8/10，批 5 接入 3/6，批 6 接入后整批回滚（转入不接），批 8 未接。`f37e0d21b` 会踢在线会话且要重 build 镜像，压到最后。

| 批 | 主题 | 提交 | 风险 | 分支 |
|---|---|---|---|---|
| 3 余留 | 上下文溢出换窗 | `6ccc880f4` → `e6225fb52`（50 文件 / +3751 行，深度侵入 register.ts / fork.ts / agent-input-coordinator.ts） | 高 · 面广 | `sync/c-3b` |
| 5 余留 | 审查面板来源 + Acrylic 缩放 | `c3f1e6a57`（ReviewTabBody 21 块）、`adb363905`（12 文件 49 块，超停止阈值） | 高 · 面广 | `sync/c-5b` |
| 8 余留 | 输入框推荐提示词 | `f97944a3b`（8 文件 36 块，ChatInput 15）→ `1d2383b12`（19 文件 15 块）→ `c723fd3c7` → `b62bdaf66` | 高 · 面广 | `sync/c-8b` |
| 4 | cc-mgr 协议升级 | `f37e0d21b` | 高 · 会断线 | `sync/c-4`（**已落地、已验证、未合入**，等发布窗口） |

线内顺序不能跳、不能并，且**必须按上游真实拓扑排**（用 `git merge-base --is-ancestor` 核一遍，不要照抄本表的书写顺序——批 1 就踩过：文档把 `687e6ac91` 排在第 2，实际它依赖第 4 位的 `74b08e42a`）。merge commit 的 `cherry-pick` 要带 `-m 1`。

## 每批必须手工处理的点

清单文档里的「手改」条目是硬要求，逐批照做：

| 批 | 手改点 |
|---|---|
| 3 余留 | 先接 `6ccc880f4` 再接 `e6225fb52`，两者共享 14 个文件不可拆开；三个 AWB 高改造文件逐 hunk 对齐，不适合盲 pick |
| 5 余留 | `c3f1e6a57` 的 9 块 AWB 定制要嫁接到上游 descriptor 结构；`adb363905` 先摘纯新增文件（`shared/windowBackdrop.ts` + 6 个测试），三个 AWB 重改文件逐 hunk 合 |
| 8 余留 | 推荐 overlay 的可见判据依赖 `voiceInput.draftText`，本仓无语音输入需重写；`OneShotOpts` 的五个字段与「AWB 分支把 system 段拼进 prompt、不动 Server」的改法已验证，照做即可 |
| 4 | 代码部分已全部落在 `sync/c-4`（`eb1493b1d`），逐条见下面「批次 4 现状」。剩下的只有发布动作：`pnpm --filter @cindy/maker-cc-manager build` → 重 build 执行节点镜像 → `docker compose up -d` → 杀掉存活的 per-operator daemon |

## 批次 4 现状（代码已就绪，卡在发布窗口）

`sync/c-4` 上 1 条 commit `eb1493b1d`，desktop / maker-core / maker-cc-manager 三包的
tsc 与 vitest 相对基线**零回归**。没有合入 `Beatrice`，因为合入即宣告协议 5，而所有
运行中的节点仍是 4 或 3，握手是等值校验（`maker-cc-manager/src/server.ts:203`），
差一级就是 `INVALID_PROTOCOL_VERSION`，没有兼容区间。

### 版本现状

| 位置 | bundle | protocol |
|---|---|---|
| `sync/c-4` 上的 `protocol.ts` | 0.0.24 | 5 |
| `Beatrice` 上的 `protocol.ts` | 0.0.23 | 4 |
| lab `beatrice-node-a` / `-b` | 0.0.23 | 4 |
| 共享生产执行节点 | **0.0.21** | **3** |

生产节点落后两级 —— 仓库里 3→4 那次 bump 从来没推上去过。它推进时是一次性 3→5 跨版，
新旧客户端各自都会在跨版期间握手失败。

### 计划文档原先漏掉的两个改点（已在 `eb1493b1d` 里补上）

1. `server/awb_server/ccmgr.py:43` 的 `_PROTOCOL_VERSION` 是**写死数字**、不引用 TS 常量。
   不跟着改，resource-snapshot 那条 RPC 会整条 `INVALID_PROTOCOL_VERSION`。
2. AWB 路径（`main/awb/ccBridge.ts`）原本没有 `subagent/model-access` 的 dispatch 条目。
   `maker-cc-manager/src/client.ts:302` 对未注册方法回的是 **`UNKNOWN_METHOD` 错误**，
   不是三态里的 `unknown`，所以验收项②按构造就过不了。回调已从 `maker-host/index.ts`
   经 `awb-cc.ts` 透到 `ccBridge.ts`。

### 发布时要做的事

1. `git merge --no-ff sync/c-4` 进 `Beatrice` 并 push
2. `pnpm --filter @cindy/maker-cc-manager build`
3. 重 build 执行节点镜像（bundle 烘焙在 `deploy/docker/Dockerfile:79`）→ `docker compose up -d`
4. 杀掉存活的 per-operator daemon，否则老进程不会自己换版本
5. 容器里 `node /opt/awb/cc-mgr/cc-mgr.mjs --version` 应出 `0.0.24` / `5`

**动手前必须确认没人在跑会话** —— 上一轮检查时 lab `beatrice-node-a` 上有 operator
`marcus` 的活 daemon，且 lab 上还有另一个 operator `alice`。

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
- [ ] 启动冒烟通过即进 Phase 6，**不在批次中途停下等用户验收**

批 4 额外：重 build `awb-server` 镜像，容器里 `node /opt/awb/cc-mgr/cc-mgr.mjs --version` 出 `0.0.24`，动手前确认没人在跑长会话。

### Phase 6: 收尾

- [ ] 删掉 `Cindy上游接入清单-2026-08-26.md` 里本批对应行
- [ ] 更新 `Cindy上游接入手册.md` 的「当前基线」表和「接入历史」追加一行
- [ ] 文档改动单独 commit + push
- [ ] 直接开始下一批（顺序见「批次定义」）

## 本机逐条验收清单（8 批全部完成后一次性交付）

用户验收放在**全部 8 批接完之后**做一次，不再逐批打断。下表按批留档，最后一批 Phase 6 结束时整表输出，一条一个可勾选动作：

| 批 | 逐条验收项 |
|---|---|
| 1 | ① 侧栏按四档优先级排序 ② 项目可手动拖序且刷新后保留 ③ 刚发送的任务立刻按「运行中」排 ④ 自动任务在平铺列表里聚合成一组 |
| 2 | ① 跑一个 deepseek-v4-flash 会话，工具循环护栏起作用 ② 跑一个带异模型 subagent 的 Claude 主会话，**不再**被误判硬中断 |
| 3 | ① 侧栏任务预览回合结束后不跳回上一轮 ② 暂停回复不重复持久化 ③ 发送后聊天区继续自动跟随最新消息 ④ AskUserQuestion 在 turn 结束后仍可选 ⑤ 流中断不再报 "OpenAI API error" ⑥ 图片附件能正常发出 |
| 3 余留 | ① 到压缩线先压缩、满窗或压失败才换窗 |
| 5 | ① 侧栏显示 PR 未解决评论数 ② 浅色侧栏玻璃遮盖 85% ③ dev 的 userData 落在 `-dev2-dev` 目录而非正式目录 ④ 把 dev 的 userData 指向正式目录时启动被拒绝 |
| 5 余留 | ① Windows Acrylic 窗口缩放不卡 ② 审查面板能看出结果来自哪次改动 ③ 设置页头部与上游一致 |
| 8 余留 | ① 一轮回复结束后输入框出现建议 ② 按 Tab 采用 ③ 快捷键徽标正确 ④ Server 日志里 `model_oneshot` 收到的 prompt 含 system 段 |
| 7 | ① 子代理任务卡变紧凑 ② 数据库迁移未跳号（启动无 migration 报错）※ 上游的「点开看子对话全文」是 Pi 专有能力，AWB 无 Pi，恒判不支持，不列入验收 |
| 6 | ① 右侧栏能拆成独立窗口 ② 拖到第二块屏正常 ③ 关掉再开状态正确 ④ 插件面板同样可拆 ⑤ 图标按钮 hover 提示都在 ⑥ 界面上找不到协同 / Worker 面板残留入口 |
| 4 | ① 新开 AWB 会话正常起流 ② 跑到有 subagent 的场景，反向请求不报 unknown method ③ 容器里 cc-mgr 版本是 0.0.24 |

## 验证清单（机器可判）

- [ ] `git log --oneline Beatrice ^origin/Beatrice` 为空（已 push）
- [ ] `git diff --stat` 无「N 行全删」的意外空文件
- [ ] 本批相关单包 `tsc --noEmit` 报错集合 == 基线集合
- [ ] 本批相关 vitest 失败用例名集合 == 基线集合
- [ ] `rg -n 'Cindy' <本批新增 i18n 文件>` 无残留
- [ ] `grep -c '"idx"' client/apps/desktop/drizzle/meta/_journal.json` 与接入前一致或 +1 且编号连续（批 7）
- [ ] 客户端启动日志含 `Maker initialized`

## 最终报告要求

每批结束输出：

| 批次 | 提交条数 | 实际落地文件数 | 丢弃的上游文件 | 手改点落地情况 | 静态验证 vs 基线 | 本机逐条验收 | 遗留项及原因 |
|---|---|---|---|---|---|---|---|
