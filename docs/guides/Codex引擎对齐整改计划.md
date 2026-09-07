# Codex 引擎对齐整改计划

**目标：** 把 Codex 在 AWB / SSH 下补成与 Claude Code 同形，消除「先摘引擎、后装引擎」留下的断链。
**目标状态：** 仓库等价于「当初接入 Cindy 上游时就没有移除 Codex，两个引擎一起做 AWB/SSH 适配」。
**技术栈：** Electron 桌面（`client/`，pnpm monorepo，TypeScript，vitest）+ Python 服务端（`server/`，pytest）。上游只读参照：`.cindy-upstream/base`（fork 点 v0.1.45-8）、`.cindy-upstream/latest`（v0.1.66）。

## 文档边界

本文档是**执行地图**；`/goal` 提示词是**执行契约**。目标设计、任务映射、子 agent 分工、阶段划分在这里；First action、Done when、Stop if、token budget 以 `/goal` 为准，冲突时以 `/goal` 为准。

## 不在本计划范围内

- **上游追平（约 12,000 行三方合并）**：`codex-proxy-host.ts` +1163、`codex-subagent-config.ts` +250、`agents/codex/index.ts` +1839、整文件缺失的 `yielded-exec-cell.ts` / `codexPlanState.ts` 等。这是「上游跑了我们停着」，与「两个引擎不同形」是两条独立的轴，本仓已有既定流程（`docs/guides/Cindy上游接入手册.md` + `sync-intake` 子 agent）。混进来会让 Done when 无法机械判定，也会把预算撑爆。**单独排一次。**
- **Cindy Review 对 codex 的产品范围决策**：现状是入口显式报错（`register.ts:7796`），体面且非静默。要不要开洞是产品决定，不是对齐缺陷。
- **订阅模式上线**：ADR-0012 的三项未实测结论继续成立。本计划只补凭证写入通道与落盘位置，**完成后订阅模式仍不得上线**。

## 固定约束

- 禁止使用批量迁移脚本、AST 自动改写脚本或正则批量替换脚本。逐文件手改。
- 禁止做兼容性操作，禁止写 fallback / default / unknown 分支，禁止新旧双读、旧路径 re-export、双写或间接适配；必须直接修改真实实现路径或真实调用路径。
- 必须启用多个子 agent，按互不重叠的**目录所有权**并行处理；主 agent 负责跨界决策、共享文件、合并与最终一致性检查。
- 必须按计划一次性推进到最终验收，不要做一步就停下来确认；只有触发 `/goal` Stop if 才能停止。

### 项目专属约束（来自 CLAUDE.md，同等强制）

- **commit 说明必须中文**：`type(scope): 中文说明`，body 也用中文。直接提在 `Beatrice` 分支，一个逻辑单元一次 commit，做完一块就提。
- **移除而非打补丁**：行为变了就删掉旧注释、旧文档条目、旧测试断言，不留「已改为」「已废弃」「以前是 X 现在是 Y」。
- **禁止 `git stash`** —— 本工作区有并发会话，stash 是全仓级无锁操作。
- **禁止在 Server 上起 Electron**；**禁止全量 typecheck**（`pnpm -r typecheck`、整仓 `tsc --noEmit`）；**禁止为小改动跑全量单测**，只跑与改动符号直接相关的测试文件。
- **`awb://` 与 `ssh://` 必须同时判**。判「这台机器归不归 Beatrice 管」一律用 `isAwbBackedSession` / `isAwbBackedWorkdir` / `isAwbCodexRemoteHost`，禁止写 `remoteHostId === 'awb'` 或 `!remoteHostId`。
- **新增任何前缀判断或 SSH 门禁，必须留一条测试同时覆盖 `awb://` 与 `ssh://` 两种工作目录。**
- **不许通过改测试或加 skip 来「修复」回归。** 例外只有一种：测试断言的是被本次修复正当改掉的旧代码文本（见 Phase 0），这时断言必须跟着改到新实现，并在 commit 里说明。
- **测试跳过不等于通过**：`skipif` 只能写环境探测（如 `shutil.which(...) is None`），不得写成「配置缺失就默认跳过」。
- **Linux 权限是功能正确性的一部分**：任何 root 写入 operator 树的路径，必须显式设 UID/GID 与 mode，并补一条「root 写入后 operator 身份可读写」的测试。
- **改了 `store.py` / `control_store.py` 表结构必须同步 `deploy/production/sql/init-schema-*.sql`。本计划不应触发此条，触发即 Stop。**
- **隔离不变量 15 条**（`docs/guides/隔离不变量.md`）破坏任一条按 P0，立即 Stop。

### 工具环境注意

- **`rg` 在这台机器上是 shell 函数**（包 `claude` 二进制），`xargs rg` / `find -exec rg` 会**静默返回空**而不是报错。批量搜索一律用 `grep -rn`。
- **否定结论必须二次确认**：「没有调用方」「上游没做 X」这类命题，换一种方式再验一遍（`git show ref:file | grep`、直接读目标区段）再写进结论。
- **客户端测试从 `client/apps/desktop` 目录跑**：`npx vitest run <file...>`。在 `client/` 根跑会报 `No projects matched the filter`。

## 目标结构

### 一、Codex 的 MCP 供给链

通道选定为 **`ThreadStartParams.config` 的扁平点号键**（Phase 1 结论，见文末「通道选型」）：

```
桌面 codex-cc.ts openAwbCodexSession()
  → maker-host/index.ts 注册 deps.prepareRemoteCodexSession
  → codex/index.ts startSession:awbBacked 时调它，返回值并进
      ThreadStartParams.config = { 'mcp_servers.beatrice_ssh.command': 'node',
                                   'mcp_servers.beatrice_ssh.args': […, '--session', sid] }
      ThreadStartParams.developerInstructions += SSH 项目说明
  → AwbCodexTransport → /codex-app-server WS（字节透传，config 原样过）
  → CodexHost 的 bwrap 沙箱已 ro-bind /opt/awb/cc-mgr（isolation.py:966），
    beatrice_* bundle 与 node 就位
```

