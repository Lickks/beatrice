# Codex 订阅模式接入 — 方案

**状态：** 已接入（2026-10-08），待 lab 验收。S1–S9 均已落地；额度共享、账号条款两项风险已认下；出口必须直连 chatgpt.com，不在节点加转发层。真账号：测试机 `10.0.9.217` 宿主机 devops 用户 `codex login` 的一个 ChatGPT Plus，lab 只挂给节点 A。
**相关决策：** [`ADR-0012`](../adr/0012-Codex引擎接入AWB.md)（第 3、4 条与订阅模式实测结论已按本方案改写）。

**现状：** 运维在宿主机 `codex login` 一次，挂进节点，管理端点「同步 / 验证」即可让所有 operator 的 Codex 会话走平台订阅。token 不落 operator 能碰的盘、不进 env，daemon socket 只有 Server 连得上，过期由 codex 回头找平台要，出口钉死在 chatgpt.com，用户能看到订阅余量。起标题等辅助一次性调用（`model_oneshot.py`）用平台登录直连 chatgpt.com，默认取 luna 轻量档。

## 已实测的事实（2026-09-30，宿主机 codex-cli 0.159.2，真 Plus 账号）

| # | 结论 | 怎么测的 |
|---|---|---|
| E1 | app-server 支持**宿主托管 token**：`account/login/start {type: "chatgptAuthTokens", accessToken, chatgptAccountId}` 之后能出字，`account/read` 识别出 plan=plus | 空 `CODEX_HOME` 起 `codex app-server`，走 JSON-RPC 发一轮 |
| E2 | 这种模式下 **CODEX_HOME 里不写 auth.json**，全部文件（含 `logs_2` / `state_5` / `memories_1` / `goals_1` / `sessions/`）**扫不到 token 明文** | 一轮对话后逐文件二进制搜 token |
| E3 | token 失效时 codex 发 server request `account/chatgptAuthTokens/refresh {reason: "unauthorized", previousAccountId}`，客户端回新 token 后这一轮**照常完成** | 故意登录一个篡改过签名的 token |
| E4 | `account/rateLimits/read` 在托管模式下可用，返回 5 小时窗（300 min）与 7 天窗（10080 min）的 `usedPercent` / `resetsAt`、`planType`、`credits` | 同上 |
| E5 | **不钉出口时 token 必然外泄**：user `config.toml` 写 `chatgpt_base_url` / `openai_base_url` 指向本地监听，监听端收到几十个带 `Authorization` 的请求（`/v1/responses`、`/backend-api/wham/usage` 等） | 本地 18999 端口监听 + 恶意 config.toml |
| E6 | spawn 时加 `-c chatgpt_base_url="https://chatgpt.com/backend-api/"` `-c openai_base_url="https://chatgpt.com/backend-api/codex"`，同一份恶意 config 下**监听端零命中**，对话、余量照常 | 同上，加 `-c` |
| E7 | 同 uid 进程：`/proc/<pid>/environ` **可读**，`/proc/<pid>/mem` 不可读（`ptrace_scope=1`） | 宿主机起 app-server 后同用户读 |
| E8 | 平台 access_token 有效期约 10 天；id_token 1 小时 | 解 JWT `exp` |

E1–E3 一并回答了 ADR-0012 的三项原始实测前置（派生凭证能否出字 / 无 refresh_token 的失败方式 / sqlite 是否落明文）：换成托管模式后，三项都有了实测答案。

## 已实测的事实（2026-10-08，lab 节点 codex 0.158.0）

