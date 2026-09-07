# Codex 引擎接入 — 执行计划

**目标：** 把 Codex 引擎接进 AWB，形成「codex app-server 跑在 Beatrice Server、桌面只是 UI、平台共享一份 ChatGPT 订阅」的可用链路。
**目标状态：** 桌面新建对话能选 Codex，模型列表非空、权限档是 codex 那套，发消息出字、改动落到 Server 工作区、审批卡能弹、重开能 resume、用量记上；SSH 项目同样走通；自动化任务建完 fire 得动。`codex login` 引导、「同步登录态」按钮、本机用量直连一处都看不到。
**技术栈 / 上下文：** Python（`server/`，pytest）+ TypeScript / Electron monorepo（`client/`，pnpm + vitest）。设计依据 [`Codex接入方案.md`](Codex接入方案.md)（做什么）与 [`Codex接入顺序.md`](Codex接入顺序.md)（按什么顺序做），本文档不重复它们的论证。

## 文档边界

本文档是执行地图；`/goal` 提示词是执行契约。本文档保留目标设计、关键决策、任务拆分、路径映射、子 agent 分工和阶段；First action、Done when、Stop if、token budget 以 `/goal` 为准。

**三份文档的分工**：`方案` = 为什么这么设计 + 完整对照表；`顺序` = 阶段划分与卡点；`本文档` = 谁改哪些文件、怎么机械验证、最终怎么报。遇到设计细节回查 `方案` 的对应小节，本文档只给锚点不复述结论。

## 固定约束

- 禁止使用批量迁移脚本、AST 自动改写脚本或正则批量替换脚本。
- 禁止做兼容性操作，禁止写 fallback / default / unknown 分支，禁止新旧双读、旧路径 re-export、双写或间接适配；必须直接修改真实实现路径或真实调用路径。
- 必须启用多个子 agent，按互不重叠的模块或目录并行处理，主 agent 负责合并、共享文件和最终一致性检查。
- 必须按计划一次性推进到最终验收，不要做一步就停下来确认；只有触发 `/goal` Stop if 才能停止。

### 与上面那条不冲突的一个例外

`方案 §8.3` 要求「老客户端连新 Server：新增字段必须可选」。这是**协议设计要求**（新增字段一律 optional，不改已有字段语义），不是 fallback 分支——不要因为「禁止兼容适配」就把新字段做成必填并改动旧字段含义。反过来也一样：不许为了照顾老 Server 在客户端写「读不到 codex 就退回 claude」这类运行时兜底，catalog 里没有 codex 时按空列表正常渲染即可。

### 仓库专属约束（来自 CLAUDE.md，全程适用）

- **远程只能改代码，跑不了东西**：没有 docker、没有 MySQL、不许起 Electron、不许全量 typecheck。lab 和桌面都在用户本机。
- **完成即提交**：一个逻辑单元一次 commit，直接提在 `Beatrice` 分支，commit 说明用中文（`type(scope): 中文说明`）。不 push、不改历史，除非另有指令。
- **移除而非打补丁**：放开的门禁条目整行删除，不写「已恢复 / 已废弃」。
- **禁止 `git stash`**：本工作区可能有并发会话。
- **`awb://` 与 `ssh://` 必须同时判**：任何路径前缀判断、任何「这台机器归不归 Beatrice 管」的决策，一律写 `isAwbBackedSession`（`client/apps/desktop/src/shared/awbProfile.ts`）或等价的 `isAwbRemoteHostId(host) || sshCwd`，**禁止写 `remoteHostId === 'awb'`**。
- **Linux 权限是功能正确性的一部分**：任何写入 operator HOME / workspace / state 的路径，必须显式设 UID/GID 与 mode，并补一条「root 写入后以 operator 身份实际读取」的测试。
- **动了服务端目录或 RPC 名，要 grep `client/`**：`awb_server`、`awb_cp`、`awb_node`、`awb_common`、`admin-ui`、`server/cli`、`python -m awb`。

## 前置闸与验证路径

**手上没有 ChatGPT 订阅账号**（2026-09-04 确认：本机 codex CLI 从未登录，全机无 `codex/auth.json`）。所以 `顺序 §P1.1`「订阅模式能不能出字」**这一轮做不了**。

据此定下两件事：

- **订阅模式照方案实现，但不实测**，代码写完标记为未验，收进下方风险登记。
- **验收走网关模式。** lab 已配好网关凭证（`deploy/docker/.env.lab` 的 `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY` 均有值），`AWB_ENGINE_AUTH_MODE` 未设即默认 `gateway`，能真出字。`方案 §10.2` 的 8 步走查、里程碑 A/B 一律在网关模式下验。

### 真正的前置闸（两条，都能在本机 lab 一次跑完）

结论写进 `docs/guides/Codex接入-P1实测结论.md`，两项都必须是「通过」才进 Phase 1：

