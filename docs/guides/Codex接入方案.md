# Codex 引擎接入 AWB — 接入方案

> 调研基准 commit `fe7b73e0f`（服务端目录重排之后）。文中所有 file:line 以该 commit 为准。
> 目标形态：**平台共享一份 ChatGPT 订阅**，codex app-server 跑在 Beatrice Server 上，桌面只是 UI。
> 与现有 Claude 订阅模式同构。

---

## 阅读顺序

要动手，先读 **§2.5**——那是「Claude 为 AWB 做过什么，Codex 照着做一遍」的完整映射表，整份文档的骨架。§3/§4 是它按层展开的细节，§10 是验收。

**排期与执行顺序见 [`Codex接入顺序.md`](Codex接入顺序.md)**：这份讲做什么，那份讲按什么顺序做、每步做完怎么算过。

---

## 0. 一句话结论

上游 Cindy 已经有**整条远程 Codex 产品线**（daemon 托管、字节管道、MCP 下发、断链恢复），且 `codex-remote-transport.ts` 与上游 v0.1.66 **零差异**——这不是本仓自研的东西。接入 AWB 的实质是两件事：

1. 把「SSH exec 字节管道」换成「Server WebSocket 桥」——transport 本身只要 60–80 行。
2. 把「推 auth.json 到远端机器」换成「平台按引擎投递凭证」——网关模式抄 `gateway_proxy.py`，订阅模式抄 `finalize_child_env` 的注入时机，只是载体从环境变量换成一个 root 属主的文件。

**但 transport 通了不等于接入完成。** Claude 引擎为 AWB/SSH 做过一整套改造（鉴权短路、附件守卫、记忆判据、只读工具放行、预像捕获、38 处工作区判定…），Codex 要照着走一遍——那份清单在 §2.5，才是真正的工作量所在。

有一条是省的：Claude 当年必须自造一层 `RemoteQuery` 伪装成本地 SDK Query，因为 Claude Code 没有远端 daemon 协议；**Codex 自带 app-server 协议，这一层整个不用建**。

---

## 1. 目标形态

### 1.0 参照哪一套上游：语义看本地，管道看远程

CLAUDE.md 的硬约束：**AWB 会话对标上游的「本地会话」，不是「远程会话」**。codex 跑在 Server 上，工作区、`~/.codex`、文件读写全在 Server，那就是 AWB 会话的「本机」。`remoteHostId === 'awb'` 只是传输标识。

拆成两句可执行的：

- **管道用远程那套**：桌面与 codex 进程之间隔着 WebSocket，所以必须挂 `getRemoteCodexTransport` 这个钩子，`codex-remote-transport.ts` 是结构参照。这是传输层事实。
- **语义用本地那套**：能力边界、凭证、限制、错误处理、会话生命周期，一律先问「**上游本地会不会这样**」。上游为 SSH remote host 加的限制默认不适用——典型如 ErrorBanner 的「同步登录态」按钮、整份推送 auth.json、远端 `pkill`，那些都是「推我的号到我另一台机器」的产物，AWB 下一条都不成立。

**判错方向的代价是实打实的**：本方案早期版本拿上游 SSH 路径当凭证参照，据此写了「重写 auth.json 就能让活着的 daemon 换 token」，而正确参照（本地模式）里 codex app-server 是**全 app 共享的单例进程**，`-c` flag 与 env 在 spawn 那刻冻死，换凭证必须 dispose 重建，还要配一整套老会话续聊（见 §1.5）。

### 1.1 数据通路

```
桌面 CodexAgent
  → deps.getRemoteCodexTransport(hostId)          ← 已有钩子，契约不改
  → createAwbCodexTransport (新写, ~80 行)
  → WebSocket /codex-app-server                    ← 新增 Server 端点
  → CodexHost (新写, 对标 CcMgrHost)
  → codex app-server daemon 的 unix socket         ← 每 operator 一份
  → codex 进程 (以 operator uid 跑在 bwrap 沙箱内)
```

与 Claude 的 `/cc-mgr` 桥**同形**，但更简单：codex 的审批、工具调用、事件、MCP 全封装在 app-server 的 JSON-RPC 里，桥只搬字节，**不需要 cc-mgr 那套 canUseTool 反向 RPC 和 approval 路由**。

### 1.2 凭证通路（关键）

Codex 与 Claude 一样支持两种模式，**共用同一个全局开关** `engine_auth.mode`（平台设置，取值 `gateway` / `claude_subscription`）。不按引擎分开存，因此不涉及表结构迁移；语义是「平台处于哪种模式」，两个引擎各自按该模式取自己的凭证。

**网关模式**——与 Claude 现状同形，直接复用 `gateway_proxy.py`：

```
codex 进程
  env:  XDT_CODEX_API_KEY = awb-proxy-token   ← OPERATOR_DUMMY_TOKEN，纯哨兵
  config: model_providers.<id>.base_url = http://127.0.0.1:<port>
          model_providers.<id>.env_key  = "XDT_CODEX_API_KEY"
  ↓
Server 出口 proxy（supervisor 进程内，非 operator uid）→ 换真网关 key → 网关
```

**订阅模式——直连，中间不架代理**：

```
平台后台定时刷新 ChatGPT 主凭证（抄 _schedule_proactive_renewal）
  ↓ daemon spawn 前
root 写 $CODEX_HOME/auth.json
  { "tokens": { "access_token": <当下 access token>, "account_id": <平台账号 id> } }
  属主 root，mode 0400，operator 只读不可写；无 refresh_token
  ↓
codex 进程（operator uid，bwrap 内）
  config: requires_openai_auth=true → codex 自己读 auth.json
  ↓ 直连
https://chatgpt.com/backend-api/codex
```

### 1.3 为什么这个形状成立

**网关半边**不是新发明：`gateway_proxy.py` 已经是这个形状——子进程只看到 `ANTHROPIC_API_KEY=awb-proxy-token`，真 key 在 supervisor 侧注入，读 `/proc/<pid>/environ` 也导不出来。codex 侧对应的是上游现成的 `env-key` 模式（`codex-gateway-config.ts:80-81`）。

**订阅半边**是把 Claude 的做法换个载体。codex 不认任何「OAuth token 环境变量」——它只从 `$CODEX_HOME/auth.json` 读 `tokens.access_token` 作 Bearer、`account_id` 作 `chatgpt-account-id` 头（`auth-adapters.ts:235-266`）。所以：

| | Claude 现状 | Codex 对应物 |
|---|---|---|
| 载体 | `CLAUDE_CODE_OAUTH_TOKEN` 环境变量 | `$CODEX_HOME/auth.json` 文件 |
| 内容 | access token，注释写死 *access only, no refresh* | `access_token` + `account_id`，同样不含 refresh |
| 谁刷新 | 平台后台 `_schedule_proactive_renewal` 定时刷主凭证 | 同一套，换 OpenAI 的刷新端点 |
| 何时投递 | daemon spawn 时 `build_child_env` → `finalize_child_env` | daemon spawn 前 root 写文件 |
| 进程活着时换不换 | **不换**。daemon 长驻，token 就那一张，过期即 401，重启才换 | 同左 |

最后一行的代价比 Claude 那边大，因为进程形态不同——见 §1.5。

**codex 原生是自己刷新的**：它用 auth.json 里的 refresh_token 打 OpenAI 换新 token 并**写回同一个文件**（`anthropic-responses-bridge-host.ts:209`、`auth-adapters.ts:868`）。我们给的这份既没有 refresh_token、又是 0400 写不动，等于把这条原生路径掐死，过期只能由平台侧处理。**codex 撞上这个约束时的失败方式必须实测**（见 §6）。

**root 属主 + 0400 堵死 `codex login`**：operator 跑 `codex login` 想把自己的 ChatGPT 号写进这个文件会 EACCES 失败，绕不过平台计量。上游本地那份是 0600、属主等于跑 codex 的那个用户——单用户产品不需要防这个，我们需要。

### 1.5 凭证轮换：codex 是单例进程，Claude 不是

上游本地模式里最重要的一条结构差异（`maker-host/index.ts:2378` 的注释写死了这个对比）：

| | 上游本地 Claude | 上游本地 Codex |
|---|---|---|
| 进程形态 | per-session spawn | **全 app 共享的单例 app-server** |
| 凭证在哪冻结 | 每个 session spawn 时 | 单例进程 spawn 那一刻（`-c` flag + env） |
| 换凭证要做什么 | **只广播状态**，老会话不受影响 | dispose 整个进程，**所有存活会话一起失效** |

**AWB 下这条对两个引擎都成立**：cc-mgr 是 per-operator daemon，token 在 daemon env 里，该 operator 的所有会话共享。也就是说 AWB Claude 早就是「单例」形状了，只是今天没有凭证轮换路径，问题没暴露。codex 接进来会把它顶到台面上——access token 必然过期，这条路径必然会走到。

上游本地 codex 为此配了一整套善后，`prepareCodexForAuthModeChange` / `finalizeCodexAfterAuthModeChange` 两段式，**必须抄**：

1. `beginLocalHostCredentialChange` 拿 guard，防并发换凭证
2. 软重启存活会话——**抑制 onClose 副作用**地 closeSession（保住 worktree / 临时附件），从 activeSessions 摘除
3. **turn 进行中的会话 fail closed**，调用方据此不改持久化状态
4. dispose 单例进程。**dispose 幂等，且不动 auth.json**
5. 下次 send 走 lazy-create，用持久化的 `sdkSessionId`(=threadId) → `thread/resume` 从磁盘 rollout 恢复历史，在新进程上接着聊