对照 Claude 已通链路：`awb-cc.ts:396-441` 把 `mcpServers` 放进 `startParams` → cc-mgr 在 Server 侧 spawn。两个引擎共用同一份 bundle 与同一个投递位置，只是配置形状不同（Claude 是 `{type:'stdio',command,args}` 嵌套，codex 是扁平点号键）。

### 二、`build_child_env` 的 engine 分流（分支写好了，调用方不传参）

```
codex_host.py:298 _build_daemon_env()
  → build_child_env(settings, unix_user=…, home_dir=…, extra=…)   ← 缺 engine="codex"
  → isolation.py:450 if engine == "codex": …早返回…                ← 死代码
  → 实际走 Claude 分支：注入 ANTHROPIC_* / CLAUDE_CODE_OAUTH_TOKEN
```

`codex_host.py:304-306` 那段「保险丝」注释以为 Claude overlay 会跑、只是不挤掉 codex 的 key；而 `isolation.py` 的设计本意是整段跳过。两套心智模型，中间的 kwarg 丢了。

### 三、额度闸与拒答检测

```
/cc-mgr           → send_gate(token_quota.ensure_can_send) + on_refusal(scan_refusals)
/codex-app-server → 两者皆无，但 usage_report 照常入账
```

**后果**：codex 吃额度但不受额度拦截，超出去的量还会挤死用户自己的 Claude；`compliance_hits` 对 codex 永远是空的。

## 依赖规则

- `server/shared/awb_common/` 不得 import `awb_node` / `awb_cp`（单向依赖）。
- `client/packages/maker-core/` 不得 import Electron 或 `apps/desktop`（引擎本体保持可单测）。
- 引擎中立的判据函数放 `client/apps/desktop/src/shared/`（`awbProfile.ts` / `awbRemoteCatalog.ts`），main 与 renderer 共用，**不得各写一份**。
- Codex 专属常量（socket 路径、协议版本、env 键名）不得塞进 `CcMgrHost` / `engine_auth.py`。**平行文件，不做 if-engine 分支。**
- 引擎中立层带 `agent` 参数分流，不带引擎名。

## 命名规则

- 服务端 codex 模块沿用 `codex_host.py` / `codex_auth.py`，函数名与 Claude 对应物同形（`ensure_daemon` / `stop_all` / `sync_credentials_for_operator`）。
- 客户端：Claude 是 `awb-cc.ts`，Codex 是 `codex-cc.ts`，传输层 `awb-codex-transport.ts`。
- 节点 RPC 与 Claude 平行：`claude_credential_*` → `codex_credential_*`。

## 任务映射

### A 组 · 阻断级

| 当前 | 目标 | 依据 |
|---|---|---|
| `codex-cc.ts` 的 `openAwbCodexSession` / `buildAwbCodexMcpServersConfig` 零生产调用点 | 接进 `maker-host/index.ts:1423` 远端分支 | 三个独立扫描面各自确认 |
| `prepareCodexExtraSpawnConfig` 远端分支返回 `extraArgs: []`，不给 `buildSessionMcpConfig` | 按 Phase 1 选定通道下发 MCP 配置 | `maker-host/index.ts:1423-1443` |
| 无 `ssh_target_set` 绑定 | 对标 `awb-cc.ts:124-143` | SSH 工具默认指向本项目主机 |
| 无 SSH 项目系统提示 | 对标 `awb-cc.ts:149-164` | 告知模型自身 Read/Write 只作用于 Server 临时目录 |

### B 组 · 边界与计量

| 当前 | 目标 |
|---|---|
| `codex_host.py:298` 调 `build_child_env` 不传 `engine=` | 传 `engine="codex"`，激活 `isolation.py:450` 已有分支 |
| `/codex-app-server` 无 `send_gate` | 接 `token_quota.ensure_can_send`，对齐 `app.py:477-508` |
| `/codex-app-server` 无 `on_refusal` | 接 `scan_refusals`，对齐 `ccmgr.py:772` |
| `AdminService._stop_operator_runtime`（`:85-99`）只停 ccmgr | 同时停 codex daemon 与其 proxy。suspend/archive/delete/`user_data_cleanup` 全走它 |
| `AdminService._stop_all_daemons`（`:865-871`）只停 ccmgr | 同上，`platform_settings_set` 轮换凭证时漏停 |
| `stop_codex_proxy_for_operator`（`gateway_proxy.py:493`）零调用 | 接进 `CodexHost.stop_all` 与账号停用路径 |
| `_restart_gateway_proxy`（`admin_service.py:837`）只重启 Claude proxy | 同时重建 `_codex_proxies` |
| `secret_filter.collect_secret_values` 不含 codex token | 纳入 ChatGPT access / refresh / id token；把 `test_secret_filter.py:92` 那条「已知缺口」测试改成正向断言 |
| `codex_auth.STATE_DIR = /opt/awb/state/codex-auth` 在镜像可写层 | 改为从 `AWB_DATA_DIR` 派生，对齐 `engine_auth.py:183-196` |
| `codexHttpBridge.ts:363` 监听 `0.0.0.0`（上游 base 与 latest 均为 `127.0.0.1`） | 复核必要性：能收回 `127.0.0.1` 就收回；确需保留则收紧网段判定，并改掉 `:214` 已失真的注释 |
| 哨兵值两份：`OPERATOR_DUMMY_TOKEN`（`gateway_proxy.py:45`）vs `XDT_CODEX_API_KEY_SENTINEL`（`codex_host.py:104`，字面量是变量名本身） | 收敛为一份 |

### C 组 · 静默走错分支

