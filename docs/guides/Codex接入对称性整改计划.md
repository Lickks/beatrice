# Codex 接入对称性 — 扫描结论与整改计划

**扫描基线：** `fe7b73e0f..HEAD`（64 提交、162 文件、+17747/−720），HEAD `d372705c9`。
**判据：** 目标态是一个反事实 —— **当初就没摘 Codex，两个引擎一起做 AWB/SSH 适配，且此后持续跟进上游**。对每处差异问：如果当年两个引擎同时改，这里会长成现在这样吗？不会 → 是「先摘后装」留下的残留。

---

## 0. 扫描纪律（后续任何同类扫描都必须遵守）

**这台机器的搜索工具会静默漏匹配。** `grep` 实际是 ugrep；`rg` 是 shell 函数，被 `xargs` / `find -exec` 调用时静默返回空。

因此：

- **任何否定结论**（「没有」「零调用」「没接」「缺失」）必须两条都做到才可采信：① `git grep` 复核；② 直接打开目标文件读对应区段
- 两种工具结果不一致，以 `git grep` + 人工阅读为准
- 文件存在性用 `test -f` / `ls`，不要用 grep 推断
- 判断「上游有我们没有」前先排除目录改名假阳性（已知：上游 `cindy-brain/` = 本仓 `beatrice-brain/`）

---

## 1. 结论摘要

### 1.1 Codex 本体与上游的关系

**当年摘 Codex 是纯门禁式，没有截肢。** 五路证据：

1. ADR-0012 原文：「门禁是唯一挡路的东西……引擎对象一直在，只是入口被藏起来」
2. 解封是单文件一次改动：`7399c0718` 把 `awbProductMode.ts` 的 `hiddenVendors: ['codex']` 改成 `[]`
3. `agents/codex/` 整目录、`codex-proxy-host.ts` 等与 fork 点逐字节相同（品牌替换除外）
4. `codex-proxy-host.ts` / `codex-subagent-config.ts` / `subagent-live-cards.ts` 在本仓**整个历史只有一条提交** —— `6f5c12985` 那次导入
5. `hiddenVendors` 现在类型即 `readonly []`

**所以与上游的差异只有一类：上游演进了，我们停在 fork 点。**

### 1.2 两个引擎的对称性

主体已同形。多处 Codex 做得比 Claude 更细：

| Codex 有、Claude 没有 | 位置 |
|---|---|
| 出口 proxy per-operator（Claude 全局一份） | `gateway_proxy.py:442-490` |
| 桥上行工作目录越界校验，按 params 字段验而非方法白名单 | `codex_host.py:137-198, 680` |
| 凭证锁 ro-bind + 权限位双层，显式拒绝「只靠权限位」 | `codex_auth.py:13-32` + `codex_host.py:460-466` |
| CP 目录快照 engine 串味防御（拿到别引擎数据记错误而非存下） | `awb_cp/model_catalog.py:183-198` |
| 独立 CPU tick 采样表，不与 Claude 共用 delta | `resources.py:180-182` |
| `session_stop` 如实上报未通知的 daemon 数 + warning，不静默算 0 | `node_ops.py:324-348` |
| `/tmp` `--perms 1777`（codex 嵌套 bwrap 暴露的坑，修完两边受益） | `isolation.py:901-915` |
| 大量「没接就明说」而非伪造：`codex_session_list_not_implemented`、订阅目录报 error 不退回 Claude 目录 | `resources.py:407-412`、`models.py:770-781` |

**两处方向反转：Codex 写对了，Claude 还留着老账。** 见 §3.4。

---

## 2. 已核实为「已做到」

这份清单与缺口同等重要 —— 它划定了不要重复劳动的边界。全部经 `git grep` + 阅读复核。

### 2.1 客户端