第 2、5 步是「老会话可续聊」的全部内容。不抄这段，token 每次轮换就是该 operator 所有会话一起断线且历史丢失。

AWB 侧的对应动作：平台刷新主凭证 → root 重写 auth.json → 走上面这套 dispose 掉该 operator 的 codex daemon（`CodexHost` 的 `stop_daemon`）→ 下次 send 自动重起并读到新文件。**不能只重写文件**：codex 启动时把 auth.json 读进内存，不 hot-reload。

### 1.4 否决的方案

| 方案 | 否决理由 |
|---|---|
| 把平台 auth.json 整份写进每个 operator 的 CODEX_HOME（上游本地模式管 `userData/codex-home/` 的做法） | 官方格式带 refresh token，直接破隔离不变量 12。上游本地落 0600、属主等于跑 codex 的用户，因为那是**单用户**产品——文件里就是你自己的号。多租户下 operator 能读走 refresh token，也能覆盖它绕过计量 |
| 照搬上游 SSH 的「同步登录态」按钮 / 整份推送 / 远端 `pkill`（`maker-remote-ssh/src/bootstrap/installer.ts:543`） | 那整套是「把我的号推到我另一台机器」，AWB 不是这个场景（见 §1.0）。参照本地模式，不参照它 |
| 订阅模式也走出口 proxy 换 Authorization | 多一跳、多一个必须自证按人隔离的共享组件，且与 Claude 订阅路径不同构。直连没有这些成本 |
| auth.json 交给 operator 自己管（属主 operator） | `codex login` 立刻成为绕过平台计量的通道 |
| 复用桌面侧的 `codex-proxy-host.ts` | 那个 loopback proxy **必须与 codex 进程同机**。codex 搬到 Server，proxy 就得跟着搬 |

---

## 2. 隔离不变量对照

逐条对照 `docs/guides/隔离不变量.md`。只列有交互的条目。

| # | 条款 | 判断 |
|---|---|---|
| 2 | skill/command/plugin/settings/hooks/MCP 不落共享全局目录 | codex 的 `config.toml` 落 per-operator CODEX_HOME 可接受，**不得**落共享目录 |
| 5–7 | resume / 操作员绑定 / transcript 隔离 | codex 自己的 session rollout 落盘必须纳入 operator 树，否则绕开 session 元数据的 operator 绑定 |
| 8–10 | daemon per-operator、approval 不跨人、事件流不跨人 | 网关模式下出口 proxy 服务全体 operator，必须能区分是谁在连（对齐 cc-mgr「每 operator 独立 socket」），不能退化成匿名共享出口，否则无法按人计量、出事无法溯源。订阅模式直连，无此组件 |
| 11 | env allowlist，其他 operator 的 token 一律不得出现 | 网关模式的哨兵 key 正是为满足这条，**值必须是纯哨兵字符串**，不能复用任何内部凭证。订阅模式 env 里根本没有凭证 |
| 12 | 平台只维护一份 / 不复制认证目录到 operator HOME / 不进日志明文 / operator 不能读取导出刷新替换 | 见下方专项 |
| 13 | TMPDIR 落 operator 自己的树 | 需确认 codex 读 `TMPDIR` 还是硬编码 `/tmp` |
| 14 | 隔离/降权失败必须 fail-closed | proxy 拿不到 token / 额度耗尽 / 刷新失败时必须让 codex 请求明确失败，**不得静默退回不加头直连或共享兜底账号** |

### 第 12 条专项：四件必须做的事

1. **主凭证存放位置**：refresh token 只落 execution-node 进程自己的文件系统，不落 operator HOME、不落挂载的宿主 home。抄 `engine_auth.py` 的现成形状。投进 operator HOME 的 auth.json 是**派生的最小副本**——只有一张短命 access token 和账号 id，与「复制认证目录」不是一回事，但**必须在实现里显式保证只写这两个字段**，不能图省事把平台那份整个 dump 过去。
2. **proxy 日志脱敏**（仅网关模式）：出口 proxy 的访问日志一旦打印 header，真 key 就进日志。必须纳入 `secret_filter.py` 同款脱敏，或干脆不打印 header。
3. **codex 会不会自己往 CODEX_HOME 写敏感内容**：401 响应体、调试日志、session 记录——codex 是外部二进制，代码审查判断不了，**必须实机验证**。
4. **auth.json 必须 root 属主 0400**：这是堵 `codex login` 的唯一手段。codex CLI 原生带 ChatGPT OAuth 登录子命令，operator 跑一次就能把**他自己的**号写进去绕过平台计量。文件不可写则该路径直接 EACCES。**要验的是失败方式**：codex 遇到写不动的 auth.json 是干净报错，还是崩掉/静默降级——这条进 P1 spike。

---

## 2.5 骨架：Claude 为 AWB 做过的改造 → Codex 对应物

**这一节是整份文档的骨架。** Claude 引擎为适配 AWB/SSH 做过的改造就是 Codex 要走一遍的清单——逐条对照，才谈得上"没有遗留"。

盘点方法：四路按主题精读 + 一路机械 diff 兜底。机械 diff 用三方比对（`client ≠ base` 且 `base == latest` → 纯我方改造，排除上游演进噪声），得到 **544 个纯 AWB 改造文件**，其中 136 个内容里真的出现 `awb`（其余为品牌替换）。

状态列含义：**照抄**=机制通用，改参数即可 / **新写**=Claude 专属，Codex 要自己一份 / **天然具备**=Codex 已有更好的机制 / **不适用**。

### 2.5.1 maker-core 层

| # | Claude 的改造 | file:line | 动机 | Codex 对应物 | 状态 |
|---|---|---|---|---|---|
| 1 | 加 `awbRemote` / `awbBacked` 判定 | `agents/claude-code/index.ts:1033,1041` | AWB 会话语义上是「上游的本地会话」，必须与真 SSH 远端区分，否则被上游的远端限制误伤 | Codex 只有 `remoteHostId` 真假二分，**没有这层区分** | **新写** |
| 2 | Review 门禁对 AWB 开洞 | `index.ts:1035,1039` | 上游"远端不支持 Review"是针对真 SSH 的 | `agents/codex/index.ts:2814` 远程直接 throw | 新写 |
| 3 | 桌面鉴权门禁对 AWB 短路 | `index.ts:1094-1101` | **桌面根本不持有凭证**，不能因为桌面没登录就拒绝起会话 | Codex 若有等价的"必须持本地 provider key"检查，同样要短路 | **新写（关键）** |
| 4 | Maker Memory 覆盖判据抽成 `resolveClaudeMemoryOverride` | `flag-settings.ts`，调用点 `index.ts:2133` | 四条规则：review→false；Maker Memory 开且 awbBacked→false；真 SSH→undefined（不碰对方机器配置）；其余→agent override | Codex 若有原生记忆开关，照抄同一份判据 | 照抄 |
| 5 | `beatrice_memory` MCP 远端跳过、改走 host bridge | `index.ts:1445` | 进程内 MCP provider 不可序列化，传不到远端 | 同样处理 | 照抄 |
| 6 | AWB 远端只读工具自动放行 | `index.ts:1549-1557` | 只读操作不必每次付 120s 审批回连 | 优先复用已跨两引擎共用的 `getMcpToolApprovalPolicy` | 天然具备 |
| 7 | 侧边对话分叉原子性 | 新文件 `side-chat-fork.ts`，调用点 `index.ts:1262,2773` | 修一次真实事故（2026-08-31）：resume 了宿主转录却没 fork，侧边消息写进主任务转录，**不可逆** | Codex 有 `registerCodexChildThreadForParent`，需确认是否已有同等原子性保证 | 待确认 |
| 8 | 远端 rewind/fork 解除 MVP 限制 | `index.ts:2812-2820` | 补齐远端能力 | Codex 远端 rewind 支持情况未知 | 待确认 |
| 9 | 远端 query 启动参数补齐 5 个字段 | `index.ts:2934,2939,2942,2949,2990` | 逐个补漏透传。**漏 `allowDangerouslySkipPermissions` 导致远端"完全访问"切不过去，是真实事故** | 建一份「本地有、远端也必须有」的字段清单并加测试 | **新写** |
| 10 | 远端 turn-change 预像捕获 | `index.ts:185-186,4403-4433,4467` | 远端没有 PreToolUse 回调；桌面隔网追读远端文件会输给节点上的实际写盘，改动卡片整张丢失 | Codex 若要支持改动卡片/撤销，需等价通道 | 新写 |
| 11 | 只读 Bash 白名单 | 新文件 `turn-change-bash.ts` | 减少改动集降级误报 | 可直接复用同一份白名单 | 照抄 |
| 12 | **附件守卫重写** | `index.ts:5295` | 上游逻辑会把 AWB 的附件上传功能**整个拦掉**（AWB 根本没有"远端读不到本机文件"这回事）。改成 awbBacked 豁免 + 真 SSH 走路径启发式 | **必须同时覆盖 `awb://` 与 `ssh://`**——CLAUDE.md 红线场景的具体案例 | **新写（最易漏）** |
| 13 | 附件内联策略随 AWB 强制开启 | `index.ts` 两处 `toClaudeSdkContent(..., !remoteHostId \|\| awbRemote)` | AWB 附件在桌面上，必须内联否则模型看不到图 | 与 12 一起处理 | 新写 |
| 14 | `remoteCcQueryFactory` 钩子 | `base-agent.ts:845-881` | Claude Code **没有官方远端 daemon 协议**，只能自造 `maker-cc-manager` + NDJSON RPC 包一层伪装成本地 `Query` | **Codex 有官方 app-server 协议**，走字节 transport 即可 | **天然具备（比 Claude 简单）** |
| 15 | `resolveRemoteClaudeRoute` 钩子 + 加 `remoteHostId` 入参 | `base-agent.ts:922-933` | 区分 AWB / SSH / XD 网关三种路由 | Codex 凭证在 transport 内处理，无独立路由层 | 待确认是否需要分层 |
| 16 | `claudeMcpSkipApprovalTools` / `AskModeTools` | `base-agent.ts:780-791` | 第一方 MCP 不必每次付审批往返。**明确禁止把 SSH `call_tool` 放进 skip 名单** | 同 6，用通用钩子 | 天然具备 |
| 17 | `claudeAllowedTools` 远端必须同源透传 | `base-agent.ts:770-778` | 本地/远端权限语义分叉是历史事故来源 | 同样检查两分支同源 | 照抄 |
| 18 | translator 对 AWB 网关 usage 容错 | `translator.ts` `replaceLastApi` 附近 | 第三方网关上报的可能是"本轮"而非"累计"，窗口占比会跳变 | 待确认 Codex 侧有无同类容错 | 待确认 |
| 19 | `remoteHostId` 概念本身 | `maker.ts` / `session.ts` 多处 | **上游原生机制**，AWB 只是把自己塞进 `remoteHostId='awb'` 这个值位，未改动 | Codex 同样天然支持 | 天然具备 |