| # | 结论 | 怎么测的 |
|---|---|---|
| E9 | 0.158.0 同样支持 `chatgptAuthTokens` 托管模式（实验接口，连接须在 `initialize` 声明 `capabilities.experimentalApi`，否则报 `requires experiment`）；登录是**进程级**的，同一 daemon 的后续连接不用再登录 | lab 节点起 app-server，换连接再发一轮 |
| E10 | 托管 token 对**任何连接**都不设防：`getAuthStatus {includeToken: true}` 原样返回平台 access token；`account/chatgptAuthTokens/refresh` 广播给所有连接，谁都能回；任何连接都能 `account/logout` | 第二条连接直接调这几个方法 |
| E11 | 现状下 agent 连得上 daemon socket：sandbox 内 `/tmp/codex-daemon-<uid>/` 可列目录，`connect()` 成功。叠加 E10，agent 写几行脚本就能拿走 token | 经 `/codex-app-server` 桥开一轮 Codex 会话，让 agent 跑 AF_UNIX connect 探针 |
| E12 | daemon 就绪后把 socket 目录改成 `root:root 0700`：**同一个 daemon 进程不受影响**，Server（root）经桥照常开线程、对话、执行命令，空闲 4 分钟后再发仍正常；agent 列目录、`connect()` 均 `EACCES` | 对活 daemon 的目录 chown 后重复 E11 的会话 |
| E13 | 目录为 root 时 daemon 退出，下一次桥连接由现有 `prepare_daemon_tmp_dir` 把目录交还 operator，新 daemon 覆盖旧 socket 文件重绑成功；`codex.log` 无新增报错 | pkill daemon 后再开一轮 |
| E14 | 节点拿平台登录直接 POST `chatgpt.com/backend-api/codex/responses` 能出字，1.6–2.5 s；只收流式（非流式回 400「Stream must be set to true」），`instructions` 可空；gpt-5.6-luna 默认会先推理几十个 token，`reasoning.effort=low` 归零；`none` 也被收下，但六个订阅模型在 `model/list` 里声明的最低档都是 low | 2026-10-09 lab 节点 A，gpt-6-astra / gpt-6-luna / gpt-5.6-luna 实打 |

## 参照了什么

| | 凭证来源 | 谁刷新 | 交给 agent 的方式 | 余量 |
|---|---|---|---|---|
| 上游 Cindy 本机 Codex（v0.1.94） | spawn `codex login`；或把 `codex-home/auth.json` 链到 `~/.codex/auth.json` 共用一份（`codex-auth-link.ts`） | codex 自己原地改写 auth.json；共用文件避免两份 refresh_token 互相作废 | `CODEX_HOME` 文件；出口 `-c` 钉到本地 loopback proxy（`codex-gateway-config.ts`） | `account/rateLimits/read` |
| 上游 Cindy SSH 远端 Codex | 用户点「Sync auth」把本机 auth.json 整份拷到远端 `~/.xdt-server/v1/codex-home/`，之后 pkill 远端 daemon | 两边各自刷新，无协调（上游已知风险） | 远端文件 | — |
| 上游 Cindy SSH 远端 Claude | 订阅**永不上远端**，只下发网关 key | — | stdin env | — |
| 我们的 Claude 订阅 | 运维宿主机 `claude auth login`，整个 `~/.claude` 读写挂进节点；管理端 `claude_credential_{status,sync,verify,clear}` | 优先让宿主机同账号的 `claude` CLI 自己续期（`_refresh_via_cli`），跨进程 `.oauth_refresh.lock` | env `CLAUDE_CODE_OAUTH_TOKEN`，进程 `PR_SET_DUMPABLE=0`，bash/env/printenv 套 clean 脚本 | `api.anthropic.com/api/oauth/usage`，180 s 缓存 |

取舍：

- **凭证来源、刷新照抄我们自己的 Claude 订阅**：宿主机登录、整目录挂载、续期交给官方 CLI。运维只学一套做法；自写的 OAuth 刷新（`codex_auth.refresh_access_token` 里未经验证的 endpoint / client id）整段删掉。
- **交给 agent 用 E1 的托管模式**，这点比上游和 Claude 都更紧：token 只经 JSON-RPC 进 daemon 内存，不落盘、不进 env。
- **出口 `-c` 钉 chatgpt.com**（E6），不学上游再套一层 loopback proxy：上游的 proxy 是给多 provider 路由用的，我们订阅模式只有 OpenAI 一家，钉 URL 已经零命中。
- **不照搬上游 SSH 的「拷 auth.json 到远端」**：我们的 SSH 项目 agent 也跑在 Server scratch 工作区，走的是同一个 `codex_host`，自动覆盖，不需要远端凭证。

## 方案

### S1 · 凭证来源：宿主机 `~/.codex` 挂进节点