| 判定 | 内容 | 不通过怎么办 |
|---|---|---|
| **G1 网关支持 Responses API** | lab 网关（`ANTHROPIC_BASE_URL`）能应答 codex 走的 Responses API 端点。一条 curl 的事 | 订阅验不了、网关也验不了，两条路都断——**必须停下来**，先解决网关侧的 OpenAI 兼容入口 |
| **G2 沙箱可执行** | codex standalone 在 bwrap 内以 operator 身份起得来；`doctor_operator` 的 `_sandbox_shell_smoke` 无 Permission denied 回归 | 扩 ro-bind 覆盖动态链接库，查 `_declare_bind_parent_dirs` |

G1 取代了原来的 P1.1 —— 前置闸的意义是「地基不成立就别往下写」，没有订阅账号时，地基换成了网关这条。

### 风险登记：订阅模式未验的部分

代码照写，但下列三块**没有任何实测支撑**，上线前必须补。写实现时要显式把它们的失败路径做成可观察的（有日志、有明确错误），不要吞掉。

| # | 未验的东西 | 为什么危险 | 拿到订阅号后怎么补 |
|---|---|---|---|
| 1 | 只含 `access_token` + `account_id`、root 属主 0400 的派生 auth.json 能不能让 codex 出字 | 上游两种模式都没有先例——落的都是完整、可写、operator 属主的 auth.json。codex 撞上写不动的文件是干净报错还是崩溃，纯属未知 | 原 `顺序 §P1.1` 整条 |
| 2 | `codex login` 在 0400 下确实被堵住 | **这是计量后门**。堵不住就意味着 operator 能用自己的号跑，绕过平台计量 | 原 `顺序 §P1.2` 后半 |
| 3 | codex 往 CODEX_HOME 写什么（401 响应体 / 调试日志 / session 记录） | 关系到隔离不变量 13 | 原 `顺序 §P1.2` 前半 |

**第 2 条在网关模式下同样成立，且这一轮就能测。** 网关模式没有 auth.json，但 operator 照样可以自己跑 `codex login` 写一份、再把 provider 改成 ChatGPT 直连——绕过的是同一个计量。所以堵后门不能只靠文件权限，本轮要在**配置层锁死 provider**或**网络层限制出站 host**，并在网关模式下实测「operator 自己 login 之后仍然走不通」。

**`方案 §1.5` 的五步软重启也能这一轮验掉。** 它挂的是凭证模式变更，不是「有没有真订阅号」：把 `AWB_ENGINE_AUTH_MODE` 从 `gateway` 切到订阅（订阅凭证给一份假的即可），观察存活会话是不是走了抑制副作用的软重启 + `thread/resume` 续聊，而不是被裸杀。**出字会失败，但要验的是重启链路本身，这不影响。**

## 关键决策（`方案 §9` 待拍板项的执行取值）

`方案 §9` 留了 6 个待拍板。本计划一律取**最小改动、可回退**的一侧，执行时按此落地，不要再开分支讨论；将来要改，改的是这张表。

| # | 问题 | 本计划取值 | 理由 |
|---|---|---|---|
| 1 | ChatGPT 订阅单账号共享还是多账号轮询 | **单账号共享** | 不变量 12「平台只维护一份」的字面读法；派生 auth.json 里 `account_id` 恒为平台账号 id |
| 3 | 网关模式出口 proxy 共用端口还是每 operator 独立 | **每 operator 独立** | 对齐 cc-mgr 现状，满足不变量 8–10 的按人计量与溯源 |
| 4 | codex 用量口径 | **按上游 Cindy 订阅模式原样来，含 UI**——限流百分比窗口，不是 Claude 的 token 账单窗口 | 见下方专项 |
| 5 | `Dockerfile.offline` 要不要改 | **同步改**，与在线镜像同节奏 | 不给 codex 单独的升级节奏，少一条要维护的分叉 |
| 6 | Cindy Review 对 codex 远程解除 | **不解除**，保持 `agents/codex/index.ts:2814` 现状 throw | 产品决定，零改动即维持现状，属 P6 |
| 7 | `codex-local-sessions` | **既不新做也不放弃**——导入链路已具备，只需补 AWB 下的 resume 落点 | 见下方专项 |

### 决策 4 专项：用量口径按上游原版

`方案 §3.5` 把 codex 计费挂在 `quota/token.py` 的 5 小时账单窗口上，那是 **Claude 订阅口径**，codex 不走这套。上游 Cindy 的 codex 订阅用量是**限流百分比窗口**，两个数据源、一套现成 UI：

| 数据源 | 实现 | AWB 下怎么办 |
|---|---|---|
| `app-server` 形态（默认） | `maker.readAgentAccountRateLimits('codex')` 读 codex app-server 自报的限额桶，含模型专属促销桶（`useAccountUsage.matchCodexBucketForModel`） | **天然可用**。app-server 就跑在 Server 上，限额事件顺 WS 桥回来，不用新写取数 |
| `openai-web` 形态 | `main/usage/codexWebUsage.ts` 打 `chatgpt.com/backend-api/wham/usage`，取 `rate_limit.primary_window` / `secondary_window` 的 `used_percent` / `limit_window_seconds` / `reset_at`，加 `plan_type` + `credits` | 桌面不持票，**改走节点 RPC `codex_subscription_usage` 代查**，返回**同一形状**，桌面侧解析与渲染原样复用 |