> **最重要的一条是 #14。** Claude 当年要自造一整层 `RemoteQuery` 伪装成本地 SDK Query，是因为 Claude Code 没有远端 daemon 协议。Codex 自带 app-server 协议，走字节 transport 就行——**这一层 Codex 比 Claude 省一大截**。

### 2.5.2 桌面主进程层

**`main/awb/` 是 24 个全新文件**（上游无此目录）。按引擎相关性分：

| 引擎无关，Codex 直接复用 | 引擎相关，Codex 需要自己一份 |
|---|---|
| `controlPlane.ts` `controlPlaneUrl.ts` `httpClient.ts` `store.ts`（登录态、token 刷新、HTTP 客户端） | `ccBridge.ts`（cc-mgr 协议专属传输层） |
| `fsBridge.ts`(1555 行) `sshFsBridge.ts` `gitExec.ts` `gitStatus.ts` `termBridge.ts` `worktree.ts` `workspaceSnapshot.ts` | `chatTransport.ts` 里的 resume 语义（`resume_id` 目前是 Claude `--resume` uuid 口径） |
| `folderZip.ts` `importLocalFolder.ts` `stageAttachments.ts` `modelCatalogSnapshot.ts` `reconcileSessionModel.ts` `productBootstrap.ts` `ipc.ts` `sessionBridge.ts` | `remoteTurnChangeCapture.ts:357` `provider:'claude-code'` 硬编码 |
| `usageReport.ts`（每轮 turn 后上报用量） | `modelOneShot.ts`（走 Server 侧，但模型口径需对齐） |

**`awb-cc.ts` 逐段**（新写文件，Codex 要一份 `codex-cc.ts` 对标）：

| 段 | file:line | 引擎相关性 |
|---|---|---|
| cwd 映射 `resolveAwbWorkspacePath` | `:178-208` | 无关，抽出共用 |
| ssh 项目 cwd 归一 | `:296` | 无关 |
| 二进制解析 `resolveAwbClaudeBin` | `:210-226` | **相关**：`agent:'claude-code'` 写死，Codex 传 `codex` |
| env 剥离 `SENSITIVE_ENV_KEYS` | `:318-341` | **相关**：键名是 Anthropic 专属，Codex 要自己的黑名单 |
| 模型窗口（`[1m]` 后缀 / `CLAUDE_CODE_MAX_CONTEXT_TOKENS`） | `:235-260,358-372` | **相关**：是 Claude CLI 专属机制 |
| MCP 注入（`beatrice_ssh` / `issue` / 7 个桌面能力代理） | `:374-437` | **无关**：MCP 是通用协议，可整段复用 |
| 审批回调 `onApprovalRequest` | `:291,475` | **相关**：`canUseTool` 是 Claude SDK 特有；Codex 封装在 app-server 协议里 |
| OAuth refresh 回调 | `:292,477` | **相关**：两种模式的凭证都由 Server 侧维护，桌面不持票，Codex 不需要 |
| 插件 `resolveAwbSdkPlugins` | `:262-279` | **相关**：`--plugin-dir` 是 Claude CLI 参数 |
| SSH 项目系统提示词 | `:139-170,439,464-469` | 文案无关，**拼接机制相关**（Claude systemPrompt 形状） |
| `ssh_target` 绑定 | `:111-136,440` | 无关 |

其余两个 AWB 专属文件：`remote-claude-route.ts:53-84`（AWB 返回占位路由 `http://awb-server.invalid`，绕开 maker-core 里"非空路由=XD 网关"的两个断言）、`awb-model-window.ts`（把窗口口径翻译成官方 CLI 认识的两种表达，独立成模块是为了避开 electron 依赖好单测）。

**`awbProfile.ts` 的 38 处调用点 = 引擎相关决策点的完整地图。** 判定函数本身引擎无关（只判"工作区是否在 Server 上"），Codex 不用重写，但要逐个确认语义：

| 调用点 | 数量 | 语义 | Codex |
|---|---|---|---|
| `file-browser/index.ts` | ~18 处 | 每个 fs 操作按 host 三路分发（本机 / AWB / SSH） | 引擎无关，自动生效 |
| `git-review/` `git-context/` `terminal/ptyManager` `file-browser/search` | ~7 处 | 后端选路由 | 引擎无关，自动生效 |
| `maker-ipc/register.ts` | ~14 处 | **混合语义**：有的判"要不要走本机 FS"（无关），有的判"要不要走 Claude 特有的 usage / wf 文件读取"（**相关**） | **要逐个按 agentKind 再细分** |
| `turn-change-set/` `awb/remoteTurnChangeCapture` | 6 处 | workdir 归一、key 大小写敏感性 | 引擎无关 |
| `goal-host/sessionRestore` `maker-ipc/title` `localDb/ipc/sessions` | 4 处 | resume 路径、标题生成、会话列表标记 | 部分相关 |

### 2.5.3 渲染层

多数是纯过滤开关，放开即可。**真正硬编码 Claude、需要重新设计的只有 5 处**：

| # | 位置 | 问题 | Codex 要做什么 |
|---|---|---|---|
| 1 | `hooks/useAwbRemoteCatalog.ts:52-58` | `agent:'claude-code'` 写死，**且是模块级全局单例缓存，不按 agent 分 key** | 加 agent 维度的缓存 key。**直接改这行会把 cc 的缓存污染成 codex 的** |
| 2 | `hooks/useAwbClaudeSubscriptionUsage.ts` | RPC 名、函数名、类型全 Claude 专属 | 平行写一份，或泛化加 `agent` 参数 |
| 3 | `components/chat/UserMessage.tsx:983-989` | **双重错位**。rewind 门禁要求 `makerKind === 'claude-code'`；而 codex 另有一条 `codexRewindEntryAllowed = agentKind !== 'codex' \|\| gitSafetyAutoSnapshotEnabled`，读的是**桌面本机**的 git 自动快照开关（`useGitSafetyAutoSnapshotEnabledForDevice`，AWB 下 `remoteDeviceId` 为空 → 落回本机设置），而 `GitSafetySection.tsx` 在产品模式已藏、用户根本开不了 | 上游本地 codex 是 `rewind: { supported: true }` 且有 `commitRewindFiles` 实现，能力本来就有。判据要换成「**Server 工作区**有没有开自动快照」，不是桌面的；开关既然藏了，就得在 Server 侧给默认值或另给入口 |
| 4 | `components/status/TodaySpendChip.tsx:1074-1078` | 显式判 `vendorKey === 'cc'` 才走 AWB 订阅代查 | 确认 Codex 计费口径走哪条 |
| 5 | `components/chat/ErrorBanner.tsx` | Codex 的认证/网络恢复分支**只覆盖本机 / SSH / device-link 三种形态，完全没有 AWB 分支** | 与 Server 侧认证方案一起定 |

另外两处：`router.tsx:157` 的 `AwbClaudePluginPage`（组件名即 Claude 专属实现）、`NewMakerDraftRoute.tsx:3062-3070` 的会话 warmup 显式 `capabilityAgentKind !== 'claude-code'` 直接 return。

关于页版本号（`AboutSection.tsx:74-90`）同样 `agent:'claude-code'` 硬编码，与 §10.0 呼应。

### 2.5.4 服务端