- `openAwbCodexSession` 接在 `maker-host/index.ts:1723`，由 `isAwbBackedSession` 守卫、fail-loud throw
- AWB/SSH codex 会话拿到 **9 个 MCP server**：`beatrice_ssh` 无条件 + `beatrice_issue` + 7 个桌面能力代理
- MCP 供给链完整：`codex-cc.ts` 拼扁平键 → `prepareRemoteCodexSession` → `ThreadStartParams.config` → transport → `/codex-app-server`
- socket env 问题由第二条 `/cc-mgr` WS 解决：`callback/attach` 返回 daemon 自算的 `buildCallbackEnv`，两个引擎共用
- `ssh_target_set` 已绑定；SSH 项目系统提示已注入且**用的是 codex 的工具名**（`shell` / `apply_patch`，不是 Claude 的 `Read`/`Write`）
- transport 路径翻译覆盖 `cwd` / `runtimeWorkspaceRoots` / `cwds` / `perCwdExtraUserRoots` / `params.config` 嵌套键，且**有防过度翻译守卫**（只对 `isAwbBackedWorkdir` 为真的值翻译，桌面绝对路径原样透传）
- `resolveAwbWorkspacePath` 全仓唯一实现，两引擎共用
- 分流判定零字面量：`isAwbCodexRemoteHost` / `isAwbBackedSession`，三处 fail-closed、两处 fail-loud
- codex 用量上报到 Server，覆盖 `awb://` 与 `ssh://`
- 改动集 `provider` 按 `session.agentKind` 落库，有回归钉子
- `useAwbRemoteCatalog` 按 agent 分缓存；`useAgentCapabilities` 按 `(deviceId, agentKind)` 分缓存
- `awbHiddenVendors()` 恒空，6 个消费点全部直接消费它，无第二道门禁
- `ErrorBanner` codex 401 三态（`awb://` / `ssh://` / 真远端 SSH）逐一钉住 —— 本轮落地最扎实的一处
- 自动化任务 codex 在 `awb://` 与 `ssh://` 上都能 fire，有 `it.each` 双前缀用例

### 2.2 服务端

- 判活探 socket 不查进程表；spawn 串行化；stale daemon 按 cmdline 清理；socket 目录 chown 0700
- `build_child_env(engine="codex")` **传参链路无遗漏**（全仓 4 个调用点逐个核过）
- `/opt/awb/codex` 与 `extra_ro_bind_pairs` 的 dest **都走了** `_declare_bind_parent_dirs`
- codex home / `.codex` / `.agents` / `state/codex` 全进 `ensure_os_tree` 并 chown 0700
- `/codex-app-server` 与 `/cc-mgr` 同一套 `_ws_auth`、同一个额度闸、同一个 `record_compliance_hit`
- codex 三个 token（access/refresh/id）都进脱敏集合
- 切回网关时派生 auth.json 删干净，删失败抛不吞
- 凭证锁 fail-closed：没有可挂的文件就拒绝 spawn
- 网关 key 轮换 / 切认证模式 / 账号停用三条路径，codex daemon 与其 proxy 都停
- `codex_status` 三条路径齐全 + operator/admin 鉴权分级
- 就绪探针加了 codex 但**没进** `required`
- CP 模型目录按 (mode × engine) 二维分桶，两份互不覆盖
- `usage_report` 的 engine 服务端派生，不听客户端
- 本轮没动表结构，不需要新 ALTER
- Dockerfile codex 版本 + sha256 双 pin + 构建期自检；CP 镜像无引擎二进制

### 2.3 测试

- 服务端 codex 相关：**182 passed, 1 skipped**（唯一 skip 是非 root 环境的 `test_codex_derived_auth_json_root_write_operator_read`，属环境探测，合规）
- 全部 8 个 skip 条件都是环境探测（POSIX / root / socket API / 二进制存在性），**没有一条是「配置缺失就默认跳过」**
- 四个 codex 专属测试文件内部零 skip，每次真跑
- 五个 codex smoke 全部硬连接式，拿不到真环境时报错退出而非假装通过

---

## 3. 遗漏与偏差

### 3.1 立刻咬人的