UI 不新写：`TodaySpendChip` + `QuotaHoverCard` 已有完整的 codex 限流分支。唯一挡路的是 `TodaySpendChip.tsx:1224` 的 `useCodexRateLimits(isCodexOauth && !isAnyRemoteSession)`——AWB 会话被 `isAnyRemoteSession` 一刀切关掉了。照 Claude 已有的写法（同文件 `isAwbClaudeSession`，`:1073-1075`）加一条 `isAwbCodexSession` 放行。

**因此这两件事不做**：`quota/token.py` 的 5 小时窗口对齐、滚动窗口兜底改造。

**但平台侧计量照做**，与展示口径是两回事：codex 轮次继续按现有 `turns` 表的 token 累计入账（列名不带 claude 前缀，共用），额度闸与 fail-closed 行为不变。

**这一轮只能验网关模式那半。** 上表两个数据源都是订阅模式的东西：网关模式下 codex 的余量事实在网关侧，与 Claude 网关模式同形，`codex_subscription_usage` 拿不到对象。所以本轮把 RPC 和 `TodaySpendChip` 的放行都写完，验收只验「网关模式下不误显示订阅余量、不报错」；订阅余量真出数收进上面的风险登记。展示给用户的是 OpenAI 的限流余量，平台按人计量走自己这套。

### 决策 7 专项：导入历史会话已经做了

原判断有误。「导入历史会话」不是待建能力：

- `renderer/components/settings/SessionImportSection.tsx` 是设置里的会话导入页，`ImportSource = 'codex' | 'claude'` 两个源都支持，`SettingsView.tsx:542` **无条件渲染**，没吃 `awbHiddenVendors()`。
- 它**已经做过 AWB 适配**：`awbRequireRemoteWorkspace()` 打开后让用户挑目标 Server 工作区（`workspaceOptions` / `targetWorkingDirFor` / `pendingWorkspaceCount`）。
- `codex-local-sessions.ts` 是这条链路的底层扫描解析库，被 `localDb/ipc/session-import.ts`、`localDb/ipc/messages.ts`、`session-share/sessionShareExport|Import.ts` 共用。源在桌面本机、靶在 Server 工作区，本来就该这样，不存在「Server 侧等价物」这个问题。

真正的缺口只有一处，且是静默失败：`maker-host/index.ts:1522` 把 `prepareCodexResumeSession` 接到 `prepareExternalCodexSessionForResume`，而后者写的是 `getDesktopCodexHome()`——**桌面本机**的 codex state DB 与 rollout 文件。AWB 下 codex 跑在 Server，rollout 必须落在 Server 的 `$CODEX_HOME`；照现状会在桌面准备得好好的，Server 上的 daemon 根本读不到，导入进来的会话点开就是没有历史。

所以本计划要做的是：**AWB 会话走 Server 侧的 rollout 落点**（把导入产物投进 operator 的 `$CODEX_HOME`，再用 `thread/resume` 从磁盘 rollout 恢复），而不是新建一套 Server 侧会话导入。

`方案 §10.4 #5`「侧栏项目右键 · 同步此项目的 Codex 任务」是另一件事——那个入口读桌面本机 rollout，按 `方案` 的判据保持隐藏。

## 目标结构

### 服务端新增 / 改动

```
server/
├─ execution-node/awb_node/
│  ├─ session/codex_host.py            ← 新增。CodexHost，对标 session/ccmgr.py 的 CcMgrHost
│  ├─ app.py                           ← 改。加 @app.websocket("/codex-app-server")，复用 _ws_auth()
│  ├─ rpc.py                           ← 改。加 codex_subscription_usage
│  ├─ node_ops.py                      ← 改。加 codex_status；session_stop 按 engine 分流
│  └─ resources.py                     ← 改。_operator_snapshot 加平行的 "codex" 键；构造签名扩到两个 host
├─ shared/awb_common/
│  ├─ isolation.py                     ← 改。ensure_os_tree 加 codex 家目录；build_bwrap_command ro-bind /opt/awb/codex
│  ├─ config.py                        ← 改。isolation_env_allowlist 加 codex 变量（独立分支）
│  └─ engine/
│     ├─ codex_auth.py                 ← 新增。ChatGPT 主凭证存放/刷新 + 派生 auth.json 投递与撤除
│     ├─ gateway_proxy.py              ← 改。加 codex 用途实例；顺手删死代码 start_subscription_proxy
│     └─ models.py                     ← 改。list_models / agent_capabilities 长出 engine 维度
├─ control-plane/awb_cp/model_catalog.py  ← 改。engine 维度分桶
└─ tests/
   ├─ test_codex_host.py               ← 新增
   └─ test_isolation.py / test_engine_auth.py / test_secret_filter.py / test_model_catalog_snapshot.py  ← 扩展
```

固定路径与常量（不要另起名字）：