| # | 功能域 | Claude 侧实现 | Codex |
|---|---|---|---|
| 1 | 进程托管 | `awb_node/session/ccmgr.py:217-825` | **新写**（绑 cc-mgr 协议 / socket 路径 / PROTOCOL_VERSION，非通用抽象） |
| 2 | 传输桥 | `awb_node/app.py:453-495` + `ccmgr.py:644-826` | WS 骨架 + 脱敏**共用**；额度闸、拒答判定**新写**（NDJSON 结构判定是 Claude SDK 专属） |
| 3 | 引擎认证 | `awb_common/engine/engine_auth.py`（1892 行） | **新写**；设计模式（跨进程锁 / CLI 兜底续期 / mode 切换）照抄 |
| 4 | 出口代理 | `awb_common/engine/gateway_proxy.py` | **新写一个实例**（硬编码了 `/v1/messages`、`anthropic-version` 等） |
| 5 | 隔离 | `isolation.py:600-646,916-920,1197-1230` | ro-bind 骨架 / libexec overlay / `wrap_undumpable` **共用**；`ANTHROPIC_*` 前缀分支与 claude-home 软链**平行一份** |
| 6 | 模型目录 | `engine/models.py`；`awb_cp/model_catalog.py` | 快照 / TTL / 分桶框架**共用**；官方目录解析器**新写** |
| 7 | 用量配额 | `quota/token.py`；`turns` 表 | 表结构与核心逻辑**共用**（列名不带 claude 前缀）；5 小时账单窗口对齐**新写或退化成滚动窗口**（兜底路径已存在） |
| 8 | 会话 resume | `resume_id.py`；`sessions.engine` 列 | 列**已就绪不用改表**；`is_real_claude_resume_id` 判定**平行一份** |
| 9 | 运维 | `node_ops.py:283-347` | `codex_status` **新写**；`session_stop` 要按 engine 分流通知；`resources.py` **共用** |
| 10 | 部署 | `Dockerfile:61-97` | 二进制安装段**新写**；Node runtime 阶段**共用** |
| 11 | MCP 供给 | `Dockerfile:87-90` + `isolation.py:916-920` | 投递机制（COPY + ro-bind）**完全共用**，路径统一在 `/opt/awb/cc-mgr/` 即可 |
| 12 | 合规审计 | `secret_filter.py`；`compliance_hits` 表；`review_evidence` | 脱敏工具 / 表结构 / git 证据**共用**；拒答帧探测**新写** |

### 2.5.5 机械 diff 捞出的边角（按主题调研会漏的）

| 位置 | 为什么会漏 |
|---|---|
| `packages/maker-cc-manager/src/remote-claude-env.ts` | 有 `AWB_INHERITED_OAUTH_KEYS`，**已实测确认是纯 AWB 改造**。既不在 maker-core 也不在 desktop/main，查"凭证边界"的人翻不到 |
| `apps/desktop/src/main/maker-ipc/awbHandoffWorkingDir.ts` | 正是「`awb://` 与 `ssh://` 必须同时判」这条红线的落点文件。**接入时要确认它的测试两种前缀都覆盖** |
| `apps/desktop/src/shared/awbRemoteCatalog.ts`、`awbWorkspaceTarget.ts` | 夹在 `shared/` 里，main 和 renderer 两路都会以为是对方的范围 |
| `packages/maker-beatrice-{ssh,mcp-proxy,helper}` | 三个整包新建，只搜 `apps/desktop` 完全看不到 |
| i18n `locales/*/common.json` 里的 `awb` 键 | 宿主文件在 fork 点就存在，不进"新增文件"清单，只能按内容 grep |
| `drizzle/0090_add_schedule_remote_host_id.sql` | 调度支持 remote host 的 schema 变更，迁移文件通常不在功能代码调研范围 |
| `preload/preload.ts` | 改了意味着新增 IPC 白名单，五路里只有机械 diff 命中 |
| `forge.config.ts` | 品牌 / Info.plist / 深链 scheme / TCC 文案，不属于任何主题 |

---

## 3. 服务端改动

路径均为重排后的新树。

### 3.1 进程托管（新写）

新增 `server/execution-node/awb_node/session/codex_host.py`，对标 `session/ccmgr.py` 的 `CcMgrHost`：

- `socket_path()` → `<personal_root>/state/codex/<operator_id>.sock`，**不得落共享 supervisor 目录**
- `ensure_daemon()` 用 `_spawn_lock` 串行化「查活 + 起」
- **判活探 socket 能不能 connect，不是查进程表**——Server 重启后进程表是空的，用进程表判活会误杀活着的 daemon（`ccmgr.py:276-298` 有这个教训）
- `_kill_stale_daemons()` 清理重启前遗留、绑同一 socket 的旧进程
- `bridge_websocket()` 用 `asyncio.open_unix_connection` + 双向 `gather`

**不要往 `CcMgrHost` 里塞 if-engine 分支**——`_TOKEN_GATED_METHODS`、`_PROTOCOL_VERSION`、NDJSON 脱敏全是 Claude 协议特定的字符串常量，硬凑复用两头不讨好。

### 3.2 WS 端点（新写）

`awb_node/app.py` 新增 `@app.websocket("/codex-app-server")`：

- `_ws_auth()` 完全复用，不用改
- `create_execution_node_app()` 里加 `CodexHost` 初始化
- `send_gate` / `on_refusal` 按需接（token 额度闸是否对 codex 生效取决于计费口径，见 3.5）

### 3.3 隔离（改）

`server/shared/awb_common/isolation.py`：

- `ensure_os_tree` 的 `managed_dirs` 加 codex 家目录，chown + 0700
- `build_bwrap_command` 加 `_ro_bind_if_exists(args, "/opt/awb/codex")`——**不加就在沙箱里 exec 不到二进制**
- **必须走 `_declare_bind_parent_dirs`**。bwrap 自动创建的 bind 父目录是 `0700 root`，降权后的 operator 进程写不进去。历史上漏建 `/opt/awb/real` 触发过「所有命令 Permission denied」的全员回归，`isolation.py:570-585` 有长注释专门记这件事
- `config.py` 的 `isolation_env_allowlist` 加 codex 变量。**不要塞进现有 `ANTHROPIC_*` 分支**——那条分支带 Claude 网关改写逻辑，语义耦合

沙箱白名单是**加法式**（deny by absence），漏加只会导致进程起不来，不会引入越权。真正的坑只有父目录声明那条。

### 3.4 出口 proxy（改，仅网关模式）

`server/shared/awb_common/engine/gateway_proxy.py`。**订阅模式直连，不经这里**，所以这一节只服务网关模式：

- 新增 codex 用途的实例，upstream 指向网关的 OpenAI 兼容入口
- `_upstream_request_body()` 的 `[1m]` 后缀剥离绑死在 `_ANTHROPIC_MESSAGES_PATHS`，codex 走 Responses API，这段要绕开
- SSE 转发必须保持 `read1(65536)` 逐块吐的写法——历史上用 `read(n)` 会攒够 64KiB 才吐，token delta 被卡住
- proxy 必须**按 operator 区分转发通道**（见不变量 8–10）

`_apply_auth()` 现有的 `api_key` / `bearer` 两种头组合够用，`key_provider` 返回单字符串的签名也不用动——那些改动是给已否决的「订阅走 proxy」方案准备的。

`start_subscription_proxy`（`gateway_proxy.py:428-468`）是零调用的死代码，文件头注释自述 "unused lab leftover"。接入时顺手删掉，别当参照。

### 3.4b 订阅凭证投递（新写）

派生 auth.json 的写入，是订阅模式唯一的新组件：

- 平台侧 ChatGPT 主凭证的存放与刷新，抄 `engine_auth.py` 的形状（`load_oauth` / `_schedule_proactive_renewal` / `_authority_path`），换 OpenAI 的刷新端点
- daemon spawn 前，以 root 身份往 operator 的 `$CODEX_HOME/auth.json` 写 `tokens.access_token` + `tokens.account_id` 两个字段，**属主 root、mode 0400**
- 与 `finalize_child_env` 同一时机：`isolation.py:473` 那个位置是 Claude 的注入点，codex 的文件写入挂在等价位置
- 写法抄上游的原子写（tmp + `rename`），不要就地覆盖——半截 auth.json 会让 daemon 起不来
- **反向要做干净**：模式切回网关时必须删掉这个文件，对齐 `finalize_child_env` 里「非订阅模式就 pop 掉所有 `CLAUDE_CODE_OAUTH_*`」那段。残留一份过期 auth.json 会让 codex 在网关模式下双重鉴权
- **改了文件就必须重建 daemon，且要走软重启流程**：codex 启动时缓存 auth.json，不 hot-reload。任何重写路径（轮换、模式切换）都要跟 §1.5 那五步，不是裸 `stop_daemon`——直接杀会让该 operator 所有会话断线丢历史

按 CLAUDE.md 的 Linux 权限条款，这里必须补一条 root 写入后**从 operator 身份实际读取**的测试，并在容器里 `stat` 验属主与 mode——不能只验 root 能读。

### 3.5 认证与目录（改）

`server/shared/awb_common/engine/`：