| # | 问题 | 证据 | 后果 |
|---|---|---|---|
| 1 | **`smoke_mvp_all` 总闸从第 2 步就断** | `smoke_awb_product_mode.mjs:27` 仍断言 `hiddenVendors: ['codex']`，而 `7399c0718` 已改成 `[]`；总闸 `set -euo pipefail`，该脚本在第 11 行 | 后面挂上去的 ccmgr / codex 桥 smoke **从未被总闸跑到过**，已 46 个提交 |
| 2 | **上游追平一行没做** | `git diff fe7b73e0f..HEAD` 对 `codex-proxy-host.ts` / `codex-subagent-config.ts` / `subagent-live-cards.ts` 为空 | 见 §3.5 |

### 3.2 判据漂移

| # | 问题 | 证据 |
|---|---|---|
| 3 | **`awbBacked` 判据三份，只修了一份** | `862911468` 把 `shared/awbProfile.ts` 的 `isAwbBackedSession` 补成三臂（提交说明记了实测代价：codex 改完文件一张卡片没有，日志只留 `turn change-set has no visible user anchor`）。但 `claude-code/index.ts:1048` 与 `codex/index.ts:2933` 两份逐字相同的副本仍是两臂，缺 `awb://` 那条 |
| 4 | **`awb/worktree.ts:40` 只判 `awb://`** | `isAwbWorktreeInput` 单臂，false 分支路由到桌面本机 `WorktreeManager`。`ssh://host/dir` 项目会拿本机不存在的路径跑 git。**两个引擎同时中招**，先前就有 |

第 3 条是本轮内部已经发生的漂移，正是「该抽出来共用却各写一份」的后果。反事实里 `isAwbBackedSession` 会和 `AWB_REMOTE_HOST_ID` 一起放在 `base-agent.ts`。

### 3.3 订阅模式的地雷（当前不活，上线前必须解决）

网关模式是产品路径，那边派生 auth.json 被 `remove_derived_auth_json` 删掉且不挂载，所以下列当前均不生效。但 ADR-0012 已写明订阅模式未经实测不得上线，这几条应并入那份前置条件。

| # | 问题 | 证据 |
|---|---|---|
| 5 | **operator 可读平台 ChatGPT token** | 派生 auth.json 是 `uid=0, gid=<operator 主组>, mode=0440`（`codex_auth.py:237`），ro-bind 到 operator 自己 personal_root 下的 `$CODEX_HOME/auth.json`。ADR-0012 明写不能用 0400（codex 要以 operator 身份读），ro-bind 挡覆写与删除、**不挡读**。对照 Claude：token 只走 env，且被 `awb-clean-*.sh` 从 bash/env/printenv unset。**不变量 12 的原文含「读取」** |
| 6 | **二进制 WS 帧绕过额度闸 + 工作目录校验** | `codex_host.py:729-732`：文本帧走 `send_text_upstream`（两道闸），`elif message.get("bytes")` 直接转发。cc-mgr 两种帧一视同仁（`ccmgr.py:735-738`）。桥入参是 operator 可控输入 |
| 7 | **平台凭证管理面整条不存在** | `codex_auth.save_oauth` / `clear_oauth` / `status` 零外部调用方；`node_ops` 无 `codex_credential_*`（Claude 有四件套）。切订阅模式必然 fail-closed，管理员无入口放凭证 |
| 8 | **活 daemon 无凭证轮换通道** | `sync_credentials_for_operator` 的 docstring 要求调用方按五步软重启处理返回值，唯一调用点 `codex_host.py:454` 不接返回值且只在 spawn 时调。Claude 有 loopback refresh 端点（`app.py:274-302`），codex 无 |
| 9 | **订阅模式仍起 gateway proxy** | `codex_host.py:451` 无条件 `ensure_codex_proxy_for_operator`，链路上无 mode 判断。Claude 侧有 `if mode != MODE_SUBSCRIPTION`（`app.py:136`）。该模式下 codex 根本不走它，白扩一圈持有真网关 key 的暴露面 |
| 10 | **删号不清 codex-auth 派生文件** | `admin_service.delete_operator` 与 `user_data_cleanup` 都不碰 `<data_dir>/codex-auth/<op>.auth.json`。root:0700 目录内，是残留不是泄漏 |
| 11 | **`STATE_DIR` 口径与 `Settings.data_dir` 不一** | `codex_auth.py:94-99` import 时只读 `AWB_DATA_DIR`，而 `Settings.data_dir` 优先级是 `--data-dir > AWB_DATA_DIR > config.toml > 默认`。Docker 无影响；`deploy/config.example.toml:28` 那种裸机部署下同机双节点会共用一个 codex-auth 目录 |