| 项 | 值 |
|---|---|
| codex 二进制 | `/opt/awb/codex/packages/standalone/current/codex`（codex-rs `managed_install.rs` 的硬约束，npm 包不满足） |
| daemon socket | `<personal_root>/state/codex/<operator_id>.sock`（**不得**落共享 supervisor 目录） |
| 派生凭证 | `$CODEX_HOME/auth.json`，属主 root、mode 0400，只写 `tokens.access_token` + `tokens.account_id` |
| 网关哨兵 env | `XDT_CODEX_API_KEY`，值为纯哨兵串，不复用任何内部凭证 |

### 客户端新增 / 改动

```
client/
├─ apps/desktop/src/main/
│  ├─ maker-host/awb-codex-transport.ts   ← 新增。createAwbCodexTransport（~80 行，直接用 ws 客户端类）
│  ├─ maker-host/codex-cc.ts              ← 新增。openAwbCodexSession，对标 awb-cc.ts
│  ├─ maker-host/awb-cc.ts                ← 改。抽出引擎无关的 resolveAwbWorkspacePath 供两引擎共用
│  ├─ maker-host/index.ts                 ← 改。getRemoteCodexTransport 分流判定（:1552 附近）
│  ├─ awb/remoteTurnChangeCapture.ts      ← 改。:357 的 provider:'claude-code' 参数化
│  └─ scheduler-host/runner.ts            ← 改。:526-533 调度执行闸
├─ packages/maker-core/src/agents/codex/index.ts  ← 改。12 处 remoteHostId 分流 + 附件守卫 + 鉴权短路 + 启动参数同构
└─ apps/desktop/src/
   ├─ shared/awbProductMode.ts            ← 改。awbHiddenVendors() 去掉 'codex'
   └─ renderer/...                        ← 改。门面与数据源（见分工表 F）
```

## 依赖规则

- `server/shared/awb_common/**` 不得 import `awb_node` / `awb_cp`；反向可以。
- **不要往 `CcMgrHost` 里塞 if-engine 分支**：`_TOKEN_GATED_METHODS`、`_PROTOCOL_VERSION`、NDJSON 脱敏全是 Claude 协议特定常量。`CodexHost` 是平行的新类，共用的只有 WS 骨架与脱敏工具。
- **codex 的 env 不要塞进现有 `ANTHROPIC_*` 分支**：那条分支带 Claude 网关改写逻辑，语义耦合。
- **`useAwbRemoteCatalog` 必须先加 agent 维度缓存 key**：它是模块级全局单例缓存，直接把 `agent:'claude-code'` 改成 codex 会污染 Claude 的缓存。
- 客户端不得新增任何持有引擎凭证的路径：桌面不持票，凭证边界全在 Server。
- maker-core 不得 import desktop；desktop 可以 import maker-core。

## 命名规则

| 层 | 约定 | 例 |
|---|---|---|
| Python 类 / 模块 | 与 Claude 侧平行，前缀换 codex | `CodexHost` / `codex_host.py` / `codex_auth.py` |
| 节点 RPC | 与 Claude 侧同形 | `codex_subscription_usage`（对齐 `claude_subscription_usage`）、`codex_status` |
| 能力字段 | 与 Claude 侧同形 | `codex_bin` / `codex_version`（对齐 `claude_bin` / `claude_version`） |
| TS 文件 | kebab-case，AWB 前缀表示「Server 形态」 | `awb-codex-transport.ts` / `codex-cc.ts` |
| TS 导出 | 动词开头 | `createAwbCodexTransport` / `openAwbCodexSession` |
| 会话落库 | `sessions.engine` 写 `'codex'` | 列已存在（`store.py:393`，`VARCHAR(64) NOT NULL DEFAULT 'claude'`），**不动表结构** |
| 平台设置 | `engine_auth.mode` 保持二元，存值仍是 `claude_subscription` | 已落库的平台设置，语义读作「平台处于订阅模式」，**不要为了好看改这个字符串** |

## 任务映射