- **`MODE_*` 保持二元**（已拍板：全局一个开关，两个引擎共用）。大量分支写成「非 subscription 即 gateway」（`finalize_child_env`、`isolation.py` 的 proxy 判断、`ModelCatalogSnapshotManager` 的 `by_mode` 分桶），不加第三个值就都不用动。存的值仍是 `claude_subscription`，语义读作「平台处于订阅模式」——**不要为了好看去改这个字符串**，它是已落库的平台设置
- `models.py` 的 `list_models()` / `agent_capabilities()` 要长出 engine 维度。现在是隐含 Claude 的扁平结构，Claude 专属字段：`engine: "claude"` 硬编码、`CLAUDE_PERMISSION_MODES`、`CLAUDE_EFFORTS`、`claude_bin`、`claude_version`、`_normalize_claude_id()`（剥 Anthropic 日期后缀）、`KNOWN_CONTEXT_WINDOWS`
- codex 的权限模型是 approval policy + sandbox mode，effort 档位也不同（minimal/low/medium/high），不是 Claude 那套
- `quota/token.py` 的窗口对齐读的是 Claude 订阅的 `fiveHour.resetsAt`，用量字段是 Claude API 的 usage 形状。codex 的用量口径能不能对上**未确认**
- `agent_capabilities` 要能吃 `agent:'codex'` 并返回 `codex_bin` / `codex_version`（桌面的关于页与二进制解析都读它，对齐现有 `claude_bin` / `claude_version`）
- 新增节点 RPC `codex_subscription_usage`，对齐 `claude_subscription_usage`（`awb_node/rpc.py:119,209`）——桌面不持票，由节点代查

### 3.6 会话落库（好消息：不用改表）

`sessions.engine` 列**已经存在**，`VARCHAR(64) NOT NULL DEFAULT 'claude'`，`store.py` 和 `deploy/production/sql/init-schema-node.sql` 两边都有。当年就留了多引擎挂载点，生产固定传 `"claude"`。

codex 会话直接写 `engine='codex'` 即可，**不触发 CLAUDE.md 的「SQL 与 Python 建表必须同步改」条款**。只有确实需要新字段时才触发，那时必须同步补 `alter-node-X-to-Y.sql`。

### 3.7 运维与自检（改）

- `_execution_node_readiness()` 加 `codex_binary` 探针。**但不要塞进 `required` 元组**——目前是 `database, token_verifier, node_identity, cc_mgr_bundle, claude_binary`，把 codex 加进去，所有没配 codex 的现有节点会立刻变 not-ready
- `node_ops.py` 加 codex 版 `*_status`；`session_stop()` 目前只遍历 ccmgr 的 daemon，要同时通知两类
- `resources.py` 的 `_operator_snapshot()` 里 `"claude": {...}` 是专属键名，要加平行的 `"codex"`；`ResourceSnapshotService(store, settings, ccmgr)` 构造签名只接一个 host，要扩

### 3.8 部署（改）

`deploy/docker/Dockerfile` execution-node target：

- 装 codex standalone 到 `/opt/awb/codex/packages/standalone/current/codex`（与 `/opt/awb/cc-mgr` 平级）
- **布局是硬约束**：codex daemon 模式要求 managed standalone install 布局，npm 的 `@openai/codex` 包**不满足**，必须用官方 installer。这是 codex-rs `managed_install.rs` 检查的确切路径
- 加构建期 `--version` 自检（对齐现有 `claude --version` 的做法，构建期就 fail 而不是运行期才发现）
- 收尾 `chown -R awb:awb /opt/awb`
- control-plane target 必须 `rm -rf` 掉 codex（现有代码已经对 cc-mgr/claude 这么做，CP 镜像里不该有任何引擎二进制）

`Dockerfile.offline` 是否要改，取决于 codex 是否需要独立于 cc-mgr 的升级节奏——**待拍板**。

---

## 4. 客户端改动

### 4.1 Transport（新写，约 80 行）

CodexAgent 的契约**不需要改**。`deps.getRemoteCodexTransport(remoteHostId)` 已经是纯 host 注入的依赖（`base-agent.ts:595`，调用点 `agents/codex/index.ts:2582-2614`），返回一个满足 `Transport` 接口的对象，同步返回、内部异步 bootstrap。

新写 `createAwbCodexTransport`，对标 `createSshDaemonTransport`。**只需要复刻通用部分**：

| 保留 | 丢弃（SSH 特有） |
|---|---|
| `state` 三态机（connecting/open/closed） | `codexCmd` bash wrapper 脚本 |
| `pendingWrites` 队列（connecting 时排队，open 后 drain） | `installRoot` / `$HOME/.xdt-server/v1` |
| `fireClose`/`fireLine`/`fireStderr` fan-out | `discoverSocketPath`（远程 `daemon version` 解 JSON） |
| `Transport` 接口 5 个方法的胶水 | `startDaemon`（远程 bootstrap） |
| 幂等 close 语义 | `execStream` / `ExecStreamHandle` |
| | `shellQuote` |
| | **手搓 ws Receiver/Sender + HTTP Upgrade 报文** |

最后一条是最大的省。那 120 行黑魔法（绕 `ws` 包 exports 限制、cork/uncork no-op stub、手拼 Upgrade 报文、`Sec-WebSocket-Accept` 校验）存在的唯一原因是 **SSH exec 给的是裸字节流，没有现成 WS client 可用**。AWB 走标准 WebSocket，直接用 `ws` 库的 `WebSocket` 客户端类。

> `codex-remote-transport.ts` 与上游 v0.1.66 `diff` 零差异。整套远程 codex 是纯上游功能。

### 4.2 分流判定（改，最容易漏的一处）

`getRemoteCodexTransport` 目前直接 `getRemoteSshPool().get(remoteHostId)`（`maker-host/index.ts:1552`），完全没有 AWB 特判。

**必须用 `isAwbBackedSession` / `reconstructSshProjectWorkingDir`，不能写 `remoteHostId === 'awb'`。**

原因：`ssh://host/dir` 项目的 `remoteHostId` 字面值是**那个 SSH host id**，不是 `'awb'`——只是 `startParams.cwd` 是 `ssh://` 形态。Claude 侧在 `index.ts:1028` 已经做了 `isAwbRemoteHostId(remoteHostId) || sshCwd` 的双条件分流，codex 侧照抄这个判据。

按字面判会把 SSH 项目整类漏掉。**当前行为是 fail-loud**（SSH pool 里查不到 `'awb'`，抛 `remote SSH host "awb" not found in pool`），比 CLAUDE.md 担心的「静默在桌面磁盘建假目录」好排查，但一样不可用。

### 4.3 AWB 接线层（新写 + 复用）

新写 `openAwbCodexSession`（对标 `awb-cc.ts` 的 `openAwbCcQueryFactory`）。可直接复用的：

- **cwd 映射** `resolveAwbWorkspacePath`（`awb-cc.ts:56-208`）：`ssh://` → scratch workspace，`awb://` → `workspace_get` 拿真实路径。引擎无关，抽出来共用
- **`main/awb/` 里超过一半是纯 Server-RPC 层，引擎无关，原样可用**：`store` / `controlPlane` / `httpClient` / `fsBridge` / `gitExec` / `gitStatus` / `termBridge` / `folderZip` / `importLocalFolder` / `workspaceSnapshot` / `stageAttachments` / `modelCatalogSnapshot` / `reconcileSessionModel`

要另找落点的：