### 3.4 Claude 侧的老账（方向反转）

| # | 问题 | 证据 |
|---|---|---|
| 12 | **鉴权门用 `awbRemote` 不是 `awbBacked`** | `claude-code/index.ts:1115,1118`。`ssh://` 项目的 Claude 会话会真去查桌面凭证，而 `DesktopClaudeAuthAdapter.getState()` 无 AWB 感知，可能抛 `AgentNotAuthenticatedError`，把用户导向产品模式下不存在的登录入口。Codex 同位置用 `awbBacked`（`codex/index.ts:2592`）并有专门用例；写 Codex 的人在 `:2927-2931` 注释里说明了 Claude 那种写法会炸，修了自己这侧没回头修 Claude |
| 13 | **`openAwbCcQueryFactory` 零测试** | Claude 自己的 AWB 会话入口函数，全仓无一处单测；Codex 对等函数 `openAwbCodexSession` 反而 `awb://` / `ssh://` 双覆盖 |

### 3.5 上游追平缺口（F 组）

| 文件 | 上游演进 | 我方 | 内容 |
|---|---|---|---|
| `maker-host/codex-proxy-host.ts` | +1163 | 仅品牌 | `subagentRoute` 锁定、DeepSeek V4 工具清洗、Kimi Coding、xAI/Grok Responses、`needsExecFunctionAdapter` |
| `maker-host/__tests__/codexProxyHost.test.ts` | +2199 | 0 | 配套 |
| `maker-host/codex-subagent-config.ts` | +250 | 仅品牌 | 8 个新导出（`resolveCodexSubagentRoutingProfile` 等） |
| `maker-host/__tests__/codex-subagent-config.test.ts` | +653 | 0 | 配套 |
| `agents/codex/subagent-live-cards.ts` + test | +277 / +254 | 0 | `lockSubagentModel`、`ThreadModelSource` 优先级、修 shutdown 误标 stopped |
| `agents/codex/index.ts` | +1839 | +412 | **三方合并，最硬的一块** |
| `agents/codex/index.test.ts` | +5482 | +546 | 配套 |
| `maker-host/codex-credential-switch.ts` | +74 | +13 | `isCodexThreadModelProviderIdentityMismatch` —— thread provider 与预期路由不一致时强制 close+resume，**与 AWB 凭证轮换直接相关** |
| `agents/codex/translator.ts` + test | +30 / +154 | 0 | 三处真实 bug：空 receiver 占位卡永远 running、`reasoningEffort` 不透传、citation 边界 |
| `agents/codex/app-server/host.ts` | +28 | 0 | `subagentRoute` / `codexOpenAiWebSocketsEnabled` 字段 |
| `agents/codex/app-server/stdioTransport.ts` | +2 | 0 | `windowsHide: true`，Windows 上会跳控制台窗口 |
| `localDb/codexHistoryPromptInit.ts` | +33 | 0 | prompt 版本号重放机制 |
| `beatrice-brain/codexImageClient.ts` | +96 | 0 | abort signal + 请求日志脱敏 |
| `agents/codex/yielded-exec-cell.ts` + test | 整文件缺失 | — | 检测 `functions.exec` 长跑 yield，防误判「已完成」 |
| `localDb/codexPlanState.ts` | 整文件缺失 | — | 计划模式跨重启持久化，**需 drizzle 迁移** |
| `maker-host/__tests__/codexExecFunctionAdapter.e2e.test.ts` | 整文件缺失 | — | 配套 |
| `maker-host/__tests__/codexAuthIsolatedSandbox.test.ts` | 整文件缺失 | — | 配套 |
| `maker-host/codex-gateway-config.ts` | +14 | 仅品牌 | 按子线程单独 426 降级 |
| `__tests__/usageBroadcasterCodexAccount.test.ts` | +327 | 0 | 用量/限流水合健壮性 |

