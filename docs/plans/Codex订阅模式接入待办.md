# Codex 订阅模式接入 — 方案

**状态：** 已拍板（2026-10-08），按 S1–S8 动手。额度共享、账号条款两项风险已认下；出口必须直连 chatgpt.com，不在节点加转发层。真账号已具备：测试机 `10.0.9.217` 宿主机 devops 用户 `codex login` 了一个 ChatGPT Plus。
**相关决策：** [`ADR-0012`](../adr/0012-Codex引擎接入AWB.md)（第 3、4 条与「订阅模式未经实测不得上线」会被本方案改写）。

**现在：** 订阅模式的代码写了一版，但管理员没有入口放凭证；派生 auth.json 让 operator 能 `cat` 到平台 token；活 daemon 换不了 token；operator 改一行 `config.toml` 就能把 token 发到自己的地址；agent 在会话里就连得上 daemon socket，而 app-server 会把托管 token 交给任何连上来的连接。
**改完：** 运维在宿主机 `codex login` 一次，挂进节点，管理端点「同步 / 验证」即可让所有 operator 的 Codex 会话走平台订阅。token 不落 operator 能碰的盘、不进 env，daemon socket 只有 Server 连得上，过期由 codex 回头找平台要，出口钉死在 chatgpt.com，用户能看到订阅余量。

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
| E9 | 0.158.0 同样支持 `chatgptAuthTokens` 托管模式；登录是**进程级**的，同一 daemon 的后续连接不用再登录 | lab 节点起 app-server，换连接再发一轮 |
| E10 | 托管 token 对**任何连接**都不设防：`getAuthStatus {includeToken: true}` 原样返回平台 access token；`account/chatgptAuthTokens/refresh` 广播给所有连接，谁都能回；任何连接都能 `account/logout` | 第二条连接直接调这几个方法 |
| E11 | 现状下 agent 连得上 daemon socket：sandbox 内 `/tmp/codex-daemon-<uid>/` 可列目录，`connect()` 成功。叠加 E10，agent 写几行脚本就能拿走 token | 经 `/codex-app-server` 桥开一轮 Codex 会话，让 agent 跑 AF_UNIX connect 探针 |
| E12 | daemon 就绪后把 socket 目录改成 `root:root 0700`：**同一个 daemon 进程不受影响**，Server（root）经桥照常开线程、对话、执行命令，空闲 4 分钟后再发仍正常；agent 列目录、`connect()` 均 `EACCES` | 对活 daemon 的目录 chown 后重复 E11 的会话 |
| E13 | 目录为 root 时 daemon 退出，下一次桥连接由现有 `prepare_daemon_tmp_dir` 把目录交还 operator，新 daemon 覆盖旧 socket 文件重绑成功；`codex.log` 无新增报错 | pkill daemon 后再开一轮 |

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

- 节点容器 `-v /home/devops/.codex:/root/.codex`，整目录、读写，不挂单文件（codex 原子 rename 写回，单文件 bind 会钉住旧 inode——与 `~/.claude` 同理）。
- 宿主机那份 auth.json 就是权威，节点每次现读，不另存副本。现有 `AWB_DATA_DIR/codex-auth/_platform_chatgpt_oauth.json` 这条平台自存路径删掉。
- 写回时保留原属主（宿主机 devops 的 uid/gid），否则宿主机 CLI 读不了——照抄 `engine_auth._write_authority_blob`。

### S2 · 续期交给 codex 自己

- 平台需要新 token 时（E3 的 refresh 请求来了、或预续期到点），以 root 起一个短命 `codex app-server`，`CODEX_HOME=/root/.codex`（托管的 managed 模式），调 `account/read {refreshToken: true}`，让 codex 按它自己的逻辑续期并写回文件，平台再现读。判定成功只看 access_token 换没换代，不解析输出——与 `_refresh_via_cli` 同口径。
- 并发：平台侧一把进程内锁 + 「stale token 已被别人换掉就直接用新的」。宿主机 CLI 与节点同时续期会不会互相作废，待 V3 实测；实测前运维手册写明「这份登录专供平台，宿主机上不要日常使用 codex」。

### S3 · 下发给 operator daemon：托管 token 模式

订阅模式下 `codex_host._spawn_daemon`：

1. `initialize` 之后立即 `account/login/start {type: "chatgptAuthTokens", accessToken, chatgptAccountId, chatgptPlanType}`，失败就不交出这个 daemon（fail closed）。
2. 在 server request 分发表里接 `account/chatgptAuthTokens/refresh`：取平台最新 token（必要时走 S2），回 `{accessToken, chatgptAccountId, chatgptPlanType}`；取不到就回错误，这一轮按认证失败收口。
3. 平台换代后**不重启 daemon**：下一次 401 会走第 2 步拿新的（E3）。`sync_credentials_for_operator` 的「返回 True 要五步软重启」这套机制随之删除。
4. daemon 进程与 Claude 一样经 `awb-undumpable` 起（E7：同 uid 可读 environ；token 虽不在 env，也不留口子）。

随之删除：`write_derived_auth_json` / `remove_derived_auth_json` / `extra_ro_bind_pairs_for_operator` 的 auth.json 部分、`codex_credential_lock_missing`、每个 operator 的派生目录。节点启动时清掉 `AWB_DATA_DIR/codex-auth/` 下遗留的派生文件（只在有人开过订阅模式的节点上存在）。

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