| 当前 | 目标 |
|---|---|
| `awb-codex-transport.ts:115` 对 `runtimeWorkspaceRoots` 每项无条件调 `resolveAwbWorkspacePath` | 只翻 `awb://` / `ssh://` 前缀项；桌面绝对路径原样透传或不下发 |
| `translateWorkdirLine` 不下钻 `params.config` | 覆盖 `permissions.*.filesystem` 里作为 object key 的路径（`codex/index.ts:4151-4167`） |
| `codex/index.ts:4118` 把 `mutableExtraDirs` 送去远端 | 与上一条**二选一**：或对齐 `claude-code/index.ts:2968-2975` 远端不透传桌面参考目录 |
| `session-storage.ts:144` `current?.remoteHostId === 'awb'` | 改用 `isAwbBackedSession` 口径，并按 agentKind 区分「什么样的 id 该保留」：Codex 的 threadId 必须落库；SSH 项目的 `awb:` 绑定不得被 SDK uuid 覆盖 |
| `modelCatalogSnapshot.ts` 是不分 agent 的裸全局变量，`awb/ipc.ts:205` 对任意 `model_list`/`agent_capabilities` 回包无条件写入 | 按 agent 分 key，写入时从 params 取 agent |
| `commands/builtins.ts:398` 只判 `awb://` | 同时判 `ssh://`，否则 `/cmd` 拿 `ssh://host/dir` 当 cwd 在**用户桌面**上 spawn |
| `goal-host/sessionRestore.ts:59-72` 硬编码 `agentKind:'claude-code'` + `claude-sonnet-4-6` | 按会话实际引擎恢复 |
| `localDb/ipc/session-import.ts:280` 无条件 `SET agent_kind = 'cc'` | **先实测**：产品模式下导入一个本机 Codex 会话，看落库值。确认是漏改再修；若交接文案（`:271` 写「Codex → Claude Code」）说明是有意设计，则只补 UI 提示 |

### D 组 · 静默少功能

| 当前 | 目标 |
|---|---|
| `turn-change-set/store.ts:1100` `if (remote) return;` | 放行 AWB-backed。codex 的 `turn_diff` 由 app-server 原生算好，不需要本机 FS |
| `register.ts:5613` 调 `beginAwbRemoteTurnChangeCapture` 不传 `agentKind` | 传 `session.agentKind`，对齐同文件本地分支 `:5632` |
| `MessageStream.tsx:3168-3169` 展示侧用 `isAwbRemoteHostId` | 与采集侧同口径，否则 SSH 项目卡片录了看不到 |
| `register.ts:6515` AWB 分支不看 agentKind，落到只读 `.claude/skills` 的 Server RPC | 按引擎分流；Codex 读 `codex-home/skills` |
| `skillhub/awbRemoteInstall.ts:44-47` 无条件 `engine:'claude-code'`；装到 `~/.claude/skills/` | 引擎归属由 Server 下发；安装落引擎共享目录，对齐本机模式的 `~/.agents/skills` |
| `awb/fsBridge.ts:765` 与 `maker-beatrice-ssh/src/ssh2/remotefs.ts:166` 只放行 `.claude` | 同时放行 `.codex`（`.agents` 一并确认） |
| Maker Memory：提示词注入了、工具面没有、原生 memories 还被关掉 | 随 A 组 MCP 接通自然解决；接通后复验 |
| `useAgentCapabilities.ts:155` `isAwbSession \|\| agentKind === 'claude-code'` | 收紧为两者同时成立，否则 codex 的压缩按钮可点、确认框会弹、最后无提示空转 |
| `awb_cp/app.py:666` 只构造 Claude 一个 `ModelCatalogSnapshotManager` | 平行构造 codex 实例，否则 Admin Web 看不到 codex 目录 |
| `rpc.py:244` `codex_subscription_usage` 缺 `myQuota` | 对齐 `claude_subscription_usage`（`rpc.py:230-242`） |
| `is_real_codex_resume_id`（`resume_id.py:23-43`）零调用 | 接进 resume 路径，按 `sessions.engine` 分流 |
| `store.py:1305` `record_usage` 兜底记账会话恒为 `engine='claude'` | 按实际引擎写 |
| `init-schema-node.sql:58` COMMENT 写「引擎，生产固定 claude」 | 删掉这句已失真的注释 |
| `help-knowledge/` 6 个文件的 Codex 提及被清零 | 补回引擎共享的事实描述（skills / memory 两处最要紧），与整改后的真实行为一致 |

### E 组 · Claude 侧红线整改

| 当前 | 目标 |
|---|---|
| `claude-code/index.ts:1098,1101` 字面量 `opts.remoteHostId === 'awb'` | 改用 `isAwbBackedSession` 口径 |
| 同文件 `:1042,1045,1549,5695,5708,5778,5789` 用 `awbRemote` | 改用 `awbBacked`，覆盖 `ssh://` 项目 |

参照 `codex/index.ts:2929-2934` 的注释 —— **Codex 侧已经写对了，抄它**。

### F 组 · 测试与文档收口

| 当前 | 目标 |
|---|---|
| `todaySpendChip.test.ts:55,122,129` + `sessionAgentSwitchRemoteRouting.test.ts:688` 是红的 | 断言改到新实现（这四条钉的是被正当修复的旧代码文本） |
| `resolveAwbWorkspacePath`（`awb-cc.ts:188-213`）零真实测试，两个 codex 测试里都是 mock | 补真实测试，`awb://` 与 `ssh://` 两种前缀都覆盖，含 scratch 工作区按需创建 |
| Codex 计量上报调用点（`register.ts:5062-5091`）无测试 | 补测试。整段包在 `try/catch` 里，坏了的表现是管理端一条记录都没有 |
| `getRemoteCodexTransport`（`index.ts:1657`）/ `prepareCodexExtraSpawnConfig`（`:1423`）闭包本身无测试 | 补测试。判据函数改回 `isAwbRemoteHostId` 时现有测试全绿，而 SSH 项目会 100% 落进查不到的 pool |
| `codex-cc.test.ts:115` 断言 mock 的字符串拼接；`:32` 的 mock 丢了第二参 | 改成能真失败的断言 |
| `TodaySpendChip.popover.test.tsx:717-727` 两条用例断言字面相同 | 让 `awbCodexUsesSubscription` 翻转能被抓到 |
| `renderer/lib/{customProviderId,providerUpstreamErrorToast}.test.ts` 永远收集不到 | 移进 `__tests__/` 或调整 vitest include |
| `smoke_mvp_all.sh:20` 用环境变量把 codex 桥 smoke 挡成事实不跑，`SMOKE_MVP_ALL_OK` 仍无条件打印 | 未跑到时不得打印总闸 OK；`smoke_awb_ccmgr_bridge.mjs` 零调用点一并接上 |
| `docs/guides/Codex接入方案.md` §584 称 ccmgr smoke「是硬连接式的」 | 与事实对齐 |