| 当前 | 目标 | 说明 |
|---|---|---|
| `getRemoteCodexTransport` 直接查 SSH pool（`maker-host/index.ts:1552`） | 先判 `isAwbBackedSession` / `reconstructSshProjectWorkingDir`，命中走 `createAwbCodexTransport` | 按字面判 `'awb'` 会把 SSH 项目整类漏掉 |
| `codexProxyActive = … && !remoteHostId`（maker-core `index.ts:2535`） | 去掉 `&& !remoteHostId`，proxy 起在 Server、per operator 一份 | 承载 recoveryRules 三条 strip+重试，没有它撞 `encrypted_content` 就是硬失败 |
| `spawnMode = remoteHostId ? undefined : credentialMode`（`:2145`） | AWB 下必须传凭证模式 | 网关/订阅两种模式都要透传 |
| `if (!remoteHostId) await waitForHostCredentialModeSwitch`（`:2169`） | AWB 下也要等 | 不等会撞进重建中的 daemon |
| `sessionReviewPlatform` 远程固定 `'linux'`（`:3984`） | 保持 | AWB Server 就是 Linux，白捡 |
| `usesLocalAuth = !remoteHostId` → `auth.invalidate`（`:2634`） | 保持 | AWB 凭证在 Server，确实不该动桌面的 |
| 附件守卫（maker-core `index.ts:5295` 一带的 codex 对应位置） | awbBacked 豁免拦截 + 强制内联，**同时覆盖 `awb://` 与 `ssh://`** | 上游逻辑会把 AWB 附件功能整个拦掉 |
| `awbHiddenVendors()` 返回 `['codex']`（`awbProductMode.ts:122`） | 返回空 | 9 个消费文件跟着解开，**含 `scheduler-host/runner.ts:528`** |
| `useAwbRemoteCatalog.ts:52-58` 写死 `agent:'claude-code'` | 加 agent 维度缓存 key，按会话引擎取 | 直接改会污染 Claude 缓存 |
| `AboutSection.tsx:74-90` 写死 `agent:'claude-code'` | 平行加 codex 版本行，探不到显示「尚未就绪」 | 与 Claude 行同款降级 |
| `MemorySection.tsx:54-55` 过滤掉 codex 记忆行 | 放开 filter | `memoryGet/Set` 本身 engine 通用 |
| `main/usage/codexWebUsage.ts` 直连 `chatgpt.com/.../wham/usage` | AWB 会话走节点 RPC `codex_subscription_usage` 代查，返回同一形状 | **不是**启用直连；桌面不持票。解析与渲染原样复用 |
| `TodaySpendChip.tsx:1224` `useCodexRateLimits(isCodexOauth && !isAnyRemoteSession)` | 加 `isAwbCodexSession` 放行，照同文件 `:1073-1075` 的 `isAwbClaudeSession` 写法 | 不放行则 AWB 会话下 codex 余量整块不显示 |
| `maker-host/index.ts:1522` `prepareCodexResumeSession` → `prepareExternalCodexSessionForResume`（写 `getDesktopCodexHome()`） | AWB 会话把 rollout 落到 Server 的 `$CODEX_HOME`，再由 `thread/resume` 从磁盘恢复 | **静默失败点**：照现状在桌面准备好，Server daemon 读不到，导入的会话点开没历史 |
| `ErrorBanner.tsx:69-77,174-184` 两条 codex 401 分支 | 新写第三条 AWB 分支：只说明状态，不给 `codex login` 引导、不给「同步登录态」按钮 | 两条现有分支都不能复用 |
| `codex-auth-link/-invalidation/-state/-oauth-readiness.ts` | AWB 会话下短路 | 没有对账对象 |
| `codex-global-rules/-skills/-plugins.ts` | Server 侧等价供给，参照 `isolation.py` 的 `CLAUDE_HOME_LINKED_DIRS` 相对软链 | 能力保留，数据源换成 Server |
| `codex-local-sessions.ts` + `SessionImportSection.tsx` | **保持现状不动**，导入链路已具备且已做 AWB 工作区适配 | 决策 #7 专项 |
| `gateway_proxy.py:428-468` `start_subscription_proxy` | 删除 | 零调用死代码，文件头自述 "unused lab leftover" |

## 子 Agent 并行计划

六个子 agent，目录互不重叠。主 agent 只做合流、跨组共享改动、文档与全量回归。