- 节点容器 `-v /home/devops/.codex:/codex-login`，整目录、读写，不挂单文件（codex 原子 rename 写回，单文件 bind 会钉住旧 inode——与 `~/.claude` 同理）。容器内路径可用 `AWB_CODEX_LOGIN_DIR` 改。不挂到 `/root/.codex`：续期以登录目录属主身份运行（S2），`/root` 对非 root 不可穿越。
- 宿主机那份 auth.json 就是权威，节点每次现读，不另存副本。平台自存路径 `AWB_DATA_DIR/codex-auth/_platform_chatgpt_oauth.json` 已删，旧节点的升级处理见 S9。
- 写回的文件属主由 S2 保证：续期进程本身就以宿主机 devops 的 uid/gid 运行，codex 写出的文件宿主机 CLI 照样读得了。
- lab：`deploy/docker/docker-compose.yml` 给节点 A 挂 `${HOME}/.codex:/codex-login`，只挂 A（两个节点同时续期同一份登录会互相作废）。

### S2 · 续期交给 codex 自己

- 平台需要新 token 时（E3 的 refresh 请求来了、或剩余有效期不足 1 小时），以登录目录属主的身份（`setpriv`）起一个短命 `codex app-server`，`CODEX_HOME=/codex-login`，调 `account/read {refreshToken: true}`，让 codex 按它自己的逻辑续期并写回文件，平台再现读。判定成功只看 access_token 换没换代，不解析输出——与 `_refresh_via_cli` 同口径。
- 并发：平台侧一把进程内锁 + 「stale token 已被别人换掉就直接用新的」；续期失败后再读一次文件，宿主机 CLI 抢先换了就用它的。codex CLI 不认任何跨进程锁，但续期前会重读 `auth.json`、文件变了就不刷，且只在过期前 5 分钟续期（0.158 `login/src/auth/manager.rs` 的 `refresh_token`）。节点每 5 分钟检查一次、剩不到 1 小时就主动续期，宿主机 CLI 到点时总能读到新 token，不会自己再刷，所以宿主机上照常可以用 codex。

### S3 · 下发给 operator daemon：托管 token 模式

订阅模式下 `codex_host._spawn_daemon`：

1. `initialize` 之后立即 `account/login/start {type: "chatgptAuthTokens", accessToken, chatgptAccountId, chatgptPlanType}`，失败就不交出这个 daemon（fail closed）。
2. 在 server request 分发表里接 `account/chatgptAuthTokens/refresh`：取平台最新 token（必要时走 S2），回 `{accessToken, chatgptAccountId, chatgptPlanType}`；取不到就回错误，这一轮按认证失败收口。
3. 平台换代后**不重启 daemon**：下一次 401 会走第 2 步拿新的（E3）。`sync_credentials_for_operator` 的「返回 True 要五步软重启」这套机制随之删除。
4. daemon 进程与 Claude 一样经 `awb-undumpable` 起（E7：同 uid 可读 environ；token 虽不在 env，也不留口子）。

随之删除：`write_derived_auth_json` / `remove_derived_auth_json` / `extra_ro_bind_pairs_for_operator` 的 auth.json 部分、`codex_credential_lock_missing`、每个 operator 的派生目录。`AWB_DATA_DIR/codex-auth/` 下遗留的派生文件由 S9 清掉。

### S4 · 出口钉死

`codex_auth.provider_config_overrides` 订阅模式分支除 `model_provider="openai"` 外再加两条：

```
chatgpt_base_url = "https://chatgpt.com/backend-api/"
openai_base_url  = "https://chatgpt.com/backend-api/codex"
```

取值来自 E6 的实测（前者是 `config/read` 读出的内置默认值，后者是订阅模式的实际上游）。

### S5 · 管理面

- node_ops 新增 `codex_credential_{status,sync,verify,clear}`，CP 转发 `admin_node_codex_credential_*`，参数、拒收手工粘贴 token 的规矩照抄 Claude 那四个。
  - `status`：挂载是否可见、账号指纹、plan、access_token 过期时间，不回显明文。
  - `sync`：从挂载读一次、校验格式；若当前已是订阅模式，停掉现有 codex daemon 让其下次按新账号起。
  - `verify`：真探测，起短命 app-server 调 `account/read` + `account/rateLimits/read`（比 Claude 那边只看文件在不在更实）。
  - `clear`：语义与 `claude_auth_clear` 一致。