### 3.6 功能缺口

| # | 缺口 | 位置 | 后果 |
|---|---|---|---|
| 14 | Codex Review 门禁没对 AWB 开洞 | `codex/index.ts:2934`；`:3751` 的 `reviewReadGrants` 缺 `!awbBacked`，是第二颗雷 | 同一工作区 Claude 能 Review，Codex 报错 |
| 15 | codex daemon 无会话上限 / idle 回收 | `codex_host.py:349-364` 不传 `extra`；Claude 有三个 `CC_MGR_*` env | 管理端两项设置对 codex 不生效 |
| 16 | 管理端 Web 零 codex | `frontend/` grep 零命中；CP 已注册 `admin_global_codex_model_catalog_refresh` 但前端不渲染 | 运维纯黑盒 |
| 17 | `doctor_operator` 无 codex 检查项 | `isolation.py:1675-1719` 只有 Claude 项 | codex-home 软链断了体检照报 ok |
| 18 | codex 目录不吃管理员覆盖表 | `models.py:783-785` 无 `apply_admin_overrides` | 同一模型 id 在两种会话里显示不同上下文窗口与显示名 |
| 19 | callback bridge 失败静默降级 | `codex-cc.ts:248-255` 只 warn；而 `MAKER_MEMORY_RULES` 已在 `codex/index.ts:2974` 先注入 | 提示词承诺了 memory，模型去调不存在的工具 |
| 20 | 无 Server 模型窗口下发 | Claude 有 `awb-model-window.ts`；codex 无对应物 | 上下文环可能误报，auto-compact 打错天花板 |
| 21 | legacy 裸路径 `ssh://` 行 Claude 修、Codex 不修 | Claude 在 `maker-host/index.ts:1154-1160` 重建 `ssh://host/dir`；codex 无 | 这类老行判成非 AWB，尝试本机 spawn |
| 22 | scheduler provider-rail 冻结只给 Claude | `scheduler-host/runner.ts:815-829,841-867` | codex 定时任务可能静默落到网关默认路由 |
| 23 | 侧边对话分叉 Codex 引擎级未接 | codex 不消费 `forkFromSdkSessionId` | 不是 AWB 专属，本地 codex 一样 |
| 24 | `turns` 表无 engine 列 | `store.py:410-431` | 管理端拆不出 token 归属，只能 join sessions 或解析 note |
| 25 | codex 取了用不上的改动集 lease | `register.ts:5629-5651` 对所有 AWB 会话调 `beginAwbRemoteTurnChangeCapture`，但预像通道只挂在 `claudeAgent` 上 | 空卡片被过滤，但 lease 会对同工作区的 Claude 会话产生 `concurrent-workspace` |
| 26 | `INPUT_COMPACT` 判据脱离能力位 | `register.ts:13025` 用字符串比较，`COMPACT_SESSION:14096` 用 `capabilities.manualCompact` | 当前结果一致，未来会分裂 |
| 27 | `session_create` 的 engine 不做枚举校验 | `rpc.py:877-879` | 写进 `"cODEX"` 会静默落 claude 分支 |

### 3.7 陈旧注释（「移除而非打补丁」）

行为都对了，注释没跟着删：

- `app.py:647-649` —— 说 `node_ops` 没有 `codex_status`，`node_ops.py:185,380` 早有了
- `NewMakerDraftRoute.tsx:855`、`SkillhubDetailView.tsx:750`、`SessionTabsBar.tsx:47` —— 三处仍在说 AWB 屏蔽 Codex
- `remoteTurnChangeCapture.ts:156-161` —— 说调用方还没按 `agentKind` 分流，`register.ts:5638` 已经传了
- `ChatInput.tsx:1560` —— 说「AWB product path is Claude/cc-mgr」

### 3.8 意外收获：Pi 引擎

超出本次范围，但同源。`agents/pi/` 里 `awbBacked` / `awbRemote` / `AWB_REMOTE_HOST_ID` / `ssh://` **一个都没有**，却照样调 `buildMemoryScopeKey` 与 `turnChangeCapture`。另有：

