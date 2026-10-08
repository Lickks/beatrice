# ADR-0012：接入 Codex 引擎，只做 Server 侧桥接

- 状态：Accepted
- 日期：2026-09-04
- 相关：部分推翻 ADR-0002 第 5 条「弱化 Codex/IM」；沿用 ADR-0003 的隔离基座

## 背景

ADR-0002 定底座时写了「默认 Skip 云登录硬门、弱化 Codex/IM；Engine 体验对齐 Claude」。
当时的判断成立：产品要先把一条引擎链路做扎实，多引擎是干扰项。

现在推翻这一条，理由有三个，都不是「想多支持一个引擎」这种范围冲动：

**一、Codex 比 Claude 少一层。** 上游 Cindy 已经有整条远程 Codex 产品线，
`codex-remote-transport.ts` 与上游 v0.1.66 零差异，不是本仓自研。更关键的是
Claude Code 没有官方远端 daemon 协议，当年必须自造一层 `RemoteQuery` 伪装成本地 SDK Query；
**Codex 自带 app-server 协议，这一层整个不用建**，桥只搬字节。

**二、门禁是唯一挡路的东西。** `awbHiddenVendors()` 返回 `['codex']` 这一个 vendor 级开关
挡住 9 个入口，而 `CodexAgent` 在 `maker-host/index.ts` 是**无条件构造**的。
也就是说引擎对象一直在，只是入口被藏起来。

**三、前置闸已实测通过。** 见下。

## 决策

### 1. 接入范围：只做 Server 侧桥接

**做**：codex app-server 跑在 Beatrice Server，以 operator uid 在 bwrap 沙箱内启动，
桌面通过 WebSocket 桥接过去，桌面只是 UI。工作区、`$CODEX_HOME`、文件读写全在 Server。

**不做**：不把上游 codex 那套本地 UI / 登录接回来。具体地，下列一律不露出——

| 不做的东西 | 为什么 |
|---|---|
| `codex login` 引导 | AWB 凭证在 Server 侧，桌面不持票。看到这个提示意味着 operator 有路子用自己的号跑，绕过平台计量 |
| 会话报错卡的「同步登录态」按钮 | 那个动作是把本机 auth.json 推到远端机器，与多租户模型直接冲突 |
| 本机 codex 用量直连 `chatgpt.com/backend-api/wham/usage` | 要本机 OAuth token。用量要有，但走节点 RPC 代查 |
| 桌面本机 codex-home 的凭证对账（auth-link / -invalidation / -state / -oauth-readiness） | AWB 下没有对账对象 |
| 侧栏「同步此项目的 Codex 任务」 | 读桌面本机 rollout 文件 |

判据是 ADR-0003 已确立的那条：**这台机器归不归 Beatrice 管**。归，就接到 Server；
不归（数据源只可能在用户桌面），就不接。

### 2. 隔离基座不变

ADR-0003 的「token → personal_root → 独立 Unix 用户 → bwrap」**继续成立**，codex 沿用同一套，
不需要推翻。codex 只是多一个跑在这个基座里的二进制。

### 3. 凭证：平台共享一份，operator 拿不到也换不掉

> **修订（后续实现推翻本条的「不按引擎分开存」）**：认证模式现在是**每个引擎各一份**
> （Claude 存 `engine_auth.mode`，Codex 存 `engine_auth.mode.codex`），因为实际需要
> 支持「Claude 走订阅、Codex 走网关」共存。下面这段「共用同一个全局开关」的原始决策
> 只对网关凭证（网关 base/key 是平台一份、两个引擎共用）继续成立。

- **网关模式**：codex 只看到哨兵 `XDT_CODEX_API_KEY`，真 key 由 Server 侧出口 proxy 注入
- **订阅模式**：平台维护一份 ChatGPT 主凭证，派生出只含 `access_token` + `account_id`
  的最小副本投给 codex，不含 refresh token