| 项 | 现状 | codex 落点 |
|---|---|---|
| claude 二进制解析 | `agent_capabilities({agent:'claude-code'}).claude_bin` | 需要 Server 支持 `agent:'codex'` |
| env 策略 | 剥 `ANTHROPIC_*`/`CLAUDE_CODE_*` 敏感 key | 需要 `OPENAI_*`/`CODEX_*` 对应白名单 |
| 模型窗口 | 落成 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` env | codex 走 config 字段而非 env |
| 审批回调 | `ApprovalRequestParams/Result` 反向 RPC | **codex 不需要**——审批封装在 app-server 协议里 |
| OAuth refresh 回调 | `onOAuthRefresh` | **不需要**——凭证由 Server 侧维护，桌面不持票 |
| SDK plugins | `plugin_list` → `--plugin-dir` | codex 无直接对应物 |
| MCP 注入 | `beatrice_*` 一堆 stdio server | 见 §4.6 |

两处 provider 硬编码要参数化：`awb-cc.ts:486`（issue 提交的 `agentKind: 'claude-code'`）、`main/awb/remoteTurnChangeCapture.ts:357`（`provider: 'claude-code'`）。

### 4.4 codex 引擎自带的 `remoteHostId` 分流点，逐条重判

`agents/codex/index.ts` 里每个 `!opts.remoteHostId` 分支的隐含假设都是「远程 = 另一台 SSH 机器，本机设施一概没有」。AWB 下这个假设**基本不成立**：设施都在，只是在 Server 上（§1.0）。

**失败方式统一是静默降级**——不报错，功能悄悄少一块。所以这张表要逐条判完，不能抽查。

| 位置 | 现状 | AWB 判定 |
|---|---|---|
| `:2145` `spawnMode = remoteHostId ? undefined : credentialMode` | 远程不传凭证模式 | **要改**。AWB 有网关/订阅两种模式，必须传 |
| `:2169` `if (!remoteHostId) await waitForHostCredentialModeSwitch` | 远程不等模式切换 | **要改**。AWB 有凭证轮换（§1.5），不等会撞进重建中的 daemon |
| `:2459` 网关 key 校验 + 升格 oauth-bearer 超集进程 | 仅本地 | **要改**，但校验对象换成 Server 凭证态，不是桌面 auth |
| `:2535` `codexProxyActive = … && !remoteHostId` | 远程恒 false | **要改**，见 §4.5。这条影响最大 |
| `:3658` host dynamic tools | 仅本地注册 | 看 AWB 下 provider 有没有对象，多半短路 |
| `:9708` `getOutboundPathFact` 诊断 | 远程禁用 | proxy 搬到 Server 后诊断也要跟着搬。best-effort，低优先级 |
| `:2634` `usesLocalAuth = !remoteHostId` → `auth.invalidate` | 远程不作废桌面凭证 | **保持**。AWB 凭证在 Server，确实不该动桌面的 |
| `:3984` `sessionReviewPlatform` | 远程固定 `'linux'` | **白捡**，AWB Server 就是 Linux |
| `:2814` Cindy Review | 远程直接 throw | 待产品定（待拍板 #6） |
| `:4804/4816` contacts / ghost roster | 远程不下发 | Server 侧有无等价能力，逐个判 |
| `:4059` memory override 推送 | 仅本地 | 对齐 AWB 记忆链路 |
| `:2850` `memoryScopeKey` | 纳入 remoteHostId | 确认 AWB workingDir 是否同款处理 |

判对的只有两条（`:2634` 凭证归属、`:3984` 平台），**其余全是「远程 = 没有本机设施」的错误外推**。

`closeSessionHandle`（`:9844-9884`）没有任何 remoteHostId 分支，close 语义 transport-agnostic，不用动。

### 4.5 loopback proxy 必须跟到 Server

上游本地 codex 的出口 provider **永远**指向 loopback proxy，不分订阅还是 API 模式（`codex-gateway-config.ts:66` 明文「proxy 路线下**始终**调用」）。proxy 承载三件事：

1. **`recoveryRules`** —— `encrypted_content`、image-generation-id、xai model input 三条 strip + 透明重试。撞上这些上游错误时没有 proxy 就是**硬失败**
2. **instructions 注入 / 按 model 分流改写请求体**
3. 出站路径诊断（`getOutboundPathFact`）

而 `index.ts:2535` 写死 `codexProxyActive = cfg.codexProxyActive === true && !remoteHostId`——**只要是远程就整个关掉**。按 §1.0 的判据，AWB 该走本地语义，proxy 要有，只是必须与 codex 进程同机 = 起在 Server 上，per operator 一份。

**与 §1.2「订阅直连」不矛盾。** 上游自己的注释把这条路称为「等价 codex 原生订阅直连, 只多一跳 loopback」：proxy 透传 codex 自己带的 OAuth token 和 `chatgpt-account-id`，**不换 key、不做鉴权**。「直连」说的是凭证自持、不经网关换钥匙，不是零跳。网关模式下才由 proxy 换真 key。

一并注意 `supports_websockets`：订阅直连 provider 开 WS 后 proxy 看不到请求体，recoveryRules 会失效，上游为此设计了「app-server 报错 → 逐出预热 WS → 下次 upgrade 返 426 → 降回 HTTP 由 recoveryRules 接管」的回退链（`codex-gateway-config.ts:119-127`）。Server 侧的 proxy 必须支持 upgrade 转发，否则 codex 的 WS 会打在一个不认 upgrade 的 loopback 上。

### 4.6 MCP 桥接要重新设计

SSH 版是「改远端 `config.toml` 受管段 + `ssh -R` 把远端 loopback 端口映射回本机 bridge」。AWB 下 codex 与 MCP server **同在 Server 网络域**，不需要隧道这一层。

值得沿用的设计模式（`remote-ssh/codex-remote-mcp.ts`）：

- TOML 受管段 `# >>> managed >>> ... <<<` 逐行 merge，内容一致则跳过写文件/重启
- 指纹漂移检测（token + 代际 + server 列表）比对持久化的 `appliedFingerprint`
- token 经 stdin env 块注入，**不进 argv**（防 `ps` 可见）、不落文件
- **live turn 期间推迟重启 daemon**，turn 结束后下次 ensure 补刀——不 mid-turn 杀进程

断链恢复（`remote-codex-mcp-recovery.ts`）依赖「本机 bridge 重建」事件；MCP 搬到 Server 后要重新设计等价的「配置代际变化 → 通知活跃 session 重连」事件链。

### 4.7 门禁（解）

`awbHiddenVendors()`（`shared/awbProductMode.ts:122`）返回 `['codex']`，是唯一的 vendor 级门禁。消费点：

- `AgentSelect.tsx:113,135` — 新建对话引擎下拉
- `VendorSegmentedSwitcher.tsx:84` — 分段开关
- `CreateWorkerPopover.tsx:279,741` — 建 Worker
- `NewMakerDraftRoute.tsx:857-861,5093,5106` — 新建会话主路由
- `SessionTabsBar.tsx:48,52` — 会话标签栏
- `ScheduleChips.tsx:34,186` + `useScheduleForm.ts:13,100` — 自动化任务表单
- `SkillhubDetailView.tsx:78,752`
- **`scheduler-host/runner.ts:526-533`** — 调度执行闸

**最后一条必须和 UI 同步放开**。那道闸在 `fireInner` 最前面，早于 effort 校验、pre-run hook、worktree 解析、createSession。只放开表单不放开 runner，结果是任务能建、一 fire 就炸。

`CodexAgent` 在 `maker-host/index.ts:1236` 是**无条件构造**的（不像 Pi 按二进制存在性门控），所以 `availableVendors` 恒含 codex，`NewMakerDraftRoute` 的双重过滤不构成额外阻力。放开门禁后入口在所有消费点立即露出。

---

## 5. 已知不做 / 降级清单

桌面侧 20 来个 codex-* 模块，按 AWB 形态分类处置。

> **分类原则**：Claude 在 AWB 下已经做通的能力，Codex 一律照做，数据源换成 Server（见 §10.0）。只有数据源**只可能在桌面本机**、Server 侧不存在对应物的，才归入「短路」。

### 短路（数据源只在桌面本机，Server 侧无对应物）

| 模块 | 本地前提 |
|---|---|
| `codex-browser-companion.ts` | 验证本机已签名 Codex.app 的 Chrome companion 插件。**能力不算丢**——AWB 会话的浏览器自动化走 `beatrice_browser` MCP 代理回桌面，短路的只是 codex 自带那条通道。上游对远程的处理也不是一律 fail-closed，而是采信 host 提供的可用性快照（`index.ts:2666-2669`），AWB 下该快照应如实报「无 companion」 |
| `codex-auth-link.ts` / `-auth-invalidation.ts` / `-auth-state.ts` / `-oauth-readiness.ts` | 围绕 `~/.codex/auth.json` 与桌面隔离 codex-home 的硬链 / 失效标记 / 账号指纹对账。AWB 凭证在 Server 侧，**没有对象可对账** |
| `ErrorBanner` 的 `syncCodexAuth` 动作 | 把本机 auth.json 推到远端机器，正是 §1.4 否决的做法。文案骨架可复用，动作必须对 AWB 会话屏蔽 |

### 要改造（能力保留，数据源换成 Server）

| 模块 | 现状 | 改成 |
|---|---|---|
| `main/usage/codexWebUsage.ts` | 直连 `chatgpt.com/.../wham/usage`，要本机 OAuth token | 节点 RPC `codex_subscription_usage` 代查，对齐 `claude_subscription_usage`（桌面不持票） |
| `codex-global-rules.ts` / `-global-skills.ts` / `-global-plugins.ts` | 把本机 `~/AGENTS.md`、`~/.codex/skills` 桥接进隔离 codex-home | Server 侧等价供给。参照 Claude 的做法：`claude-home` 下用相对软链指向 operator 的 `~/.claude/*`，SkillHub 装到 Server 后自动可见（`isolation.py` 的 `CLAUDE_HOME_LINKED_DIRS`） |
| `codex-local-sessions.ts`（约 4.6k 行，读桌面本地 SQLite + rollout jsonl） | 导入本机 codex 历史会话 | Server 侧等价物，或明确放弃这个能力（待拍板 #7） |
| `codex-model-discovery.ts` / `codex-model-backfill.ts` | 读本机 `models_cache.json` | Server catalog |
| `codex-credential-switch.ts` | `agentKind==='codex' && !remoteHostId` 判本地凭证家族 | Server 侧判据 |
| `codex-proxy-host.ts` | 桌面进程内起 loopback 代理，承载 recoveryRules / instructions 注入 / 按 model 分流 | **必须与 codex 进程同机**，跟着搬到 Server，per operator 一份。见 §4.5——原先低估了，这不是搬个文件 |
| 关于页 Codex 版本号 | 不显示 | 读 `agent_capabilities({agent:'codex'}).codex_version`，对齐 Claude 行 |
| 记忆页 Codex 记忆行 | 产品模式过滤掉（`MemorySection.tsx:54-55`） | 放开 filter，`memoryGet/Set` 本身 engine 通用 |

### 原样可用