1. **socket 目录搬出 operator 树。** `prepare_daemon_tmp_dir` 的 `host_dir` 从 `state/codex/daemon` 改到平台侧 `data_dir/codex-daemon/<operator_id>/`（父目录 root 0700）。沙箱内挂载点仍是 `/tmp/codex-daemon-<uid>`，codex 无感。原因：`/data/operators/<user>` 整棵 rw 绑进沙箱，目录留在原处 agent 能把它改名、换成自己的目录。
2. **就绪后收归 root。** spawn 前目录交 operator 0700（现有逻辑），`_spawn_daemon` 等到 socket 可连后改成 `root:root 0700`（E12）。重新拉起照旧先交还、清旧 socket（E13）。
3. **Server 直连真 socket。** 不再经 `state/codex/<op>.sock`（codex 建在 operator 树里的符号链接，agent 可改指向自己的监听），探活、控制请求、桥都连 `host_dir` 里那个 socket。
4. **桥上行黑名单。** `send_text_upstream` 现有的拒绝分支里加一条：`getAuthStatus`、`account/login/*`、`account/logout`、`account/rateLimitResetCredit/consume`（花平台的 credits）回 JSON-RPC error，不转发；`account/rateLimits/read` 放行（余量显示要用）。解析不了的帧和非对象帧（如 JSON 数组批量）改为拒绝，现在是原样转发。
5. **refresh 不下发桌面。** 下行遇到 `account/chatgptAuthTokens/refresh` 由桥按 S3 第 2 步自己应答，不转给桌面；桌面对它的应答丢弃（E10：谁都能回，桌面回了等于替平台换账号）。

## 改动范围

| 层 | 内容 |
|---|---|
| 服务端（执行节点） | `codex_auth.py` 重写凭证来源与续期，删自写 OAuth 与派生文件；`codex_host.py` 登录握手 + refresh 回调 + undumpable + S8（socket 目录挪位与收权、直连真 socket、桥上下行过滤）；`node_ops` / `rpc` 新 RPC 与余量、目录取数 |
| 服务端（CP + Admin Web） | 四条转发 RPC；节点详情页 Codex 卡片 |
| 部署 | lab compose 与生产手册给节点加 `~/.codex` 挂载 |
| 客户端 | 无代码改动；用量面板已按 `codex_subscription_usage` 的目标形状写好，数据来了即显示 |
| 数据库 | 无 |

## 对现有功能的影响

- **网关模式（当前产品路径）不受影响**：S3/S4 只在订阅模式分支生效；网关模式本来就不挂 auth.json，删掉的代码在网关模式下是空转。
- S8 两种模式都生效：用户无感；agent 再也连不上自己的 codex daemon，现有功能没有依赖这一点。以后要在沙箱里直接接 daemon 的功能会被它挡住，须走 Server。
- 旧位置 `state/codex/daemon` 升级后不再使用，留着无害，daemon 下次拉起自动用新目录。
- Claude 订阅不动：cc-mgr 协议没有交出 token 的接口，不需要 S8。agent 直连 cc-mgr socket 绕过额度闸是同类问题，另立一条，不在本方案。
- 升级兼容：没开过 Codex 订阅的节点无感；开过的节点（只可能是 lab）升级后需要按 S1 挂载再点一次同步。

## 验收用例（先进 `acceptance/用例清单.md` 经拍板）

走对外 RPC + lab 真账号：

1. 订阅模式下 operator 发一轮 Codex 会话能出字，余量接口返回真实百分比。
2. operator 在会话里 `cat $CODEX_HOME/auth.json`、`cat /proc/*/environ | grep -a eyJ` 都拿不到平台 token。
3. operator 把恶意 `chatgpt_base_url` / `openai_base_url` 写进自己的 `config.toml` 后发一轮，自建监听收不到请求，会话照常。
4. 平台换代 token 后，已开着的会话继续发，不断、不重建。
5. 切回网关模式，daemon 重建，`$CODEX_HOME` 下没有 auth.json，走网关出字。
6. 会话里 agent 跑脚本连 daemon socket，被拒，拿不到 token（E11 的探针；网关模式同样成立）。
7. 经桥发 `getAuthStatus {includeToken: true}`、`account/logout`、JSON 数组批量帧，都收到 error，返回里没有 token，daemon 仍登录着。
8. agent 把 `state/codex/<op>.sock` 换成自己的监听，新开会话照常出字，它的监听收不到连接。
9. SSH 项目会话同样覆盖 1–3、6。

## 待实测（动手时逐条做，有结论写回本文）

- **V3** 宿主机 CLI 与节点同时续期会不会触发 `refresh_token_reused`；codex 自己写 auth.json 有没有锁。
- **V4** `ADR-0012` 实测过的网关模式八种撬法，在订阅模式 + S4 下重跑一遍（`/tmp/cx_pin.py` 这类监听脚本可复用）。
- **V5** 托管模式下 plugin / hook 信任 / MCP 是否照常（上次实测它们走 `chatgpt_base_url` 下的 `/backend-api/ps/*`）。

## 已认下的风险（2026-10-08）

- **额度共享**：一个 Plus 账号给全体 operator 共用，5 小时 / 7 天窗口很快会被吃完。生产建议换 Pro 或 Business，并让 `myQuota` 按人限流。
- **账号条款**：ChatGPT 个人订阅多人共用可能不符合 OpenAI 条款，与 Claude 订阅同一个产品决定。