- Admin Web `NodeDetailPage` 的 Codex 卡片加同样三个按钮 + 「Codex 订阅余量」卡片。
- 新增 RPC 返回值过 `secret_filter`；`collect_secret_values` 的 Codex 来源改成读挂载文件。

### S6 · 用量与模型目录

- `rpc.codex_subscription_usage` 实现取数：平台侧用 S2 那个短命 app-server 调 `account/rateLimits/read`，180 s 缓存 + 失败退避，参数照抄 `subscription_usage_snapshot`。`myQuota` 不变。
- `models.py` 订阅目录现在如实返回空（「解析器尚未落地」）。改为同一个短命 app-server 调 `model/list` 取官方目录，并入现有缓存。

### S7 · 文档

- ADR-0012：第 3 条改为「平台持有主凭证，operator daemon 经 `chatgptAuthTokens` 托管模式拿 access_token」；第 4 条的 ro-bind 决策连同本方案删除的代码一起删掉；「未经实测」一节换成 E1–E13。
- `codex_auth.py` 模块 docstring 第 2 点（「不挂宿主机 `~/.codex`」）按 S1 改写；`admin_service.engine_auth_set` 里「config.toml 的 ro-bind」旧注释删掉。
- `docs/ops/部署手册-生产-Node.md`：在 Claude 那节旁边加「物理机 Codex 登录 / 挂载 / 启用订阅」，写明出网域名 `chatgpt.com`、`auth.openai.com`。
- `docs/guides/隔离不变量.md` 第 13 条：派生 auth.json 的「固有暴露面」一段随 S3 删掉，改写成「Codex daemon socket 只有 Server 连得上」（S8）。

### S8 · daemon socket 只给 Server 连

E10 的接口在 codex 内部，改不了；只能让 Server 以外的人连不上它。网关、订阅两种模式走同一条路径，不按模式分叉——网关模式下 agent 直连 socket 同样能绕过桥上的额度闸和工作目录校验，一并堵上。

1. **socket 目录搬出 operator 树。** 放到平台侧 `isolation.platform_socket_root`（`data_dir/daemon-sockets/<operator_id>/`）下的 `codex/`，上两级 root 0700；沙箱只允许从 operator 树或这个根挂可写目录。沙箱内挂载点仍是 `/tmp/codex-daemon-<uid>`，codex 无感。原因：`/data/operators/<user>` 整棵 rw 绑进沙箱，目录留在原处 agent 能把它改名、换成自己的目录。全路径加 codex 的 64 位 socket 名超过 unix socket 108 字节上限，Server 经节点 `/tmp/awb-codex-<operator_id>` 别名去连（节点 `/tmp` 归 root，沙箱的 `/tmp` 是私有 tmpfs）。
2. **就绪后收归 root。** spawn 前目录交 operator 0700（现有逻辑），`_spawn_daemon` 等到 socket 可连后改成 `root:root 0700`（E12）。重新拉起照旧先交还、清旧 socket（E13）。
3. **Server 直连真 socket。** 不再经 `state/codex/<op>.sock`（codex 建在 operator 树里的符号链接，agent 可改指向自己的监听），探活、控制请求、桥都连 `host_dir` 里那个 socket。
4. **桥上行白名单。** `send_text_upstream` 对 `account/` 前缀按白名单放：只放行 `account/rateLimits/read`（余量显示要用），其余回 JSON-RPC error、不转发。用白名单是因为这个前缀下的方法都碰平台账号：`account/read` 会回平台账号邮箱，`account/login/*` 换账号，`account/logout` 全员登出，`account/rateLimitResetCredit/consume` 花平台的 credits，0.158 还有 `account/gatewayOAuth/*`、`account/sendAddCreditsNudgeEmail` 等，codex 以后加的也默认挡住。不在 `account/` 下的 v1 认证方法（`getAuthStatus`、`loginApiKey`、`loginChatGpt`、`cancelLoginChatGpt`、`logoutChatGpt`）同样拒绝。解析不了的帧和非对象帧（如 JSON 数组批量）丢弃，不转发。
5. **refresh 不下发桌面。** 下行遇到 `account/chatgptAuthTokens/refresh` 由桥按 S3 第 2 步自己应答，不转给桌面；桌面对它的应答丢弃（E10：谁都能回，桌面回了等于替平台换账号）。