- `scheduleFormLogic.ts:128` / `ScheduleChips.tsx:60` 类型写死二选一，桌面画不出 Pi 定时任务（协议层 `RemoteScheduleAgentKind` 已三选一）
- `ConversationSearchBox.tsx:122-126` 侧栏筛选无 Pi 档
- `CCAgentSessionView.tsx:3404` usage-limit-recovery 把 Pi 静默映射成 `claude-code`

**第三个引擎完全没做 AWB 适配 —— 和当年 Codex 一模一样的处境。**

---

## 4. 整改优先级

| 序 | 组 | 条目 | 理由 |
|---|---|---|---|
| 1 | 总闸 | #1 | smoke 断了，后面所有桥 smoke 等于不存在 |
| 2 | 判据漂移 | #3 #4 | 会持续制造新 bug，且失败方式是静默走错分支 |
| 3 | Claude 老账 | #12 | 线上可触发：`ssh://` 项目的 Claude 会话被弹「未登录」 |
| 4 | 边界 | #6 | 额度闸唯一执行点被绕过 |
| 5 | 功能缺口 | #14 #19 #20 #22 | 用户可感知 |
| 6 | 上游追平 | §3.5 | 量最大，但与前面互不阻塞 |
| 7 | 订阅模式 | #5 #7 #8 #9 #10 #11 | 并入 ADR-0012 的上线前置条件 |
| 8 | 收尾 | #16 #17 #24 #27 + §3.7 | 运维面与陈旧注释 |

---

## 5. 固定约束（整改时同等强制）

- 禁止批量迁移脚本、AST 自动改写脚本、正则批量替换脚本，逐文件手改
- 禁止兼容性操作：不写 fallback/default/unknown，不做新旧双读、旧路径 re-export、双写或间接适配
- 判「归不归 Beatrice 管」一律用 `isAwbBackedSession` / `isAwbBackedWorkdir` / `isAwbCodexRemoteHost`
- 每处新增或改动的前缀判断，必须留一条测试同时覆盖 `awb://` 与 `ssh://`
- `skipif` 只能写环境探测，禁止「配置缺失就默认跳过」
- 禁止全量 typecheck / 全量单测；客户端只跑 `rg` 出的直接相关测试文件
- 禁止 `git stash`（本工作区有并发会话）；禁止在 Server 上起 Electron
- commit 说明必须中文，直接提在 `Beatrice` 分支，一个逻辑单元一次
- 行为改变后删除旧注释与旧文档条目，不留「已改为」「已废弃」
- 改 `store.py` / `control_store.py` 表结构必须同步 `deploy/production/sql/init-schema-*.sql`（#24 会触发此条）

---

## 6. 子 Agent 并行分工

按显式文件清单划分，保证零重叠。清单外的文件不碰，需要改动上报主 agent。

| 子 agent | 拥有并可写 | 禁止触碰 |
|---|---|---|
| S1 桥接 | `main/maker-host/codex-cc.ts`、`awb-codex-transport.ts`、`main/maker-host/index.ts` | `maker-host/` 下其余 |
| S2 引擎本体 | `packages/maker-core/src/agents/codex/**` | `agents/claude-code/**`、`base-agent.ts` |
| S3 桌面上层 | `main/maker-ipc/**`、`main/awb/**`、`main/turn-change-set/**`、`main/localDb/**`、`main/scheduler-host/**` | main 其余 |
| S4 渲染层 | `renderer/**` | 其余 |
| S5 执行节点 | `server/execution-node/**` | `server/shared/**` |
| S6 共享服务端 | `server/shared/awb_common/**`、`deploy/**` | `server/execution-node/**` |
| S7 Claude 侧 | `packages/maker-core/src/agents/claude-code/**` | 其余 |
| S8 上游追平 · maker-host | `main/maker-host/codex-proxy-host.ts`、`codex-subagent-config.ts`、`codex-credential-switch.ts`、`codex-gateway-config.ts` 及其 `__tests__` | S1 拥有的三个文件 |