网关地址与 Key 仍然是平台一份、两个引擎共用；变的是「每个引擎跑哪种模式」这个开关
按引擎各存一份。

### 4. 计量后门堵在挂载层，不是文件权限层

这是本 ADR 唯一一条**由实测推翻设计**的决策，单独记下来免得后人改回去。

原方案主张「auth.json 属主 root、mode 0400 就能堵死 `codex login`」。**实测不成立**：
unlink 只检查**目录**的写权限，与文件 mode 无关——operator 能直接 `rm` 掉那份 0400 文件再写自己的。

正确手段是 **bwrap ro-bind 覆盖**：平台真凭证放在 operator 树外，spawn 时挂载覆盖到
`$CODEX_HOME/auth.json`。实测 operator 覆写得到 `Read-only file system`、删除得到
`Device or resource busy`。

两条配套约束，都是实测出来的：

- **mode 不能是 0400**。codex 以 operator 身份运行，0400 会让 codex 自己读不到凭证。
- **`$CODEX_HOME` 不能整体只读**。codex 一轮就在顶层写 13 项（四个 sqlite、自带的
  `skills/.system`、`sessions/` 等），顶层不可写会让 codex 起不来。目录必须归 operator，
  隔离靠单文件挂载而非目录权限。

### 5. 用量展示沿用上游限流口径，不并进 Claude 的账单窗口

codex 的余量事实是 OpenAI 的限流百分比窗口，不是 Claude 订阅的 5 小时账单窗口。
展示层原样复用上游已有的 codex 限流 UI，只把取数从桌面直连换成节点 RPC 代查。
`quota/token.py` 不动。

**平台侧计量与展示口径是两回事**：codex 轮次继续按现有 `turns` 表的 token 累计入账，
额度闸与 fail-closed 行为不变。

## 前置闸结论

两道闸都在本机 lab 实测通过（2026-09-04，codex 0.145.0），完整记录见 P1 结论文档：

- **G1 网关支持 Responses API**：通过。正确路径 `{base}/v1/responses`，端到端在沙箱内
  以 operator 身份经网关真出字。
- **G2 沙箱可执行**：通过。linux-x64 产物是静态链接 musl，无动态库依赖，一条
  `/opt/awb/codex` 的 ro-bind 即可；`_sandbox_shell_smoke` 无回归。

## 后果

### 订阅模式未经实测，补验前不得上线

本轮全程走**网关模式**验证。订阅模式的代码按方案写全，但没有真实 ChatGPT 订阅账号，
下列三项**没有任何实测支撑**：

1. 只含 `access_token` + `account_id` 的派生 auth.json 能不能让 codex 真出字
2. codex 拿不到 refresh_token、又写不回 auth.json 时的失败方式
3. codex 自己那几个 sqlite（`memories_1` / `logs_2` / `state_5` / `goals_1`）里
   会不会落凭证明文或请求体

**在补完这三项之前，订阅模式不得上线。** 实现里这三块的失败路径都做成了可观察的
（有日志、有明确错误），不吞异常、不静默降级。

凭证通道本身已就绪：派生凭证的落盘位置从镜像可写层挪进 `AWB_DATA_DIR` 卷
（`codex_auth.STATE_DIR`，与 `engine_auth` 同口径），脱敏也纳入了 ChatGPT 的
access / refresh / id 三个 token。这只是把上线前的准备工作补齐，**上面三项未实测
的结论不受影响**。

### 与桌面本地 codex 的边界要说清楚

client 里有大量上游自带的「本机 codex CLI + 用户自己 ChatGPT 登录」代码，与 AWB 的
Server 侧代理 codex 是**完全不同的两条路径，命名极易混淆**。文档和 UI 都要说清，
否则 operator 会看到两套矛盾的「连接 ChatGPT」入口。

### Codex 智能调配：扩展目录，不做请求改写