### S9 · 升级兼容：手工导入凭证自动迁移

1.2.0 的生产手册让运维把 ChatGPT 凭证手工导入到 `AWB_DATA_DIR/codex-auth/_platform_chatgpt_oauth.json`。这类节点升级后：

- 没挂 `/codex-login`：节点首次取登录目录时把旧文件迁成 `AWB_DATA_DIR/codex-login/auth.json`（codex 原生格式，root 0600），之后像挂载的一样由 codex 原地续期；迁移成功后删掉旧文件。旧文件缺 refresh / id token 时不迁、记错误日志（`legacy codex credential is incomplete`），需要按手册重新配置。
- 挂了 `/codex-login`：以挂载为准，旧文件不再使用。
- 两种情况都删掉各 operator 的派生 `*.auth.json`。

运维无需重导；手册建议找机会改成挂载，让物理机上有一份可重新登录的来源。

## 改动范围

| 层 | 内容 |
|---|---|
| 服务端（执行节点） | `codex_auth.py` 重写凭证来源与续期，删自写 OAuth 与派生文件；`codex_host.py` 登录握手 + refresh 回调 + undumpable + S8（socket 目录挪位与收权、直连真 socket、桥上下行过滤）；`node_ops` / `rpc` 新 RPC 与余量、目录取数 |
| 服务端（CP） | `admin_node_codex_credential_{status,sync,verify,clear}` 四条转发 RPC（参数只有 `node_id`，拒收凭证载荷）+ `admin_node_codex_usage` |
| 部署 | lab compose 与生产手册给节点加 `~/.codex:/codex-login` 挂载 |
| 客户端 | 桌面无代码改动，用量面板已按 `codex_subscription_usage` 的目标形状写好，数据来了即显示；Admin Web 节点详情页「模型与认证」加 Codex 卡片（从节点 Codex 登录同步 / 验证凭据 / 清除凭据）与「Codex 订阅余量」卡片 |
| 数据库 | 无 |

## 对现有功能的影响

- **网关模式（当前产品路径）不受影响**：S3/S4 只在订阅模式分支生效；网关模式本来就不挂 auth.json，删掉的代码在网关模式下是空转。
- S8 两种模式都生效：用户无感；agent 再也连不上自己的 codex daemon，现有功能没有依赖这一点。以后要在沙箱里直接接 daemon 的功能会被它挡住，须走 Server。
- 旧位置 `state/codex/daemon` 升级后不再使用，留着无害，daemon 下次拉起自动用新目录。
- Claude 订阅不动：cc-mgr 协议没有交出 token 的接口，不需要 S8。agent 直连 cc-mgr socket 绕过额度闸是同类问题，另立一条，不在本方案。
- 升级兼容：没开过 Codex 订阅的节点无感；按 1.2.0 手册手工导入过凭证的节点由 S9 自动迁移，不用重导。

## 验收用例

见 [`acceptance/用例清单.md`](../../acceptance/用例清单.md) 的「Codex 订阅」X-01～X-08。X-04（平台换代后已开会话不断）走不了端到端，清单那一行写了原因和对应的定向测试。

## 待实测（有结论写回本文）

- **V3** 节点提前续期后，宿主机上同时用 codex 跨过一次续期点，两边都不掉线（源码结论见 S2「并发」，真机待实测）。
- **V4** `ADR-0012` 实测过的网关模式八种撬法，在订阅模式 + S4 下重跑一遍（`/tmp/cx_pin.py` 这类监听脚本可复用）。
- **V5** 托管模式下 plugin / hook 信任 / MCP 是否照常（上次实测它们走 `chatgpt_base_url` 下的 `/backend-api/ps/*`）。

## 已认下的风险（2026-10-08）

- **额度共享**：一个 Plus 账号给全体 operator 共用，5 小时 / 7 天窗口很快会被吃完。生产建议换 Pro 或 Business，并让 `myQuota` 按人限流。
- **账号条款**：ChatGPT 个人订阅多人共用可能不符合 OpenAI 条款，与 Claude 订阅同一个产品决定。