**主 agent 独占**：`base-agent.ts`、`apps/desktop/src/shared/**`、`scripts/smoke/**`、`docs/**`、`CLAUDE.md`、所有 commit。

### 顺序硬约束

S2 与 S8 拥有的文件同时出现在 §3.5（上游追平）与 §3.6（功能缺口）里。**这两个 agent 必须先完成上游合并，再在合并后的基线上应用对称性改动。** 反过来做，新改的会被 +1839 行的合并覆盖。

第 3 条（`awbBacked` 判据三份）由主 agent 处理：判据应上移到 `base-agent.ts` 或直接复用 `shared/awbProfile.ts` 的口径，S2 与 S7 改调用点。

---

## 7. 验证清单

- [ ] `node scripts/smoke/smoke_awb_product_mode.mjs` 退出码 0
- [ ] `bash scripts/smoke/smoke_mvp_all.sh` 能走到并打印 `SMOKE_MVP_ALL_OK`
- [ ] `cd server && python -m pytest`（排除 8 个需 MySQL 的文件）0 failed，通过数不低于 691
- [ ] `git grep "awbBacked = awbRemote"` 零命中（判据已收敛到单一真源）
- [ ] `git grep -n "isAwbWorktreeInput" -A3` 显示 `ssh://` 已覆盖
- [ ] `git grep "awbRemote" -- 'client/packages/maker-core/src/agents/claude-code/'` 只剩推导 `awbBacked` 那一处
- [ ] `codex_host.py` 的二进制帧分支与文本帧走同一组闸
- [ ] 逐条列出新增测试名称及其覆盖的前缀（`awb://` / `ssh://`）
- [ ] `git diff --stat server/shared/awb_common/store.py` —— 若因 #24 有改动，确认 `init-schema-node.sql` 同步且补了 ALTER
- [ ] 本机 lab 走查 `Codex接入方案.md` §10.2 八步，AWB 与 SSH 项目各一遍
- [ ] §9 的端到端覆盖矩阵已填满，`awb://` 与 `ssh://` 两列都有观察结果

---

## 8. 最终报告格式

| 模块 | 子 agent | 修改范围 | 关键变更 | 验证结果 | 遗留项及原因 |
|---|---|---|---|---|---|

额外必须包含：

1. `agents/codex/index.ts` 三方合并中，我方 412 行 AWB 适配的逐条去向（保留 / 被上游覆盖 / 需重写）
2. 每条新增测试的名称与它覆盖的前缀
3. §9 的端到端覆盖矩阵（完整，不折叠）
4. 未修复项清单，每条给原因与触发的约束条款

---

## 9. 端到端验收规程（强制，每个 goal 都要走完）

### 9.0 为什么单测不够

实测教训两条，都发生在本仓：

- codex 会话在 AWB 下**一条消息都发不出去**（`awb://default` 当路径直传给 app-server），单测全绿，只有从桌面端真发一条消息才暴露
- SSH 项目的自动化任务 fire 成功、工作区解析正确、`status: success` —— 但那个任务只 echo 了一下路径，**没调用任何工具**，所以没碰到工具面的洞

**判据：验收动作必须真的走到被改动的那条代码路径上。**「测试通过」「任务 fire 成功」「smoke 绿了」都不算数。

### 9.1 在哪跑

- 代码改在**远程**（`Bash` 工具所在的 Linux）
- **跑起来的东西全在用户本机 Windows**：`D:\Document\项目管理系统\beatrice`，走 `host_exec`。桌面客户端、lab 的四个 Docker 容器（CP `8788`、节点 `8789`/`8790`、MySQL `3306`）都在那儿
- 远程**没装 docker**，起不了 lab；**禁止在远程起 Electron**

所以顺序是 **改完 → commit → push → 本机拉 → 重建 → 走查**。E2E 发现问题 → **回远程改 → 再 push → 本机再拉 → 再验**。

**不要在用户机器上直接改代码。**

### 9.2 同步到本机

```bash
# 远程
git push origin Beatrice

# 本机（host_exec，cwd = D:\Document\项目管理系统\beatrice）
git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice
```