上游 v0.1.74 给 Codex 子代理加了「智能调配」：不再让用户钉死单个模型，而是把更多模型
交给 Codex 按任务挑。桌面版的做法是「生成本机扩展目录 + 由本机 loopback proxy 按子线程
请求里的 `model` 改写路由」。AWB 沿用结论、换掉位置：

- **只扩展目录认知，不碰请求转发。** 网关模式下 codex 连的是平台自己的 AI Gateway
  （`model_providers.awbgw`），网关天生按 `model` 路由；订阅模式下 codex 直连
  `chatgpt.com/backend-api/codex`，同样按 `model` 选模型。两条路径都不需要平台在中间
  改写请求 —— 这是与「经服务器反代订阅流量」那类方案的分水岭，后者才是订阅条款下的
  滥用面。
- **目录必须放平台侧。** 目录声明的是「这个 operator 能用哪些模型」，与
  `models.allowed_model_ids` 的模型分组白名单同源。放进 operator 可写区，operator 改一下
  文件就能把白名单外的模型塞给子代理。所以生成在 `codex_auth.STATE_DIR`（root-owned,
  0440），再 ro-bind 进 `$CODEX_HOME` —— 与 auth.json / config.toml 同一手法。
- **订阅模式的候选收窄到 OpenAI 自家模型。** 第三方模型 chatgpt.com 接不住，写进订阅
  模式的目录等于让子代理必然失败；网关模式没有这个约束（网关支持什么就能用什么）。

实现见 `server/shared/awb_common/engine/codex_smart_subagent.py` 与
`server/execution-node/awb_node/session/codex_host.py` 的 `_apply_smart_routing`。

### 发版顺序

**先服务端，后客户端**。Server 先具备 codex 能力，客户端露出入口才有意义。
两个兼容方向都要验：老客户端连新 Server（新增字段一律可选）、新客户端连老 Server
（catalog 没有 codex 目录时 UI 按空列表正常渲染）。

## 修订 2026-09-10：认证模式按引擎分

实现过程中推翻/细化了本 ADR 的两条决策，记在这里免得后人照旧文实现。

### 认证模式按引擎各存一份

原决策 3 写「两种模式共用现有的全局开关 `engine_auth.mode`（不按引擎分开存）」。
实际需要支持 **Claude 走订阅、Codex 走网关** 共存，所以改成：

- Claude 的模式存 `engine_auth.mode`（沿用旧 key，滚动升级期间旧节点/旧 CP 读它仍
  拿到正确值）；Codex 的模式存 `engine_auth.mode.codex`。
- `engine_auth.get_mode(engine)` / `set_mode(mode, engine=...)` / `status(engine)`
  全部按引擎取值，缺省 claude 保持既有调用方行为。
- `build_child_env` 按 `engine` 取自己的模式，并把 engine 传给 `finalize_child_env`
  —— 后者原先自己再读一次平台级单值，不传就会让两个引擎读到对方的档（P0 风险点）。
- 网关地址与 Key 仍是平台一份、两个引擎共用；变的是「每个引擎跑哪种模式」这个开关。
- `engine_auth_set` 改成按引擎切换：切 Claude 只停 cc-mgr、只重建 Claude 出口 proxy；
  切 Codex 只停 codex daemon、只清 per-operator codex proxy 缓存。
- 顺带修掉待办 T4：`ensure_codex_proxy_for_operator` 先判 **Codex** 模式，订阅模式下
  不再白起一个持有真 key 的 loopback server。

### Codex 目录沿用网关名录（不做逐模型探测）

Codex 与 Claude 共用同一个网关、名录同源，所以 Codex 目录直接复用网关探测结果，
**不逐模型探测**——目录刷新与 Claude 一样是一次 HTTP 往返。

曾试过刷新时逐个模型打一次 `/v1/responses` 验证能力，实测在本机网关上是纯成本零
收益（12 个模型探完一个没筛掉，还多花十几秒 + 十几次真实推理），已去掉。要判某个
模型在 Codex 协议下能否用，走管理端「测试连接」（单个模型、按 Codex 协议打一次
Responses，不落目录）。