- **`mcp-tool-approval-policy.ts`** — 文件头写死「Claude Code 与 Codex 共用的唯一真源」，两端都查 `getDesktopMcpToolApprovalPolicy`（Codex 走 `mcpServerElicitation` handler，Claude 走 `canUseTool`）。`beatrice_browser` / `beatrice_computer` / `beatrice_memory` / `beatrice_helper` 都已在 TRUSTED 表里，`beatrice_helper` 那条还带 `awbBacked` 门禁。**这块已经是引擎通用且 AWB 感知的，不用重写**
- `codex-subagent-config.ts` — 纯函数，把子代理设置映射成 `-c agents.*` 参数，不依赖 Electron/本机路径
- `codex-system-prompt.md` — 静态文本
- `AssistantMessage.tsx:254` 的渲染策略分支
- **`ErrorBanner.tsx:69-77,174-184`** — 已有「本地 codex 401」与「远端 codex 401」两条分支。**两条都不能直接复用**：本地那支引导 `codex login`，远端那支给「同步登录态」按钮，AWB 下两个动作都被否决（§1.4）。AWB 的 401 是平台凭证问题，用户没有可执行的修复动作，要新写一条只说明状态、不给误导性按钮的分支

`auth-adapters.ts` 里的 `DesktopCodexAuthAdapter`（`getCodexHome` / `getSystemCodexAuthPath` / `relinkSharedCodexAuth` / `isCodexAuthInheritedFromSystemCli`）整套建立在「桌面机器上可能装了系统级 codex CLI」这个前提上。AWB 场景用户桌面不需要装 codex，**这套对账逻辑没有对象可对，应短路而非改造**。

---

## 6. 前置验证（动手前必须先跑）

三件事，代码审查判断不了，都要真跑。合计约半天。

1. **codex 吃不吃一份没有 refresh_token、且自己写不动的 auth.json。**
   这是订阅模式的地基，而且**上游两种模式都没有先例**——本地和 SSH 落的都是一份完整、可写、跑 codex 那个用户属主的 auth.json。写一个只含 `tokens.access_token` + `tokens.account_id` 的 auth.json，属主 root、mode 0400，让 codex 以 operator 身份跑一轮。要看三件事：
   - 能不能正常出字（缺 refresh_token 不影响当次请求）
   - codex 原生会用 refresh_token 刷新并写回这个文件，现在既没 token 也写不动，**失败方式是什么**——干净报错，还是崩溃、静默降级、或退回 `codex login` 交互
   - access token 过期后的表现是不是一个可识别的 401，能被上层翻成"请重试"而不是卡死

2. **codex 会往 CODEX_HOME 写什么。**
   拉起真实二进制跑一轮，检查 `~/.codex/` 产出：错误响应体、调试日志、session 记录里有没有敏感内容。外部二进制，只能实测。
   顺带验 `codex login` 在 0400 的 auth.json 下确实失败，且失败不会把 codex 带进不可用状态。

3. **沙箱内 codex 能不能起来。**
   standalone 二进制如果有动态链接依赖（不像 Claude CLI 是 node 脚本），只 ro-bind 单个可执行文件可能不够，要连依赖库一起挂。跑 `doctor_operator` 的 `_sandbox_shell_smoke` 确认新增挂载没引入 Permission denied 回归。

**验证在本机 lab 做，不在远程**（远程没装 docker）。

---

## 7. 测试与回归

### 新增

- `server/tests/test_codex_host.py`（比照 `test_ccmgr.py`）：daemon 生命周期、socket 路径按 operator 隔离、用活 socket 而非进程表判活、env 剥离
  - **必测**：codex 凭证「配了但没传进去」的静默失败。`build_child_env` 的 `ANTHROPIC_*` 前缀分支是硬编码的，新引擎变量没加判断会被当普通 server env 直接丢弃
- `test_isolation.py` 补 `build_bwrap_command` 断言：新增的 `/opt/awb/codex` ro-bind 出现在 argv 里，且父目录声明覆盖到了
- `scripts/smoke/` 加一条 codex 桥连通性 smoke，挂进 `smoke_mvp_all`

### 扩展

`test_engine_auth.py`（codex 凭证生命周期，复用同一断言框架）、`test_secret_filter.py`（codex token 脱敏）、`test_model_catalog_snapshot.py`（engine 维度分桶不串味）、`test_fs_isolation.py`（若新增 `.codex` 等价目录）

### 判活条件（CLAUDE.md「测试跳过不等于通过」）

给 codex 用例加 `skipif` 时要小心。参照 `test_git_import_normalize.py:24` 那种 `shutil.which(...) is None` 的环境探测写法，**不要写成「配置缺失就默认跳过」**——那会让产品模式的必经路径长期不被测。

两座桥的 smoke（`smoke_awb_ccmgr_bridge.mjs` / `smoke_awb_codex_bridge.mjs`）脚本本身是硬连接式的：连不上、握不了手、拿不到 per-operator 的 codexHome 一律非零退出，没有「环境不满足就跳过」的分支。总闸 `smoke_mvp_all` 也按同一口径收口——两座桥任何一座没跑到就不打印 `SMOKE_MVP_ALL_OK` 且退出码非零。

### 客户端

按 CLAUDE.md，`grep` 出直接引用改动符号的测试文件只跑这几个，**不跑全量**（desktop 全包一轮十分钟起，且会把新失败埋进既有失败里）。

---

## 8. 流程与发版

### 8.1 代码之外的拦路虎

**ADR-0002 明文写着「弱化 Codex/IM」**（`docs/adr/0002-Cindy底座主路径.md:18`）。接入是对既有决策的部分推翻，按仓库惯例要补一条新 ADR，写清：为什么重新引入、范围边界（只做 Server 侧桥接，不把上游 codex 全套本地 UI/登录接回来）、否决过的方案（尤其「为什么不直接把 access token 下发给子进程」）。

ADR-0003（应用协议非 SSH）确立的「token → personal_root → 独立 Unix 用户 → bwrap」隔离基座**仍然成立**，codex 沿用同一套，不需要推翻。

### 8.2 其他必须同步的

- **`docs/guides/AWB-隐藏清单.md`**：六条 codex 相关条目。放开的入口**整行删除**（不写「已恢复」）；继续隐藏的要改写理由，从「vendor 级整体屏蔽」改成「本机专有能力级屏蔽」，避免被误判为接入后自动全露出
- **`docs/protocol/RPC方法.md`**：凭证边界表加 ChatGPT 订阅一行；`agent_capabilities` 的措辞「Claude 能力描述」要改成引擎中立
- **服务端目录/RPC 名变动后 grep `client/`**：`awb_server`、`awb_cp`、`awb_node`、`awb_common`、`admin-ui`、`server/cli`、`python -m awb`
- **Linux 权限**：codex 配置若写到 operator HOME，必须显式设 UID/GID 和 mode，补一条「root 写入后 operator 可读写」测试，容器里 `stat` 验属主

### 8.3 发版顺序

**先服务端，后客户端**（与「客户端与服务端版本号各自独立记」的现有原则一致）。Server 先具备 codex 能力，客户端露出入口才有意义。

兼容性两个方向都要验：

- 老客户端连新 Server：新增字段必须是可选的，不改已有字段语义
- 新客户端连老 Server：`model_list` 里没有 codex 目录时 UI 要优雅降级，不能崩

### 8.4 与桌面本地 codex 的边界

client 里有大量上游自带的「本机 codex CLI + 用户自己 ChatGPT 登录」代码（`useCodexAuth` 等，grep 命中 30+ 处）。这与 AWB 的 Server 侧代理 codex 是**完全不同的两条路径，命名上极易混淆**。文档和 UI 都要说清楚，否则 operator 会看到两套矛盾的「连接 ChatGPT」入口。

---

## 9. 待拍板

| # | 问题 | 影响 |
|---|---|---|
| 1 | ChatGPT 订阅是单账号共享还是多账号轮询？ | 决定派生 auth.json 里写哪个 account_id，以及不变量 12「平台只维护一份」怎么落地 |
| 3 | 网关模式的出口 proxy 是全体共用一个 loopback 端口，还是每 operator 独立 socket？ | 后者对齐 cc-mgr 现状，也更容易满足按人计量与溯源 |
| 4 | codex 用量怎么计费？ | `quota/token.py` 的窗口对齐和 usage 字段是 Claude 口径，codex 能不能对上未确认 |
| 5 | 离线镜像里 codex 要不要独立升级节奏？ | 决定 `Dockerfile.offline` 改不改 |
| 6 | Cindy Review 对 codex 远程的拒绝（`index.ts:2814`）要不要解除？ | 产品范围 |
| 7 | `codex-local-sessions` 的「导入历史会话」能力，AWB 下做 Server 侧等价物还是直接放弃？ | 4.6k 行的取舍 |

---

## 10. 验收：我在哪能看到 Codex

**基线：全放开**——所有吃 `awbHiddenVendors()` 的入口一次性解开，不分期。

这一节是给验收人用的，按界面路径走，不看代码。分三块：**该看到的**、**该能用的**、**仍不该看到的**。第三块同样是验收项——在那些地方看到 Codex，是接错了，不是接好了。

### 10.0 判定原则

**Claude 在 AWB 下已经做通的，Codex 一律照做，数据源换成 Server。**

这与隐藏清单顶部的原则一致：「本机 / Cindy 云 / Codex 专用、对 AWB Server 会话无效或误导的入口，藏；**能接到 Server 工作区且用户会用的，留或改造**」。清单里那几条 Codex 行当初被藏，是因为 codex 整个引擎没接入，**不是因为"本机专属所以永远不该有"**。接入后它们的对象就存在了，跟着 Claude 的做法搬到 Server 即可。