本机有未提交改动导致 `pull` 失败 → **停下来问用户**，不要 `reset --hard` / `stash` / 强拉。

### 9.3 重建

改了什么就重建什么，`restart` 对 Server 不生效（代码是打进镜像的）：

| 改动面 | 重建动作 |
|---|---|
| `server/**` | `docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d`（只改 server 时 pip 层命中缓存，约 1–3 分钟） |
| `server/control-plane/frontend/` | 同上；验证强刷 `http://127.0.0.1:8788/admin/`，确认静态资源 hash 变化 |
| `client/apps/desktop/**`、被 desktop 引用的 `client/packages/**` | 杀 electron → 清 Vite 缓存 → 重起 dev（见下） |

起 dev 前先确认 lab 通：`curl http://127.0.0.1:8788/health`。

重起客户端三步，缺一不可：

1. `taskkill /F /IM electron.exe /T`（`shell: 'gitbash'` 时双斜杠 `//F //IM //T`）。**绝不能杀 `Beatrice.exe`** —— 那是用户正在用的发行版，也是 `host_exec` 的通道，杀掉就再也够不到用户机器
2. **每次都清** `client/apps/desktop/.vite` 与 `client/apps/desktop/node_modules/.vite`，不要等报错才清
3. 在 `client` 目录起（`shell: 'gitbash'`）：

```bash
XDT_ISOLATED=1 XDT_ISOLATED_NAME=dev \
AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788 \
pnpm --filter desktop run dev
```

等日志刷出 `registering maker:* IPC handlers` 那批行再开始验。控制台出现 `Failed to fetch dynamically imported module`、`chunk-*.js` 404、`Cannot find module './chatTransport-xxxx.js'` 都是同一类 Vite 旧缓存，回第 2 步重来，不要半热更硬撑。

### 9.4 覆盖矩阵（每个 goal 必须填满）

对本 goal 改动的**每一条**给一行：

| 条目 | 触发路径（怎么走到这行代码） | AWB 项目观察结果 | SSH 项目观察结果 | 证据 |
|---|---|---|---|---|

规则：

- **`awb://` 与 `ssh://` 两列都必须填。** CLAUDE.md 硬约束：只在 AWB 项目验过不算验完
- 「不适用」要写明理由，不能留空
- **触发路径**要具体到「点了哪个按钮 / 发了什么消息 / 调了哪个工具」。写不出触发路径，说明这条根本没被验到
- **证据** = 界面观察描述 / 日志片段 / Server 工作区里的文件内容 / 数据库行 / RPC 返回值。**不接受「应该可以」「逻辑上没问题」**

### 9.5 基线走查（无论改了什么都要走一遍）

`Codex接入方案.md` §10.2 八步，**AWB 项目与 SSH 项目各一遍**：

1. 新建对话 → 引擎选 Codex → 选工作区
2. 模型下拉有真实列表，不是空的
3. 权限档是 codex 那套（approval / sandbox），**不是** Claude 的 `ask / acceptEdits / auto / bypassPermissions`
4. 发一条消息 → **真出字**
5. 让它读写工作区文件 → 去 Server 工作区确认文件真的落了
6. 触发一次需要审批的操作 → 审批卡弹出、点了生效
7. 关掉会话重开 → 能 resume，历史还在
8. 管理端看用量 → 这一轮消耗记上了

SSH 项目那遍额外验：文件落在 Server 的 scratch 工作区，**操作远程机器走 `beatrice_ssh` 工具**。

再加 §10.4 五处「仍不该看到 Codex」逐个确认（`codex login` 引导、「同步登录态」按钮、本机用量直连、子代理默认模型节、项目右键同步 Codex 任务）。

### 9.6 收尾回归

E2E 走完后回远程跑一次回归并贴汇总行：

- `cd server && python -m pytest`（排除 8 个需 MySQL 的文件）
- `bash scripts/smoke/smoke_mvp_all.sh`
- 客户端只跑 `rg` 出的直接相关测试文件

出现新增 failed **不许通过改测试或加 skip 来「修复」**。