## 修订 2026-10-08：会话按空闲时长回收，Codex 的杠杆是 archive

Codex 的 thread 挂在 per-operator 长命 app-server daemon 上，除了换凭证 / 管理端操作 /
节点重启这类离散事件，不会被收掉，闲置就白占内存。补这块时实测推翻了若干想当然，
记下来免得后人改回去。

### 真正释放内存的是 `thread/archive`，不是 `thread/unsubscribe`

实测（codex 0.145）：`thread/unsubscribe` 与断开 WS 连接**都不**释放 live runtime，
`thread/loaded/list` 仍会列出该 thread、状态仍是 `idle`；闲置也不会自动回收。只有
`thread/archive` 能让它从 loaded 列表消失。所以回收杠杆是 archive。

代价：archive 过的 thread **不能直接 `thread/resume` 续聊**（回 `is archived. Run
codex unarchive ...`），必须先 `thread/unarchive`。而 0.145 的 `thread/unarchive`
会把 rollout 恢复成功却回一个 `thread-store internal error`（第二发再调反回
`no archived rollout`，反证已恢复）——所以客户端把它当 best-effort，真正的成功判据
是紧随的 resume 能不能过。

### 裁决权放节点，两个引擎共用一个空闲时长

两个引擎的会话内存都在节点上的 daemon 里（Claude→cc-mgr，Codex→codex app-server），
只有节点能同时看到两边、也只有节点在桌面崩溃后仍活着。所以回收由节点侧
`SessionReclaimer`（`session/reclaim.py`）统一做，配置用引擎中立的平台设置
`sessions.idle_ms`（没设时兜底读旧键 `ccmgr.session_idle_ms`），默认 30 分钟，范围
1 分钟 ~ 24 小时，Claude 与 Codex 共用：

- **判据只有空闲时长，没有条数上限。** 距上次活动超过阈值就收，被收掉的会话下次发消息
  靠 `resume` 接上。不设条数上限是因为数字员工加入很多频道时，条数上限会让它的频道
  会话互相挤掉；代价是用户离开超过阈值再切回来，多一次 resume 冷启动
- **定时扫描。** 节点启动时挂一个循环，每轮间隔 `min(60 秒, 空闲时长 / 3)`（每轮按
  当前阈值重算，管理员改了下一轮就生效），调 `scan_once()` 遍历有活 daemon 的 operator。
  活动时间只记在两个 daemon 里（Claude 的 `lastActivityAtMs`、Codex thread 的
  `updatedAt`），所以是定时去读，而不是在节点另记一份 TTL。扫描要走 socket 往返，
  放 `asyncio.to_thread` 跑；单个 operator 或单条会话失败只记日志，下一轮重试
- **绝不碰正在跑一轮的会话**：Claude 的 `session/kill` 会 interrupt、Codex 的
  archive 会把 mid-turn 线程摘走，两侧「是否在轮内」都取各自 daemon 的真实状态
- 回收手段按引擎区分：Claude→cc-mgr `session/kill`；Codex→`thread/archive`，对没跑过轮、
  磁盘上没有 rollout 的空 thread，archive 报 `no rollout found`，回退 `thread/delete`
  （非空 thread 不走 delete，它会彻底删掉历史）

Claude 一条 live 会话约 90 MB 私有内存（RSS 会重复计入每个进程里那份 ~99 MB 的 claude
二进制页），空闲回收主要就是在收这部分内存。

### 桌面不需要单独的回收器

方案原打算桌面再放一个 idle watcher。实测（两个连接模拟）节点在桌面**持有活跃订阅**
时背后 archive，桌面下次 `turn/start` 收 `thread not found` → 已有的「stale daemon」
重试路径 `thread/resume` → 撞 `is archived` → unarchive 重试 → 发送成功。既有的
「thread not found → resume 重试」正好接住，所以只做节点侧一层，不另写桌面回收器。