| 子 agent | Scope | 禁止触碰 | 主要任务 |
|---|---|---|---|
| **A · 服务端进程与桥** | `server/execution-node/awb_node/{session/codex_host.py,app.py,rpc.py,node_ops.py,resources.py}`、`server/tests/test_codex_host.py` | `session/ccmgr.py` 内部逻辑、`awb_common/**` | 新写 `CodexHost`（判活探 socket connect，**不查进程表**）、`/codex-app-server` WS 端点（复用 `_ws_auth()`）、`codex_subscription_usage` / `codex_status`、`session_stop` 按 engine 分流、资源快照加 codex 键 |
| **B · 服务端凭证与隔离** | `server/shared/awb_common/{isolation.py,config.py,engine/codex_auth.py,engine/gateway_proxy.py}`、`deploy/docker/Dockerfile*`、`server/tests/{test_isolation.py,test_engine_auth.py,test_secret_filter.py}` | `engine/models.py`、`awb_node/**` | Dockerfile 装 codex standalone + 构建期 `--version` 自检 + CP target `rm -rf`；bwrap ro-bind **必须走 `_declare_bind_parent_dirs`**；env allowlist 独立分支；派生 auth.json 的原子写（tmp+rename）/ 0400 / 切回网关时删除；`方案 §1.5` 五步软重启；codex 用途的 gateway proxy 实例（SSE 保持 `read1(65536)`） |
| **C · 服务端目录与用量** | `server/shared/awb_common/engine/models.py`、`awb_common/resume_id.py`、`server/control-plane/awb_cp/model_catalog.py`、`server/tests/test_model_catalog_snapshot.py` | `isolation.py`、`engine_auth.py`、`codex_auth.py`、`quota/token.py` | catalog 长出 engine 维度；`agent_capabilities` 吃 `agent:'codex'` 返回 `codex_bin`/`codex_version`；codex 权限模型（approval policy + sandbox mode）与 effort 档（minimal/low/medium/high）；`is_real_claude_resume_id` 平行一份。**不动 `quota/token.py`**——按决策 4，5 小时窗口对齐不做，平台计量沿用 `turns` 表现状 |
| **D · 桌面传输与接线** | `client/apps/desktop/src/main/maker-host/{awb-codex-transport.ts,codex-cc.ts,awb-cc.ts,index.ts}`、`main/awb/remoteTurnChangeCapture.ts`、对应 `__tests__` | `renderer/**`、`packages/maker-core/**`、`scheduler-host/**`、`main/usage/**` | 新写 transport（保留 state 三态机 / pendingWrites / 幂等 close，丢掉 SSH 特有的 120 行手搓 ws）；分流判定用 `isAwbBackedSession`；`codex-cc.ts` 做 cwd 映射 + 二进制解析 + MCP 注入（`beatrice_*` 整段复用）+ env 黑名单换成 `OPENAI_*`/`CODEX_*`；抽出 `resolveAwbWorkspacePath` 共用；`:1522` 的 `prepareCodexResumeSession` 在 AWB 下改走 Server `$CODEX_HOME` 落点 |
| **E · maker-core 引擎适配** | `client/packages/maker-core/src/agents/codex/**` | `agents/claude-code/**`、`apps/desktop/**` | 12 处 `remoteHostId` 分流**逐条**重判（判对的只有 `:2634` `:3984`）；附件守卫豁免 + 强制内联；桌面鉴权门禁短路；本地/远端启动参数同构清单 + 测试；`:2535` 去掉 `&& !remoteHostId`；Maker Memory 覆盖判据照抄 `resolveClaudeMemoryOverride` 四条规则 |
| **F · 渲染层门禁与门面** | `client/apps/desktop/src/shared/awbProductMode.ts`、`src/renderer/**`、`src/main/scheduler-host/runner.ts`、`src/main/usage/**`、`src/main/maker-ipc/usage.ts`、`shared/__tests__/awbProductMode.test.ts` | `main/maker-host/**`、`main/awb/**`、`renderer/components/settings/SessionImportSection.tsx`（已具备，不动） | `awbHiddenVendors()` 放空 + 9 个消费点；**runner 闸与 UI 同一批改**；`useAwbRemoteCatalog` 加 agent 缓存 key；关于页 / 记忆行 / 侧栏筛选放开；`ErrorBanner` 新写 AWB 401 分支；`TodaySpendChip:1224` 加 `isAwbCodexSession` 放行；`codexWebUsage` 的取数在 AWB 会话下换成节点 RPC 代查，**返回形状与 UI 一律不改** |
| **主 agent** | `docs/**`、`docs/adr/0010-*.md`、`client/apps/desktop/src/shared/awbProfile.ts`、跨组冲突文件、最终回归 | — | 写 ADR；同步隐藏清单 / RPC 文档；协调 B↔E 的 loopback proxy 跨端改动；grep `client/` 的服务端路径引用；跑全量回归与最终一致性检查 |

**已知跨组耦合，主 agent 负责收口**：

1. loopback proxy —— 服务端起进程（B）+ 客户端去掉 `&& !remoteHostId`（E）。B 先落 Server 侧并给出端口/socket 约定，E 再改判定。
2. `agent_capabilities({agent:'codex'})` —— C 提供返回字段，D 消费，F 在关于页消费。C 先定字段名（`codex_bin` / `codex_version`），另外两组按名接。
3. `codex_subscription_usage` —— A 提供 RPC，F 消费。

### 模型与思考强度

**子 agent 默认 Sonnet。** 只有同时满足两条才换 Opus：产物**没办法验证**（跑不了测试、没有现成实现可逐段对照、主 agent 抽查也看不出对错），**并且**要读很多代码才判得了。缺一条就还是 Sonnet；只差第二条（无法验证但只需读一小片）→ 主 agent 自己做，不下放。

**档位是另一个维度**，与模型选择不绑定，同一批子 agent 可以档位不同。

| 组 | 模型 / 档 | 依据 |
|---|---|---|
| 主 agent | Opus · 高 | 全是判断题：跨组耦合的先后、P1 闸、最终报告那两张表 |
| **E1 · 12 处 `remoteHostId` 逐条重判** | **Opus · 高** | 全案唯一符合例外条件的产物：没有测试会红、没有对照实现、判错是静默降级，且要深读 `agents/codex/index.ts` 一大片。**判定交回主 agent 逐条复核后才进最终报告** |
| B 凭证与隔离 | Sonnet · 高 | `stat` 验属主/mode、以 operator 身份实读——有 oracle，所以 Sonnet；但验不了「切回网关忘了删 auth.json」这类时序，所以给高档 |
| E2 · maker-core 其余（附件守卫、鉴权短路、启动参数同构、记忆判据） | Sonnet · 中高 | 都有测试兜底 |
| A 服务端进程与桥 | Sonnet · 中高 | 有 `ccmgr.py` 对照，但判活探 socket、`session_stop` 分流是判断点 |
| D 桌面传输与接线 | Sonnet · 中 | transport 有 `codex-remote-transport.ts` 逐段对照 |
| C 目录与用量、F 门禁与门面 | Sonnet · 中 | 照 Claude 那份平行写 + 删门禁条目 |

探索、搜索、定位、列举调用点这类子任务**一律 Sonnet，且宁可多起几个并行**——瓶颈是覆盖面不是推理深度。