三个现成的参照：

| 项 | Claude 在 AWB 下的做法 | Codex 照做 |
|---|---|---|
| 关于 · 版本号 | `AboutSection` 读 Server 的 `agent_capabilities.claude_version`，Server 探不到时显示「尚未就绪」而不是隐藏 | 读 `agent_capabilities({agent:'codex'}).codex_version` |
| 个性化 · 记忆行 | `MemorySection` 的 `ALL_AGENTS` **本来就有 codex 行**，只是产品模式在 `MemorySection.tsx:54-55` 把它过滤掉了 | 放开这个 filter。`memoryGet/memorySet` 本身是 engine 通用的 |
| 订阅用量 | 节点 RPC `claude_subscription_usage` 代查，桌面不持票 | 平行加 `codex_subscription_usage`。**不是**启用 `codexWebUsage` 直连 `chatgpt.com` |

### 10.1 该看到 Codex 的入口

| # | 入口 | 怎么走到 | 应该看到 |
|---|---|---|---|
| 1 | 新建对话 · 引擎选择 | 侧栏新建对话 | 引擎选择里多一个 Codex，可选中 |
| 2 | 新建对话 · 引擎分段开关 | 同上，草稿页顶部的 vendor 切换 | 分段控件多一个 Codex 段 |
| 3 | 建 Worker | 会话内唤起建 Worker 弹窗 | 分段开关多一个 Codex 段；**且选中后模型列表非空** |
| 4 | 自动化任务 · Agent 选择 | 自动化任务 → 新建任务 → Agent 档位 | 多一个 Codex 档，能选中并保存 |
| 5 | 会话标签栏 | 工作区浏览视图的会话标签 | 按 vendor 过滤时不再排除 codex 会话 |
| 6 | SkillHub · Skill 详情 | SkillHub → 任一 Skill 详情 | 目标 agent 列表里出现 Codex |
| 7 | 侧栏会话筛选 · Codex 档 | 侧栏搜索框 / 筛选气泡的 Agent 筛选 | 出现「Codex」筛选档，能筛出 codex 会话 |
| 8 | 设置 · 关于 · Codex 版本号 | 设置 → 关于 | 显示 Server 上的 codex 版本；Server 探不到显示「尚未就绪」，与 Claude 行同款降级 |
| 9 | 设置 · 个性化 · 记忆 · Codex 记忆行 | 设置 → 个性化 → 记忆 | 出现 Codex 记忆行，开关可切、重置可用 |
| 10 | 订阅用量 | 用量 / 额度展示处 | 能看到 Codex 侧的订阅余量，数据来自节点代查 |

第 7–10 项都在 `AWB-隐藏清单.md` 里。接入后跟着露出，**改了就把清单里对应那行整行删掉**，不写"已恢复"。

### 10.2 该能用（看到 ≠ 接通）

入口露出来只是第一层。下面这些才是"真接上了"的证据，验收必须走到出字。

**完整走查路径**（AWB 项目）：

1. 新建对话 → 引擎选 **Codex** → 选一个 AWB 工作区
2. **看模型下拉**：应该有真实模型列表，不是空的
3. **看权限档**：应该是 codex 那套（approval / sandbox 口径），**不是** Claude 的 `ask / acceptEdits / auto / bypassPermissions`
4. 发一条消息 → **真出字**
5. 让它读写一个工作区文件 → 去 Server 工作区确认文件真的落了
6. 触发一次需要审批的操作 → **审批卡正常弹出、点了生效**
7. 关掉会话重开 → **能 resume，历史还在**
8. 去管理端看用量 → **这一轮的消耗记上了**

**同一套再走一遍 SSH 项目**（`ssh://host/dir`）。CLAUDE.md 强制：只在 AWB 项目验过不算验完。重点看第 5 步——文件应该落在 Server 的 scratch 工作区，操作远程机器要走 `beatrice_ssh` 工具。

**自动化任务单独验**：建一个 Codex 任务 → **手动 fire 一次** → 跑通。光能建出来不算数，那道闸在执行侧。

### 10.3 失败信号对照表

走查途中卡住时，按现象定位：

| 现象 | 说明 |
|---|---|
| 入口有 Codex，但模型下拉是空的 | Server catalog 没长出 engine 维度（§3.5） |
| 选了 Codex 发消息，报 `remote SSH host "awb" not found in pool` | 分流判定没改（§4.2）。**这条是 fail-loud，报错很响，好定位** |
| 权限档显示的是 Claude 那四档 | 同上，catalog 的 engine 维度没做 |
| 自动化任务能建、一 fire 就炸 | `runner.ts` 的闸没跟 UI 同步放开（§4.7） |
| SSH 项目里选 Codex 行为异常 | 按 `remoteHostId` 字面判的漏洞（§4.2） |
| 出字正常，但管理端用量没记 | 计费口径没对上（§3.5，待拍板 #4） |
| 报鉴权失败，或提示去 `codex login` | 凭证注入没通（§1.2），或者落到了本地 codex 的错误分支 |

### 10.4 仍不该看到 Codex 的地方

这一类**不是"Codex 不配有"，而是那个入口的数据源只可能在你的桌面本机**，AWB 下没有对应物；或者整节对两个引擎都不开放。

| # | 位置 | 为什么 |
|---|---|---|
| 1 | 设置 · 个性化 · 子代理默认模型 | **整节 `SubagentModelSection` 在 AWB 下就不渲染**，Claude 也一样。不是 codex 专属处置，接入后照旧不显示 |
| 2 | 任何引导「去跑 `codex login`」的提示 | AWB 的凭证在 Server 侧，桌面不该有登录入口 |
| 3 | 会话报错卡里的「同步登录态」按钮 | `ErrorBanner` 远端分支那个按钮调的是 `syncCodexAuth(remoteHostId)`——**把本机 auth.json 推到远端机器**，正是 §1.4 否决掉的做法。文案骨架可以复用，这个动作必须对 AWB 会话屏蔽 |
| 4 | 本机 codex 用量 / 限流展示（`codexWebUsage`） | 它直连 `chatgpt.com/backend-api/wham/usage` 且要本机 OAuth token。用量本身要有（见 10.1 第 10 项），但必须走节点代查，不是这条 |
| 5 | 侧栏项目右键 · 「同步此项目的 Codex 任务」 | **待定**：如果它读的是桌面本机的 rollout 文件，继续藏；如果能改成读 Server 侧 codex 会话，就属于"改造后露出"。接入时按实际数据源判 |

第 2、3 项是**方案被绕开的信号**，比"多了个没用的按钮"严重得多：

- 看到引导 `codex login`，意味着 operator 有路子用自己的 ChatGPT 号跑，绕过平台计量——正是待拍板 #2 要堵的后门。
- 看到「同步登录态」还能点，意味着把本机凭证推到 Server 这条路没被切断。

### 10.5 一句话验收标准

> 新建对话能选 Codex，选完模型不空、权限档是 codex 那套，发消息出字、改文件落到 Server 工作区、审批卡能弹、重开能 resume、用量记上了；SSH 项目同样走通；自动化任务建完 fire 得动。设置的关于页有 Codex 版本号、记忆页有 Codex 记忆行、侧栏能按 Codex 筛会话——**这几处跟 Claude 一样齐全**。而 `codex login` 引导、「同步登录态」按钮、本机用量直连，一处都看不到。

---

## 附：与上游的差异

本仓的远程 Codex 相关文件与上游 v0.1.66 对比：

| 文件 | 关系 |
|---|---|
| `codex-remote-transport.ts` | 零差异 |
| `app-server/transport.ts` / `client.ts` | 零差异 |
| `remote-ssh/codex-remote-mcp.ts`、`remote-codex-mcp-recovery.ts` | 仅品牌重命名（`cindy_memory` → `beatrice_memory`），逻辑零差异 |
| `app-server/host.ts` | **本仓落后**：缺上游的 `subagentRoute` / `codexOpenAiWebSocketsEnabled` / `codexSubagentRoutingProfile` |
| `app-server/stdioTransport.ts` | **本仓落后**：缺 `windowsHide: true` |
| `agents/codex/index.ts` | 三方 diff：本仓相对 fork 点只改了 **86 行**，上游自己演进了 **1839 行**。remote 路由结构一致，缺口集中在上游新增的 Subagent 路由能力 |

这几处落后属于**上游接入手册**范畴的滞后同步，与本次接入无关。**不建议在接入前先追平**——1839 行的合并风险应该等 AWB 链路跑通之后单独排一次，走 `sync-intake`。

### 刻意与上游分道的一处

凭证。上游本地模式里 Cindy 自管 `userData/codex-home/`，auth.json 是完整、可写、0600、属主等于跑 codex 的那个用户——单用户产品，文件里就是你自己的号。Beatrice 是多租户，同样三条不成立：写的是平台的号、落到别人的家目录、operator 能覆盖它绕过计量。所以订阅模式改成 root 写 0400 的派生副本（§1.2），并由平台接管刷新（§1.5）。

**能复用的工程细节**：原子写（tmp + rename）、凭证变更走两段式软重启而非裸杀进程、成功路径留审计日志且不记 token 原文。这三条照抄。

上游 SSH 那套（同步登录态按钮 / 整份推送 / 远端 pkill）**不是参照物**，原因见 §1.0。