## 子 Agent 并行计划

按**目录所有权**划分，零重叠。清单外的文件一律不碰，需要改就上报主 agent。

| 子 agent | 拥有并可写 | 禁止触碰 | 主要任务 |
|---|---|---|---|
| **S1 桥接层** | `client/apps/desktop/src/main/maker-host/**` | 其余一切 | A 组全部、C 组 transport 三条与 `session-storage.ts` |
| **S2 引擎与包** | `client/packages/**` | `apps/desktop/**` | C 组 `extraDirs`、E 组 Claude 红线整改、D 组 `remotefs.ts` 点目录 |
| **S3 桌面上层** | `client/apps/desktop/src/main/{maker-ipc,localDb,goal-host,turn-change-set,awb,commands,skillhub}/**` | `main/maker-host/**` | C 组 `modelCatalogSnapshot` / `builtins.ts` / `sessionRestore.ts` / `session-import.ts`、D 组桌面侧 |
| **S4 渲染与公共层** | `client/apps/desktop/src/{renderer,shared,preload}/**` | `main/**` | D 组 `MessageStream` / `useAgentCapabilities`、F 组渲染层测试 |
| **S5 执行节点** | `server/execution-node/**` | `server/shared/**` | B 组 `engine="codex"` / `send_gate` / `on_refusal`、D 组 `myQuota` 与 resume 分流 |
| **S6 共享服务端与部署** | `server/shared/**`、`deploy/**`、`scripts/smoke/**` | `server/execution-node/**` | B 组 admin / proxy / 脱敏 / STATE_DIR、F 组 smoke |

**主 agent 负责**：Phase 1 的通道选型决策、`docs/**` 全部、跨 S1/S5 的 MCP 链路合并、每 Phase 结束的一致性检查与 commit。

**跨界协议**：A 组的 MCP 链路同时落在 S1（客户端下发）与 S5/S6（服务端接收）。Phase 1 未定通道前，两侧都不得动手。

## 实施计划

### Phase 0 · 基线与止血

- [x] 服务端基线 **658 passed / 1 failed / 1 skipped**（`test_model_catalog_snapshot.py::…::test_unlabeled_refresh_does_not_poison_gateway_after_subscription`，全量并发下的线程竞态，单跑 3/3 绿）。远程没有 MySQL / Docker，8 个走 `test_mysql_util` 的文件按 `--ignore` 排除，其余整跑约 10 秒
- [x] 客户端基线 **72 passed / 4 failed**（`todaySpendChip.test.ts` 三条 + `sessionAgentSwitchRemoteRouting.test.ts` 一条）
- [x] 4 条红断言改到现行实现 → **76 passed / 0 failed**

**这一步必须最先做**：不先分离基线，后面无法判断新增失败。

### Phase 1 · MCP 下发通道选型（闸门）

**结论：选 ① `ThreadStartParams.config` 的扁平点号键。**

| 候选 | 判定 | 依据 |
|---|---|---|
| ① `ThreadStartParams.config` 塞 `mcp_servers.*` | **选中** | 合流点已存在且已通远端：`codex/index.ts` 的 `currentThreadWorkspaceConfig()` 把 `host.getSessionMcpConfig()` 并进 `config`，thread/start 与 thread/resume 都带，走的就是远端 transport。本机会话早已用这条通道下发 `mcp_servers.<name>.url`（`codexEnvironment.ts:410`），`capability-routing.ts:272` 也在同一命名空间写 `.enabled`。协议侧 `config` 是 `Record<string, unknown>`，桥是字节透传，服务端无需改动 |
| ② Server 写 `config.toml` 的 `[mcp_servers]` 段 | 不可行 | `config.toml` 是**per-operator** 的凭证/provider 锁，spawn 前由平台侧写好再 ro-bind 覆盖进 `$CODEX_HOME`（`codex_host.py:386-411`）。它承载不了 per-session 的 `--session <sessionId>`，而 `beatrice_ssh` 少了这个参数就默认不到本项目的主机和目录。且往凭证锁文件里掺会话级内容会削弱那道锁的语义 |
| ③ `CodexHost` spawn 时加 `-c` | 不可行 | app-server 是 **per-operator 常驻单例 daemon**，一个进程跑该 operator 的全部会话。spawn 时的 `-c` 同样只能是 per-operator，给不出 per-session 的 ssh 绑定；而且改配置要重启 daemon，会打断该 operator 正在跑的其它会话 |

需要的两处接线：`base-agent.ts` 新增 `prepareRemoteCodexSession` 钩子（`getRemoteCodexTransport` 是字节级、拿不到 per-session 上下文），以及 `isCodexProxyChannelReady()` 加 `!awbBacked` —— 那条出口 proxy 起在 Server 上，桌面的 registry 注入到不了它，不排除会让产品提示词静默丢失。

- [x] **实机验证**：本机 lab 的 `ssh://` 项目 codex 会话用 `beatrice_ssh.ssh_read` 读到了远端主机上的真实文件（证据见文末「实机验收」）

### Phase 2 · 阻断级（A 组）

- [ ] S1 接通客户端下发；S5/S6 接通服务端接收
- [ ] `ssh_target_set` 绑定 + SSH 项目系统提示
- [ ] 验收：SSH 项目的 codex 会话能用 `beatrice_ssh` 读到**远端主机**上的文件