不要开 fast 模式：这个任务的主要失败模式是「自信地写错然后报告完成」，用判断质量换输出速度是反向交易。

思考 token 计进 goal 预算——全程高档容易在 Phase 3 之前就撞掉 60% 阈值，按上表分配，别图省事全用一个档。

## 实施计划

### Phase 0 · 基线扫描（不改文件）

- [ ] 读 `方案 §2.5`（骨架映射表）、`§4.4`（12 处分流）、`§10`（验收），读 `顺序` 全文
- [ ] 读 `docs/guides/Codex接入-P1实测结论.md`，回报三项判定
- [ ] 回报计数：`rg -c "awbHiddenVendors" client/apps/desktop/src` 的命中文件数；`rg -n "remoteHostId" client/packages/maker-core/src/agents/codex/index.ts | wc -l`
- [ ] 跑一次基线回归并记录数字（当前为 `581 passed, 24 subtests`）

### Phase 1 · 服务端骨架（对应 顺序 P2 / 里程碑 A 的代码面）

- [ ] B：Dockerfile 二进制安装段 + 构建期自检 + CP target 清除 + `Dockerfile.offline` 同步
- [ ] B：`isolation.py` 家目录 + ro-bind + `_declare_bind_parent_dirs`；`config.py` env allowlist 独立分支
- [ ] B：`codex_auth.py` 主凭证存放/刷新 + 派生 auth.json 投递/撤除 + 五步软重启
- [ ] A：`codex_host.py` + `/codex-app-server` WS 端点
- [ ] A/B：`test_codex_host.py`、`test_isolation.py` bwrap 挂载断言、`test_engine_auth.py` 扩展；**必测**「配了但没传进去」的静默失败，以及 root 写入后**以 operator 身份实际读取**

### Phase 2 · 客户端骨架（对应 顺序 P3 / 里程碑 B 的代码面）

- [ ] D：`awb-codex-transport.ts` + 单测（state 机 / pendingWrites / 幂等 close）
- [ ] D：分流判定改造 + 单测同时覆盖 `awb://` 与 `ssh://`
- [ ] D：`codex-cc.ts` 最小接线（cwd 映射 + 二进制解析）
- [ ] C：catalog engine 维度 + `agent_capabilities` 吃 `agent:'codex'`

### Phase 3 · 从能跑到能用（对应 顺序 P4）

- [ ] E：附件守卫（最高优先，最易漏）
- [ ] E：桌面鉴权门禁短路
- [ ] B/E：凭证轮换软重启链路打通，turn 中的会话 fail closed。**验法是切 `AWB_ENGINE_AUTH_MODE`**（订阅凭证给假的即可），看存活会话走的是抑制副作用的软重启 + `thread/resume` 续聊，还是被裸杀
- [ ] B：堵计量后门——配置层锁死 provider 或网络层限制出站 host，让 operator 自己跑 `codex login` 之后仍然走不通。**网关模式下就要实测**，不能只靠订阅模式那份 0400 文件
- [ ] E：12 处 `remoteHostId` 分流逐条重判，每条在 commit 说明里写清判定结论
- [ ] B/E：loopback proxy 搬到 Server，`&& !remoteHostId` 去掉，`supports_websockets` 的 upgrade 转发
- [ ] E：本地/远端启动参数同构清单 + 测试
- [ ] E：Maker Memory 覆盖判据
- [ ] D：MCP 注入整段复用 + 配置代际变化通知活跃 session 重连
- [ ] D：`prepareCodexResumeSession` 在 AWB 会话下把 rollout 落到 Server `$CODEX_HOME`，导入的 codex 会话点开有历史（决策 7 专项）
- [ ] C：resume 判定平行一份。**不动 `quota/token.py`**
- [ ] A：`codex_subscription_usage` 返回与 `wham/usage` 同形状（`rate_limit.primary_window` / `secondary_window` / `plan_type` / `credits`）

### Phase 4 · 门禁与门面（对应 顺序 P5）

- [ ] F：`awbHiddenVendors()` 放空 + 9 个消费点 + **runner 闸同一批改**
- [ ] F：`useAwbRemoteCatalog` agent 缓存 key、关于页、记忆行、侧栏筛选
- [ ] F：用量按决策 4——`TodaySpendChip:1224` 放行 AWB codex 会话，取数换节点代查，**UI 与快照形状不动**
- [ ] F：`ErrorBanner` 新写 AWB 401 分支
- [ ] F：确认 `方案 §10.4` 五处仍不露出

### Phase 5 · 收尾（对应 顺序 P7 的可远程部分）

- [ ] 主：写 `docs/adr/0010-*.md`，说明推翻 ADR-0002「弱化 Codex/IM」的理由与范围边界（只做 Server 侧桥接，不接上游 codex 全套本地 UI/登录），并引用 P1 结论
- [ ] 主：`AWB-隐藏清单.md` 放开条目**整行删除**，继续藏的改写理由为「本机专有能力级屏蔽」
- [ ] 主：`docs/protocol/RPC方法.md` 凭证边界表加 ChatGPT 订阅一行，`agent_capabilities` 措辞改引擎中立
- [ ] 主：`scripts/smoke/` 加 codex 桥连通性 smoke（硬连接式，比照 `smoke_awb_ccmgr_bridge.mjs`），挂进 `smoke_mvp_all`
- [ ] 主：grep `client/` 的服务端路径引用
- [ ] 主：跑完整验证清单，写最终报告

