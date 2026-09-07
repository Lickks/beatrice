# Codex 引擎接入 — 执行顺序

> 配套 [`Codex接入方案.md`](Codex接入方案.md)。方案讲**做什么**，这份讲**按什么顺序做、每步做完怎么算过**。
> 调研基准 commit `fe7b73e0f`。

---

## 总览

```
P0 流程前置 ──┐
              ├─→ P2 服务端骨架 ──┐
P1 地基验证 ──┘                   ├─→ P4 从能跑到能用 ──→ P5 门禁与门面 ──→ P6 增强 ──→ P7 收尾发版
                  P3 客户端骨架 ──┘
```

**一个硬顺序，不能调换：P1 必须在写实现之前**——凭证地基没验，后面全是空的。

**P2 / P3 可以并行**，各自的里程碑独立可验。P4 起必须合流。

---

## P0 · 流程前置（半天）

| 做什么 | 为什么 |
|---|---|
| 补一条 ADR，说明推翻 ADR-0002「弱化 Codex/IM」的理由与范围边界 | 仓库惯例：偏离既有决策要记 ADR。范围边界要写清——只做 Server 侧桥接，不把上游 codex 全套本地 UI/登录接回来 |

**验收**：ADR 落库，范围边界写死。

---

## P1 · 地基验证（半天，本机 lab）

**三件事都是外部二进制的真实行为，代码审查判断不了。远程没装 docker，全部在本机 lab 跑。**

### P1.1 订阅凭证形状能不能成立 ← 唯一可能否掉整个方案的点

在执行节点容器里装 codex，往 operator 的 `$CODEX_HOME/auth.json` 写一份**只含 `tokens.access_token` + `tokens.account_id`、属主 root、mode 0400** 的文件，provider 配 `requires_openai_auth=true`，以 operator 身份直连 `https://chatgpt.com/backend-api/codex`。

**看：能不能出字。**

这一步**上游没有先例**——上游推的永远是完整、可写、操作用户属主的 auth.json，所以只能实测。再看两件事，都关系到后面怎么写错误处理：

- codex 原生会用 refresh_token 刷新并写回这个文件，现在既没 token 也写不动，**失败方式是什么**——干净报错，还是崩溃、静默降级、或弹出 `codex login` 交互
- access token 过期后是不是一个可识别的 401，能被上层翻成"请重试"而不是卡死

### P1.2 codex 往 CODEX_HOME 写什么

真跑一轮，检查 `~/.codex/` 产出：401 响应体、调试日志、session 记录里有没有敏感内容落盘。关系到隔离不变量 13。

顺带验 `codex login` 在 0400 的 auth.json 下确实失败，且失败不会把 codex 带进不可用状态——这是堵计量后门的唯一手段，必须实测，不能推理。

### P1.3 沙箱里起不起得来

standalone 二进制如果有动态链接依赖（不像 Claude CLI 是 node 脚本），只 ro-bind 单个可执行文件可能不够。跑 `doctor_operator` 的 `_sandbox_shell_smoke` 确认没引入 Permission denied 回归。

> **停下重想的信号**：P1.1 不通 → 回到方案 §1.4 重新选凭证路线（订阅改走出口 proxy 换 Authorization 是备选，代价见那张表），**不要硬往下做**。

---

## P2 · 服务端骨架 → 里程碑 A

**目标：Server 上 codex 能跑通一轮，完全不经过桌面。**

按依赖顺序：

| 步 | 做什么 | 关键点 |
|---|---|---|
| 1 | Dockerfile 装 codex standalone 到 `/opt/awb/codex/packages/standalone/current/codex` | 布局是 codex-rs `managed_install.rs` 的硬约束，npm 包不满足。加构建期 `--version` 自检。control-plane target 要 `rm -rf` 掉 |
| 2 | `isolation.py`：`ensure_os_tree` 加 codex 家目录；`build_bwrap_command` 加 ro-bind | **必须走 `_declare_bind_parent_dirs`**——bwrap 自动建的 bind 父目录是 `0700 root`，降权后写不进去。`isolation.py:570-585` 有专门注释记这个教训 |
| 3 | `config.py` env allowlist 加 codex 变量 | **不要塞进现有 `ANTHROPIC_*` 分支**，那条带 Claude 网关改写逻辑，语义耦合 |
| 4 | 两种模式的凭证投递 | 订阅：平台侧 ChatGPT 凭证存放+定时刷新（抄 `engine_auth.py`），spawn 前 root 写 0400 的派生 auth.json，**切回网关时必须删掉**。网关：`gateway_proxy.py` 加 codex 实例，SSE 必须保持 `read1(65536)` 逐块吐 |
| 5 | `CodexHost` 进程托管 | 对标 `ccmgr.py`。**判活探 socket 能不能 connect，不是查进程表**——Server 重启后进程表是空的，用进程表判活会误杀活着的 daemon |