### Phase 3 · 边界与计量（B 组，S5 + S6 为主）

- [ ] `engine="codex"` kwarg；补 `test_codex_host.py` 一条 `assert "CLAUDE_CODE_OAUTH_TOKEN" not in env`
- [ ] `send_gate` / `on_refusal`
- [ ] 停用/归档/删号停 codex daemon 与 proxy
- [ ] 网关轮换重建 codex proxy
- [ ] 脱敏纳入 codex token
- [ ] STATE_DIR 挪进 `AWB_DATA_DIR` 卷
- [ ] `codexHttpBridge` 监听收紧 + 改注释
- [ ] 哨兵值收敛

### Phase 4 · 静默走错分支（C 组）

- [ ] transport 两条 + `extraDirs` 择优
- [ ] `session-storage.ts` threadId 与 SSH 绑定
- [ ] `modelCatalogSnapshot` 按 agent 分 key
- [ ] `/cmd` 的 `ssh://` 分支
- [ ] `sessionRestore` 引擎归属
- [ ] `session-import` **先实测再定**

### Phase 5 · 静默少功能（D 组）

- [ ] 改动集三条（`store.ts:1100`、`register.ts:5613`、`MessageStream.tsx:3168`）
- [ ] skill 三条（列表分流、安装目录、引擎标签）+ `.codex` 点目录可见性
- [ ] compact 按钮判据
- [ ] 控制面 codex 模型目录
- [ ] `myQuota`、resume 分流、`record_usage` 引擎归属、SQL 注释
- [ ] `help-knowledge` 补回 Codex

### Phase 6 · Claude 侧红线 + 收口（E / F 组）

- [ ] `claude-code/index.ts` 9 处判据整改
- [ ] 补齐 F 组点名的测试
- [ ] smoke 去假绿并接上总闸
- [ ] 文档同步：`AWB-隐藏清单.md`、`RPC方法.md`、`Codex接入方案.md` §584、ADR-0012 补一句凭证通道已就绪
- [ ] 写 `docs/release/发版记录.md` 的 Codex 接入条目

## 验证清单

- [ ] `cd server && python -m pytest -q` —— passed 数不低于 Phase 0 基线，failed 数不高于基线
- [ ] 客户端：对每个 Phase 改动符号 `grep -rn` 出的测试文件，在 `client/apps/desktop` 下 `npx vitest run <file...>` 全绿
- [ ] `grep -rn "remoteHostId === 'awb'\|remoteHostId !== 'awb'" client/apps/desktop/src client/packages --include=*.ts --include=*.tsx` —— 除 `awbProfile.ts` 内部实现与常量比较外无命中
- [ ] `grep -rn "startsWith('awb://')" client/apps/desktop/src --include=*.ts --include=*.tsx` —— 每处命中要么同时判 `ssh://`，要么语义上确实只管 AWB 工作区
- [ ] `grep -rn "openAwbCodexSession\|buildAwbCodexMcpServersConfig" client --include=*.ts` —— 有生产调用点
- [ ] `grep -rn 'engine="codex"' server --include=*.py` —— `codex_host.py` 出现
- [ ] `grep -rn "send_gate" server/execution-node --include=*.py` —— `/codex-app-server` 出现
- [ ] `bash scripts/smoke/smoke_mvp_all.sh` —— codex 桥未跑到时不打印 `SMOKE_MVP_ALL_OK`
- [ ] 本机端到端（`host_exec`，`D:\Document\项目管理系统\beatrice`）：AWB 项目与 SSH 项目各起一个 codex 会话，验通 §10.2 八步；**重点补验第 7 步冷启动 resume**（本轮扫描发现 threadId 可能从未落库，与既有验收结论冲突）
- [ ] `git log --oneline` —— 每条 commit 说明为中文

## 最终报告