## 验证清单

全部可在远程执行。**不跑 docker、不起 Electron、不跑全量 typecheck。**

- [ ] 服务端回归（排除 8 个依赖 MySQL 的文件）：
  ```bash
  cd server && python -m pytest -q -p no:cacheprovider \
    --ignore=tests/test_admin_isolation.py --ignore=tests/test_fs_rename.py \
    --ignore=tests/test_control_store_mysql.py --ignore=tests/test_server_download.py \
    --ignore=tests/test_workspace_exec.py --ignore=tests/test_resume_and_compact.py \
    --ignore=tests/test_workspace_delete.py --ignore=tests/test_mysql_config.py
  ```
  通过标准：**≥ 581 passed 且 0 failed**（581 是本次改动前的基线，新增用例只增不减）
- [ ] 新增服务端用例存在且被收集：`cd server && python -m pytest --collect-only -q tests/test_codex_host.py`
- [ ] maker-core codex 用例：`cd client/packages/maker-core && pnpm exec vitest run src/agents/codex/`
- [ ] 桌面改动相关用例（只跑 grep 出直接引用改动符号的文件，不跑全量）：
  `cd client/apps/desktop && pnpm exec vitest run src/main/maker-host/__tests__/ src/shared/__tests__/awbProductMode.test.ts`
- [ ] maker-core 类型：`cd client/packages/maker-core && pnpm exec tsc --noEmit`
- [ ] desktop 类型（**Phase 5 只跑一次**，跑前先 `ps aux | grep tsc` 确认没有并发；跑完检查仓库里有无 `core.<数字>`，有就删）：
  `cd client/apps/desktop && pnpm exec cross-env NODE_OPTIONS=--max-old-space-size=8192 tsc --noEmit -p tsconfig.json`
- [ ] 门禁已放开：`rg -n "'codex'" client/apps/desktop/src/shared/awbProductMode.ts` 在 `awbHiddenVendors` 函数体内**无命中**
- [ ] 没有按字面判 AWB：`rg -n "remoteHostId === 'awb'" client/ --glob '!node_modules'` **零命中**
- [ ] 双前缀覆盖：新增的每处路径前缀判断，其测试文件里 `awb://` 与 `ssh://` **都出现**
- [ ] 未动表结构：`git diff --stat` 中 `server/shared/awb_common/store.py`、`server/control-plane/awb_cp/control_store.py` **无建表语句改动**（`sessions.engine` 列已就绪）
- [ ] 死代码已删：`rg -n "start_subscription_proxy" server/` **零命中**
- [ ] 决策 4 落地：`rg -n "isAwbCodexSession" client/apps/desktop/src/renderer/components/status/TodaySpendChip.tsx` **有命中**；且 `git diff --stat` 中 `server/shared/awb_common/quota/token.py` **无改动**
- [ ] 决策 7 落地：`git diff --stat` 中 `renderer/components/settings/SessionImportSection.tsx` 与 `main/maker-host/codex-local-sessions.ts` **无改动**；`prepareCodexResumeSession` 的 AWB 分支有对应测试
- [ ] 隐藏清单已同步：`rg -n -i "codex" docs/guides/AWB-隐藏清单.md` 的剩余条目理由均为「本机专有能力级屏蔽」，无「已恢复 / 已废弃」字样
- [ ] 服务端路径引用无烂链：`rg -n "awb_server|python -m awb|admin-ui|server/cli" client/ --glob '!node_modules'` 命中项人工确认仍成立

## 交回人工的验收（远程做不了，本计划不负责）

代码完成后交给用户，在本机 lab、**网关模式下**按 `方案 §10.2` 走：AWB 项目 8 步走查 → SSH 项目同一套再走一遍 → 自动化任务建完手动 fire 一次。卡住时按 `方案 §10.3` 的失败信号对照表定位。

另外两条本轮也在人工侧验：切 `AWB_ENGINE_AUTH_MODE` 看软重启链路；operator 自己 `codex login` 之后确认仍走不通。

发版顺序**先服务端后客户端**，两个兼容方向都要验。**订阅模式在拿到 ChatGPT 订阅账号并补完风险登记那三项之前不得上线**。

## 最终报告要求

| 模块 | 子 agent | 修改范围 | 关键变更 | 验证结果 | 遗留项及原因 |
|---|---|---|---|---|---|

报告另附三张表：

**订阅模式未验清单** —— 上文风险登记那三项，逐项写代码落在哪、失败路径怎么观察、拿到订阅号后跑什么才算补上。

**决策落地对照** —— 上文「关键决策」6 项，逐项写实际落到哪个文件的哪段。

**12 处 `remoteHostId` 分流判定** —— `方案 §4.4` 每一行的最终处置（改了 / 保持 / 判定理由），不许留「待确认」。