**里程碑 A 验收**：在容器里以 operator 身份起 codex daemon，走 socket 发一轮请求，**出字**。属主和权限用 `stat` 验，不能只验 root 能读。

**这一步别做**：catalog 的 engine 维度、运维探针、WS 桥。先证明"codex 在 Server 上能以 operator 身份跑起来并出字"这一件事。

---

## P3 · 客户端骨架 → 里程碑 B

**可与 P2 并行**（P2 的 WS 端点没好之前，先对着本地 mock 调）。

| 步 | 做什么 | 关键点 |
|---|---|---|
| 1 | `createAwbCodexTransport` | 复刻 `codex-remote-transport.ts` 的通用部分（state 机、pendingWrites、`Transport` 5 方法、幂等 close）。**握手直接用 `ws` 客户端类**，手搓 Receiver/Sender 那 120 行黑魔法只为裸 SSH 字节流存在，这里不需要 |
| 2 | 分流判定 | `getRemoteCodexTransport` 目前直接查 SSH pool（`maker-host/index.ts:1552`）。**必须用 `isAwbBackedSession` / `reconstructSshProjectWorkingDir`，不能写 `remoteHostId === 'awb'`**——SSH 项目的 remoteHostId 字面值是 SSH host id，按字面判会整类漏掉 |
| 3 | Server 侧 `/codex-app-server` WS 端点 | `_ws_auth()` 完全复用。此步与 P2 合流 |
| 4 | `codex-cc.ts` 最小接线 | 只做 cwd 映射（复用 `resolveAwbWorkspacePath`）+ 二进制解析（`agent_capabilities({agent:'codex'})`）。其余先不接 |

**里程碑 B 验收**：桌面新建一个 AWB 项目会话，引擎选 Codex，**发一条消息出字**。

**这一步别做**：MCP 注入、附件、审批、记忆、门禁。先打通一条最细的线。

---

## P4 · 从能跑到能用

里程碑 B 之后，按 **方案 §2.5** 的清单逐条过。这里给推荐顺序——按"不做会出错"排前，"不做只是缺功能"排后。

### P4.1 会静默出错的，先做

| 优先级 | 项 | 参照 |
|---|---|---|
| 最高 | **附件守卫**：AWB 会话豁免拦截 + 强制内联 | 方案 §2.5.1 #12/#13。上游逻辑会把 AWB 附件功能整个拦掉；**必须同时覆盖 `awb://` 与 `ssh://`** |
| 最高 | **桌面鉴权门禁短路** | #3。桌面不持凭证，不短路就起不了会话 |
| 最高 | **凭证轮换的软重启链路** | 方案 §1.5。codex 是单例进程，token 过期**必然**走到这条路；不抄上游的两段式软重启，轮换时该 operator 所有会话一起断线丢历史。turn 中的会话要 fail closed |
| 高 | **SSH 项目全链路走通** | 方案 §10.2。CLAUDE.md 强制，只在 AWB 项目验过不算验完 |
| 高 | **本地/远端启动参数同构核查** | #9。Claude 当年漏透传 `allowDangerouslySkipPermissions` 是真实事故。建一份「本地有、远端必须有」清单 + 测试 |
| 高 | **codex 引擎自带的 12 处 `remoteHostId` 分流逐条重判** | 方案 §4.4。判对的只有 2 条，其余是「远程 = 没有本机设施」的错误外推，失败方式全是静默降级。要逐条判完，不能抽查 |
| 高 | **loopback proxy 搬到 Server** | 方案 §4.5。承载 recoveryRules（三条 strip+重试），没有它撞上 `encrypted_content` 一类错误就是硬失败。同时改掉 `index.ts:2535` 那个 `&& !remoteHostId` |
| 中 | Maker Memory 覆盖判据 | #4，照抄 `resolveClaudeMemoryOverride` 四条规则 |

### P4.2 功能补齐

MCP 注入（`beatrice_*` 那套整段可复用）→ 审批链路验证 → resume → 用量上报。

**P4 验收**：方案 §10.2 的 8 步走查全通，AWB 项目和 SSH 项目各一遍。

---

## P5 · 门禁与门面

**顺序要求：UI 门禁和 runner 闸必须同一批改。** `runner.ts:526-533` 那道闸在 `fireInner` 最前面，只放开表单不放开 runner，结果是任务能建、一 fire 就炸。