| 模块 | 子 agent | 修改范围 | 关键变更 | 验证结果 | 遗留项及原因 |
|---|---|---|---|---|---|
| 桥接层 | S1 | `main/maker-host/**` 5 文件 + 5 测试 | `openAwbCodexSession` 从零调用点接进 `prepareRemoteCodexSession`；MCP 描述改产扁平点号键、`beatrice_ssh` 补 `--session`；新增 `ssh_target_set` 绑定与 SSH 项目提示（按 codex 真实工具面 `shell`/`apply_patch` 写，不照抄 Claude 工具名）；transport 只翻 `awb://`/`ssh://` 前缀并下钻 `params.config` 的路径 key；`session-storage` 绑定保护改按 agentKind + AWB-backed | 91 passed（6 文件）。判据换回窄判实测会红：transport 1 条、session-storage 2 条 | 删掉 `resolveAwbCodexBin`/`realCwd`（自称就绪校验却吞错回默认值，且零消费点）与 `stripSensitiveCodexEnv`（零调用的投机代码） |
| 引擎与包 | S2 | `packages/maker-core`、`packages/maker-beatrice-ssh` | claude-code 7 处 `awbRemote`→`awbBacked`（含 send/steer 图片内联判定——SSH 项目发图片原本静默退化成纯文本路径）；鉴权门 2 处保留 host-id 语义并说明理由；远端不透传桌面 `extraDirs`（顺带堵住误触发 `readonly-references` 把读权限放宽到 `:root`）；remotefs 放行 `.codex` + `.agents` | codex `index.test.ts` 471、claude-code `__tests__` 604、maker-beatrice-ssh 93，全绿 | `pi/index.ts` 无同类字面量，不在红线范围 |
| 桌面上层 | S3 | `main/{maker-ipc,goal-host,turn-change-set,awb,commands,skillhub}/**` | 改动集补 codex 本地身份登记（只改 gate 是死代码，AWB 会话从未落过 anchorClientId）；`modelCatalogSnapshot` 按 agent 分 key；`/cmd` 同时判 `ssh://`；`sessionRestore` 按会话实际引擎；`.codex`/`.agents` 可见性；codex 计量判定抠成纯函数并补测试 | 408 passed（29 文件） | `session-import` 的 `agent_kind='cc'` 实测为**有意设计**，不改（依据：`convertImportedSessionToAwb` 函数头注释 + `buildHandoffText` 的 `fromLabel/toLabel` 已显式声明「Codex → Claude Code」） |
| 渲染与公共层 | S4 | `src/{renderer,shared,preload}/**` | `MessageStream` 展示侧与采集侧同口径（SSH 项目改动卡片原本录了看不到）；compact 判据收紧成只看 agentKind（原来 codex 按钮可点、弹框、空转）；`TodaySpendChip.popover` 两条同字面断言改成能抓翻转；两个从未被收集的测试文件移进 `__tests__/` | 113 passed（6 文件，含基线两份 76→77） | `ChatInput.tsx:1556` 的 `@` 预热内层窄判仍只判 `awb://`（纯预热优化，真实 `@` 走另一条已支持 `ssh://` 的路径）；`claudeResumeSessionId` 命名与多引擎现状错位，改它要动 main 十余处调用点 |
| 执行节点 | S5 | `execution-node/**` | `build_child_env` 补 `engine="codex"`（此前 codex 走 Claude 分支，拿得到 `CLAUDE_CODE_OAUTH_TOKEN`）；`/codex-app-server` 接上 `send_gate` 与 `on_refusal`；`codex_subscription_usage` 补 `myQuota`；resume 按 `sessions.engine` 分流到 `is_real_codex_resume_id` | pytest 677 passed / 0 failed | `turn/steer` 是否也该过闸没有实测依据，留白并写进注释 |
| 共享服务端与部署 | S6 | `shared/**`、`control-plane/**`、`deploy/**`、`scripts/smoke/**` | 账号停用/归档/删号/凭证轮换四条路径同时停 codex daemon 与 proxy；`_restart_gateway_proxy` 与 `engine_auth_set` 重建 `_codex_proxies`；`codex_auth.STATE_DIR` 从 `AWB_DATA_DIR` 派生；控制面平行构造 codex 目录快照；smoke 两座桥未跑到不再打印总闸 OK | pytest 677 passed / 0 failed；smoke 实跑退出码 1、`SMOKE_MVP_ALL_OK` 出现 0 次 | Admin Web 前端没有 codex 目录 UI（只打通后端数据链路，前端是独立工作量） |
| 跨界与收口 | 主 agent | maker-core 契约、`mcp-integrations`、`terminal`、`help-knowledge`、`docs/**` | 新增 `prepareRemoteCodexSession` 钩子并把返回值合进 `ThreadStartParams.config` / `developerInstructions`；`isCodexProxyChannelReady` 加 `!awbBacked`；codex MCP 桥收回 `127.0.0.1`；`isolation.py` 的 codex 分支清掉 `ANTHROPIC_*`；`usage_report` 服务端派生引擎；`stop_daemon` 内收 proxy；`secret_filter` 纳入 ChatGPT 三个 token | 见下方基线对比 | SkillHub 授权扫描的 4 条既存红（`.pi/skills` 授权路径，与本计划无关） |

### 1. Phase 1 通道选型结论

**选 ① `ThreadStartParams.config` 的扁平点号键**，理由与另两条的失败方式见上文「Phase 1」表。

需要的两处接线是本计划新增的：`base-agent.ts` 的 `prepareRemoteCodexSession` 钩子（`getRemoteCodexTransport` 是字节级、拿不到 per-session 上下文），以及 `isCodexProxyChannelReady()` 的 `!awbBacked` —— 后者是排查通道时才发现的一条独立断链：AWB 会话的 `codexProxyActive` 为真且不走 WebSocket 时，产品提示词会被判去走桌面 proxy 的 registry 注入通道，而那条 proxy 起在 Server 上，桌面注入永远到不了它 —— 既不写 `developerInstructions`、也没人读走 registry，提示词静默丢失。

服务端零改动即可承载：`/codex-app-server` 是字节透传桥，`config` 原样过；`/opt/awb/cc-mgr`（`beatrice_*` bundle 所在）本来就在 codex daemon 的 bwrap 沙箱 ro-bind 列表里（`isolation.py:966`）。

### 2. 基线对比

| | 前 | 后 |
|---|---|---|
| 服务端 pytest | 658 passed / **1 failed** / 1 skipped | **678 passed / 0 failed** / 1 skipped |
| `todaySpendChip.test.ts` | 15 passed / **3 failed** | 18 passed / 0 failed |
| `sessionAgentSwitchRemoteRouting.test.ts` | 57 passed / **1 failed** | 59 passed / 0 failed |

服务端排除 8 个走 `test_mysql_util` 的文件（远程无 MySQL/Docker）。基线那条 failed 是 `test_model_catalog_snapshot.py::…::test_unlabeled_refresh_does_not_poison_gateway_after_subscription`，全量并发下的线程竞态，单跑 3/3 绿；现在整体不再复现。

新增覆盖（全绿）：maker-host 91、桌面上层 408、渲染层 113、maker-core codex 471 / claude-code 604 / maker-beatrice-ssh 93、mcp-integrations 23、terminal 37。

顺带修掉两处**与 codex 无关的既存缺陷**，因为它们会污染上面的数字：`test_secret_filter.setUp` 用 `engine_auth.configure` 装了订阅模式的假 store 却从不还原（同进程后跑的用例全读到它，`test_isolation` 的网关用例只是按文件名顺序侥幸跑在前）；`registerIpcUsage.test.ts` 的 mock 漏了 `setTranscriptProviderResolver`，整个 describe 在注册阶段就抛（14 条全红，补上后 10 条恢复）。

### 3. 本计划范围外的遗留

1. **上游追平（约 12,000 行）** —— `codex-proxy-host.ts` +1163、`codex-subagent-config.ts` +250、`agents/codex/index.ts` +1839、整文件缺失的 `yielded-exec-cell.ts` / `codexPlanState.ts` 等。这是「上游跑了我们停着」，与「两个引擎不同形」是两条独立的轴；本仓已有既定流程（`Cindy上游接入手册.md` + `sync-intake` 子 agent）。混进来会让 Done when 无法机械判定。**单独排一次。**
2. **Cindy Review 对 codex 的产品范围决策** —— 现状是入口显式报错（`register.ts:7796`），体面且非静默。开不开洞是产品决定，不是对齐缺陷。
3. **订阅模式上线** —— ADR-0012 的三项未实测结论继续成立。本计划只补了凭证写入通道与落盘位置（`STATE_DIR` 挪进 `AWB_DATA_DIR` 卷、脱敏纳入 ChatGPT 三个 token），**完成后订阅模式仍不得上线。**

### 4. 实机验收（本机 lab，2026-09-05）

`ssh://` 项目的 codex 会话真的用 `beatrice_ssh` 读到了远端主机上的文件。

准备：`docker compose … up --build -d` 重建 lab（四个容器 healthy）→ 给 lab operator 注册 SSH 主机 `labhost`（10.0.9.227:13002）→ 在远端建标记文件 `/home/dev/codex-align-check/PROOF.txt`。

会话侧发的字节与桌面 `prepareRemoteCodexSession` 现在产出的完全一致（扁平 `mcp_servers.*` + 项目说明），只是绕开 Electron UI 直连 `/codex-app-server`：

```
[scratch workspace] /data/operators/alice/workspaces/ssh-labhost-home-dev-codex-align-check
[ssh_target_set]    {"target":{"host":"labhost","cwd":"/home/dev/codex-align-check"}}
[initialize]        codexHome = /data/operators/alice/home/.xdt-server/v1/codex-home
[thread/start]      ok  threadId = 01a06f53-27d9-7200-8761-d57723d4e1f7  model = gpt-5.6-sol
[mcpServerStatus/list] beatrice_ssh v0.0.1 —— ssh_exec / ssh_read / ssh_write / ssh_edit /
                       ssh_list / ssh_tree / ssh_grep / ssh_upload / ssh_download / ssh_list_hosts
```

`thread/start` 接受了 `config` 里的扁平键，codex daemon 据此把 `beatrice_ssh` 装了起来 —— MCP 供给链四端全通。随后一轮真实对话：

```
--- item/completed [mcpToolCall] ---
{ "server": "beatrice_ssh", "tool": "ssh_read", "status": "completed",
  "arguments": { "path": "/home/dev/codex-align-check/PROOF.txt" },
  "result": { "content": [{ "type": "text", "text":
     "{\"ok\":true,\"host\":\"labhost\",\"path\":\"/home/dev/codex-align-check/PROOF.txt\",
       \"content\":\"CODEX_SSH_PROOF_20260905_A7F3\\nthis file lives only on 10.0.9.227,
       not in the Server scratch workspace\\n\",\"size\":102,\"truncated\":false}" }] },
  "durationMs": 169 }

--- item/completed [agentMessage] ---
CODEX_SSH_PROOF_20260905_A7F3
this file lives only on 10.0.9.227, not in the Server scratch workspace
```

**注意 `arguments` 里只有 `path`、没有 `host`** —— 模型没被告知主机名，工具自己用上了本次新增的 `ssh_target_set` 会话绑定。读回的正是只存在于 10.0.9.227 上、不在 Server scratch 工作区里的那份内容。

验完清理：删掉远端 `authorized_keys` 里的临时公钥与标记目录、移除 lab operator 的 `labhost`、删掉本机与远程的临时文件。**lab 账号 `alice` 的密码在验收时被 admin 重置过**（原密码不可恢复），需要的话在 lab 管理端再重置一次。

### 5. 本机 lab 端到端实测（2026-09-05，账号 marcus）

在用户本机 lab 上把整轮接入的功能逐条跑通。协议层直连 `/codex-app-server`，客户端层通过 DevTools 协议驱动真实开发版渲染进程调 `window.electronAPI`（走的是完整客户端代码，不是点像素）。

| 组 | 用例 | 结果 |
|---|---|---|
| A | AWB codex 会话加载 `beatrice_ssh` 并可用（11 个工具） | ✅ |
| A | SSH 项目会话真读写远端主机文件；`ssh_target_set` 绑定生效（3/3 次调用不带 host） | ✅ |
| A | 项目提示词到位（全程未误用本地 shell） | ✅ |
| B1 | codex daemon 环境零 `ANTHROPIC_*` / `CLAUDE_*`；对照组：节点容器自身**有**这三个 key | ✅ |
| B2 | 额度闸：超额时 `turn/start` 被拒（`codex_quota_exceeded`），`thread/start` 不受影响 | ✅ |
| B3 | 拒答检测：真拒答帧命中，普通完成 / 其它错误 / 聊天提及全不误报；落库后管理端可见 | ✅ |
| B4 | 停用账号同时停掉 codex daemon 与其 proxy，别人的 proxy 不受连坐 | ✅ |
| B5 | 轮换网关地址后两个引擎的 proxy 都被换掉，换回后懒重建 | ✅ |
| B6/B7/B9 | 脱敏含 ChatGPT 三个 token；`STATE_DIR` 在 `/data/codex-auth`；哨兵值收敛为 `awb-proxy-token` | ✅ |
| B8 | 运行中的客户端 MCP 桥只监听 `127.0.0.1` | ✅ |
| C3 | codex threadId 落库；**重启客户端后续上同一 thread，模型准确复述上一轮** | ✅ |
| C4/C6 | 模型目录按 agent 分 key；会话行引擎为 codex、模型未被硬编码 | ✅ |
| D3/D4 | 技能按引擎分流（codex 看得到共享目录、看不到 `.claude` 专属）；`@` 扫描放行 `.codex` / `.agents` | ✅ |
| D5 | AWB codex 不提供手动压缩通道 | ✅ |
| D7/D8/D9 | `myQuota` 有值；resume 按引擎分流且占位符被拒；记账 note 标 `codex_session`，引擎服务端派生、客户端谎报无效 | ✅ |
| D10 | 客户端构建产物里帮助知识库已无「Codex 未开放」 | ✅ |
| D1 | codex 会话的改动集落库、`state=complete`、diff 可读、可回滚 | ✅ |