| 组 | 内容 |
|---|---|
| 放开过滤 | `awbHiddenVendors()` + 8 个消费点 + scheduler runner 闸 |
| 换数据源 | `useAwbRemoteCatalog`（**先加 agent 维度缓存 key，直接改 `agent:'claude-code'` 会污染 Claude 的缓存**）、关于页版本号、记忆行放开 filter、`codex_subscription_usage` RPC |
| 服务端配套 | catalog 的 engine 维度、`agent_capabilities` 吃 `agent:'codex'` 并返回 `codex_bin`/`codex_version`、运维探针（**`codex_binary` 不要进 `/ready` 的 `required` 元组**，否则没配 codex 的节点全变 not-ready） |
| 换错误文案 | `ErrorBanner` 的本地 401 分支（引导 `codex login`）与远端 401 分支（「同步登录态」按钮）**两条都不能复用**——AWB 的 401 是平台凭证问题，用户没有可执行的修复动作。要新写一条只说明状态、不给误导性按钮的分支 |

**P5 验收**：方案 §10 全节走查——10.1 的 10 个入口都在，10.4 的 5 处都不在。

---

## P6 · 增强（可延后，不阻塞发版）

按需取舍，每一项都可以单独砍掉：

- **rewind**：codex 引擎原生 `rewind: { supported: true }`，能力本来就有。挡住它的是两处判据（方案 §2.5.3 #3）——`makerKind === 'claude-code'` 的门禁，以及 `codexRewindEntryAllowed` 读的是**桌面本机**的 git 自动快照开关，而那个设置页在产品模式已藏、用户开不了。判据要换成 Server 工作区口径
- **turn-change 预像捕获**：不做则 codex 会话没有改动卡片/撤销
- **`ErrorBanner` 的 AWB 分支**：Codex 的认证/网络恢复分支目前只覆盖本机/SSH/device-link，**完全没有 AWB 形态，没有先例可抄**
- **Cindy Review**：`agents/codex/index.ts:2814` 远程直接 throw，要不要解除是产品决定
- **`codex-local-sessions` 的 Server 侧等价物**：4.6k 行，也可以直接放弃这个能力（方案待拍板 #7）

---

## P7 · 收尾与发版

| 做什么 | 注意 |
|---|---|
| 同步 `AWB-隐藏清单.md` | 放开的入口**整行删除**，不写「已恢复」；继续藏的改写理由 |
| 同步 `docs/protocol/RPC方法.md` | 凭证边界表加 ChatGPT 订阅一行；`agent_capabilities` 的措辞「Claude 能力描述」改成引擎中立 |
| grep `client/` | 服务端目录/RPC 名有变动时：`awb_server`、`awb_cp`、`awb_node`、`awb_common`、`admin-ui`、`server/cli`、`python -m awb` |
| 测试 | 新增 `test_codex_host.py`、`test_isolation.py` 补 bwrap 挂载断言、smoke 挂进 `smoke_mvp_all`。**判活条件别写成「配置缺失就跳过」** |
| 发版 | **先服务端后客户端**。两个方向都要验：老客户端连新 Server（新增字段必须可选）、新客户端连老 Server（catalog 没 codex 时 UI 优雅降级） |

---

## 并行与卡点

**能并行**：P2 与 P3（各自 mock 对方）；P6 各项之间；P7 的文档同步可以提前写。

**不能并行**：P0 → 任何代码；P1.1 → P2 步骤 4/5；里程碑 B → P4。

**三个可能要停下重想的点**：

| 卡点 | 触发条件 | 退路 |
|---|---|---|
| 订阅凭证形状不成立 | P1.1 不出字，或 codex 撞上只读 auth.json 就崩 | 回方案 §1.4 换路线（订阅改走出口 proxy 换 Authorization） |
| 沙箱起不来 | P1.3 报 Permission denied 或缺动态链接库 | 扩 ro-bind 覆盖依赖库；查 `_declare_bind_parent_dirs` |
| `codex login` 堵不住 | P1.2 发现 0400 拦不住 operator 自己登录 | 换网络层 host 白名单或配置层锁死 provider。**这是计量后门，不能带着上线** |

---

## 每步都适用的两条

- **在哪跑**：代码改在远程，**跑起来的东西全在本机**。Server 行为和 admin-ui 也一样，lab 在本机不在远程。改完 push，本机 pull 再验。
- **完成即提交**：一个逻辑单元一次 commit，中文说明，直接提在 `Beatrice`。