实测发现并修掉的三个真缺陷：

1. **codex 下发了八个必然起不来的 MCP server**（`beatrice_issue` + 七个桌面能力代理）。它们是回连型 bundle，要靠 `CC_MGR_SOCK` + `CC_MGR_SESSION_ID` 连回 cc-mgr daemon，而 codex 的 app-server 桥没有反向通道，bundle 当场 `exit(1)`，会话里留下工具面恒为空的 server。**已按 Claude 的做法补齐回连通道让它们真的能用**，见下节。
2. **`@` 扫描看不到 `.codex` / `.agents`**。客户端白名单其实是对的，但它只兜 `fs_list` BFS 那条 fallback；真正跑的是 `fs_tree` 快路，可见性由服务端决定，而服务端只放 `.claude`。
3. **`isAwbBackedSession` 对 `awb://` 与 `ssh://` 不对称**：后者按 workingDir 判，前者只认 `remoteHostId`，调用方漏带就整条会话被当成本机。

### 6. codex 的桌面能力回连通道（2026-09-05）

缺的不是那条链本身，而是链上的两环。Claude 的链路是：desktop 把 stdio 配置塞进 `query/start` → cc-mgr daemon 给回连型 bundle 注入 `CC_MGR_SOCK` + `CC_MGR_SESSION_ID` → bundle 连回同一个 unix socket → daemon 按 sessionId 找到 attached desktop 做 reverse-RPC。codex 的 thread 跑在官方 app-server 里，daemon 名下没有对应的 SDK 会话（`session/attach` 直接 `SESSION_NOT_FOUND`），于是既没有路由、也没人注 env。

补法：

- cc-mgr 新增 `callback/attach`（bundle 版本 0.0.26）：只登记 `attachedCtxBySession` 路由，不碰 registry、不建会话、不发 query 事件，并把 daemon 侧算好的整份回连 env 返回给调用方。
- 桌面在 codex 会话开场时单开一条 `/cc-mgr` WS 调它，把 env 按 codex 的扁平点号键写进 `ThreadStartParams.config` 的 `mcp_servers.<name>.env`（codex 原生支持）。
- 回连坐标仍然只有 daemon 算一次（`buildCallbackEnv`），两个引擎共用，不各写一份。

可行性的关键是 codex 的 bwrap 把整个 `personal_root` 绑进沙箱，`state/ccmgr/<op>.sock` 在里面够得到。

本机 lab 实测（账号 marcus，走真实 composer 路径）：

```
PASS X1  codex 会话的工具面上出现桌面能力 MCP — 9/9: beatrice_ssh beatrice_issue
         beatrice_memory beatrice_browser beatrice_computer beatrice_host
         beatrice_scheduler beatrice_helper beatrice_docs
PASS X2  beatrice_memory 真能写进桌面的记忆库并读回来 — 记忆写入 + 检索命中
```

X2 是整条链的端到端证据：文件真的落到了桌面 userData 下的 `maker-memory/<scope>/project_e2e-cap-probe.md`，不是回声。Maker Memory 随之恢复，归一后的 flag 经 `prepareRemoteCodexSession` 决定注不注 `beatrice_memory` 的工具面 —— 与提示词侧注不注 rules + `MEMORY.md` 索引同源同值。

**D1 一度被判为缺陷，复验后不成立 —— 是测试脚手架走错了发送路径。**

第一轮测试用 `window.electronAPI.maker.send()` 发消息，改动集恒为空，日志只留一句 `turn change-set has no visible user anchor`。但 `maker:send` 是**直发通道**：`makerSendTransaction` 里 `onAccepted` 仅在带 `persistUserMessage` 时才装，直发不带，于是 `beforeDispatchUserTurn` → `beginTurnChangeSetAtDispatch` 整条钩子链都不挂。改动集的锚点按设计只在**可持久化的用户消息边界**上建立，直发没有这个边界，自然没有锚点。渲染层从不调 `maker.send`，composer 一律走 `maker:input:enqueue`。

改用真实 composer 路径（`input.enqueue`，与渲染层 `makerChatStore` 同一形状）复验，AWB codex 会话的改动集完全正常：

```json
{"provider":"codex","cwd":"awb://default","state":"complete","incompleteReasons":[],
 "anchorClientId":"cid-ug61i5rz","providerTurnId":"01a06fcc-...","isReversible":true,
 "files":[{"path":"changeset-probe.txt","status":"added","additions":1,"deletions":0}]}
```

`getTurnChangeSets` 能读出完整 unified diff（含本轮写入的标记行）。dispatch 判据日志也证实走对了分支：`agentKind=codex workDir=awb://default remoteHostId=awb awbBacked=true`。

**踩到的坑记在这里**：走 `input.enqueue` 时 `createOpts` 必须带 `providerId: 'awb-server'`。漏掉会让新会话按另一种凭证形态去要共享的 `remote:awb` host，触发 host 重启协调，被已挂载的会话挡住并报 `LAZY_CREATE_FAILED: Cannot switch Codex credential mode`。渲染层始终带这个字段，所以产品路径不会踩到。

### 7. 只能在本机验的部分

MCP 供给、`ssh_target_set` 绑定、扁平键被 codex daemon 吃下去这三条已由「实机验收」覆盖。仍未实机验的只剩两处：`send_gate` 拒发时 codex 客户端看到的错误形态（要把某个 operator 的额度打满才触发得到），以及桌面 Electron UI 上的完整八步走查（本轮走的是协议层直连，发的字节与桌面一致，但没点过界面）。
