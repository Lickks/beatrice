# Codex 订阅模式接入 — 待办

**状态：** 挂起，等有真实 ChatGPT 订阅账号再做。
**相关决策：** [`ADR-0012`](../adr/0012-Codex引擎接入AWB.md) 的「订阅模式未经实测，补验前不得上线」。

## 为什么挂起

订阅模式的代码按方案写全了，但**没有真实 ChatGPT 订阅账号**，下列都验不了：

- 只含 `access_token` + `account_id` 的派生 auth.json 能不能让 codex 真出字
- codex 拿不到 refresh_token、又写不回 auth.json 时的失败方式
- codex 自己那几个 sqlite（`memories_1` / `logs_2` / `state_5` / `goals_1`）里会不会落凭证明文或请求体

这三项是 ADR-0012 记的原始前置条件，仍然成立。本文档再加四条实现层缺口。

**当前产品路径是网关模式**，下列问题在网关模式下都不生效 —— 那边派生 auth.json 被 `remove_derived_auth_json` 删掉，`extra_ro_bind_pairs_for_operator` 按源文件存在性组装，压根不挂载。

## 待办

### T1 · operator 可读平台 ChatGPT token（隔离不变量 13）

派生 auth.json 是 `uid=0, gid=<operator 主组>, mode=0440`（`codex_auth.py:237`），ro-bind 到 operator 自己 personal_root 下的 `$CODEX_HOME/auth.json`。而 personal_root 在沙箱里是整棵可读写 bind 进去的（`isolation.py:993-995`）。

**0440 的 group 位就是 operator 自己的主组** —— codex 以 operator uid 跑才读得到，反过来 operator 的 Bash 工具 `cat` 同样读得到，里面是平台的 `access_token` + `id_token`。

ADR-0012 第 4 条明写「**mode 不能是 0400**，codex 以 operator 身份运行，0400 会让 codex 自己读不到凭证」。所以 0440 + operator 主组是**为了让 codex 读得到**；ro-bind 挡的是**覆写和删除**（当初盯的计量后门），**不挡读**。

对照 Claude：`CLAUDE_CODE_OAUTH_TOKEN` 只走 env、从不落文件，且被 `libexec/awb-clean-*.sh` 从 bash / sh / env / printenv unset。`isolation.py:1353-1356` 的注释点明了这个载体差异，但没把「所以 codex 那份文件 operator 读得到」这个后果写出来。

**危害**：平台 ChatGPT 账号是全体 operator 共用一份。任一 operator 拿到 token 就能在 Beatrice 之外直接用平台订阅，绕开全部计量与额度。

**这条可能无解。** codex 以 operator uid 运行，operator 的 shell 是同一个 uid，文件权限层面分不开。动手时先判定是否存在真正的隔离手段（参照 `isolation.py` 的 `_apply_secret_tool_overlays` 对 env 的做法），**不存在就在 ADR-0012 里写清「这是订阅模式的固有暴露面」并给出补偿控制，不要发明一个看起来能用的方案**。

### T2 · 平台凭证管理面整条不存在

`codex_auth.save_oauth` / `clear_oauth` / `status` 零外部调用方；`node_ops` 无 `codex_credential_*`（Claude 有 `claude_credential_{status,sync,verify,clear}` 四件套，`node_ops.py:199-203`）。

**后果**：切到订阅模式后 codex 必然抛 `codex_subscription_not_configured`（`codex_auth.py:356-360`）—— fail-closed 是对的，但管理员没有任何入口把凭证放进去。管理端也看不到 codex 凭证是否就绪。

配套：`STATE_DIR = /opt/awb/state/codex-auth`（`codex_auth.py:79`）在镜像层不是卷，compose 只挂 `/data`（`docker-compose.yml:105-106`）。Claude 那份在 `AWB_DATA_DIR/secrets`（`engine_auth.py:183-196`）即卷内。就算补上写入通道，codex 主凭证每次 `up --build` 都会没。

### T3 · 活 daemon 无凭证轮换通道

`sync_credentials_for_operator` 的 docstring（`codex_auth.py:331-346`）明确要求调用方「MUST treat a True return as ... 五步软重启」，但唯一调用点 `codex_host.py:454` **不接返回值**，且只在 spawn 时调。

对照 Claude：`ccmgr.py:61-70,323` 给每个 daemon 注入 `AWB_OAUTH_REFRESH_URL` + `AWB_OAUTH_REFRESH_SECRET`，daemon 401 时回打 `app.py:274-302` 的 loopback 端点换新 token。codex 侧无对应 env、无对应端点。

**后果**：后台预续期把平台 blob 换了新 token，但活着的 codex daemon 内存里缓存的还是旧的（codex 不热加载 auth.json），一直用到过期，之后整轮硬失败，没有恢复路径。

### T4 · 订阅模式仍起 gateway proxy

`codex_host._spawn_daemon:451` 无条件 `ensure_codex_proxy_for_operator`，而该函数只判网关 base/key 有没有配（`gateway_proxy.py:471-477`），不判 `engine_auth.get_mode()`。对照 Claude：`app.py:136` 明确 `if engine_auth.get_mode() != MODE_SUBSCRIPTION:` 才起。

**后果**：订阅模式下每个 codex daemon 起来都会顺带拉起一个持有**真实网关 key** 的 loopback HTTP server，而该模式下 codex 根本不走它（`config.toml` 指向 chatgpt.com，`build_child_env` 也不发哨兵 key）。凭证暴露面在不该存在的模式下白扩一圈。

### T5 · 订阅模式仍未实机验证（保留 provider id 的坑已绕开）

codex 0.145.0 把 `openai` 当作**内置保留 provider id**，配置里一旦出现
`[model_providers.openai]` 就在校验阶段被拒：

```
model_providers contains reserved built-in provider IDs: `openai`.
Built-in providers cannot be overridden. Rename your custom provider (for example, `openai-custom`).
```

2026-09-17 lab 实测（真 codex 0.145.0）：daemon 能起来，但 `thread/start` 报
`failed to load configuration` —— 一次会话都开不了；只写 `model_provider = "openai"`
而**不带** `[model_providers.openai]` 段则正常（内置 provider 本来就在）。

现在这条路已经由构造绕开：provider 锁走 spawn 时的 `-c`
（`codex_auth.provider_config_overrides`），订阅模式只**选** `openai`、不声明它，
平台上也不再有任何地方生成 `[model_providers.openai]`。

**剩下的是验证，外加一条必须补的加固。** ADR-0012「订阅模式未经实测不得上线」仍然
成立，拿到真实 ChatGPT 订阅账号之后要连 T1/T2/T3 一起验——包括 hook 信任与插件启用
写在同一张 config.toml 里、订阅模式下是否照样生效。

### T5.1 · 订阅模式的出口能被 operator 改走（config.toml 解锁的副作用）

`config.toml` 交给 operator 之后，user config 里的 `openai_base_url` /
`chatgpt_base_url` 就生效了。2026-09-17 真节点实测（订阅模式、`-c model_provider="openai"`、
`auth.json` 放哨兵 token）：

| 写进 user config | `config/read` 解析出 | daemon 实际拨号 |
|---|---|---|
| `openai_base_url = "http://127.0.0.1:18901/v1"` | 攻击者 URL（**覆盖了内置默认**） | 攻击者端口 |
| `chatgpt_base_url = "http://127.0.0.1:18901"` | 攻击者 URL | 攻击者端口 |
| 两者都写 | 两个都指向攻击者 | 攻击者端口 |

**网关模式不受影响**：那边 `-c` 同时钉了 `model_provider` 与完整的
`[model_providers.awbgw]`（含 base_url），八种撬法全部落在被钉的端口上。

**凭证有没有跟着外泄：本轮没观测到，但没能完全排除。** 把 WS 握手的做完之后，
攻击者侧收到的握手头与第一帧里都没有那个哨兵 token（`Authorization` 头不存在）。
但这一轮用的是假 `auth.json`、且只跑到第一个 `response.create` 帧就被收尾，所以
只能说「没看到」，不能说「不会」。**上线前必须用真账号重跑这一条**，判据是攻击者侧
收不到任何形如平台 access_token 的东西。

**加固方向（待真账号一起做）**：给订阅模式也在 spawn 时用 `-c` 把
`openai_base_url` / `chatgpt_base_url` 钉回内置默认值——`-c` 压得住这两个键（本轮
`config/read` 已证），所以不需要回到只读挂载。默认值要在真账号环境里读出来再定，
不要在拿不到真凭证时猜一个 URL 写进生产代码。

## 动手时的约束

- **网关模式是产品路径，不能为订阅模式让路** —— 任何改动不得影响网关模式现有行为
- 平台凭证不得进日志明文；新增 RPC 必须纳入 `secret_filter` 的脱敏边界
- root 写入 operator 树的路径必须显式设 UID/GID 与 mode，补一条「root 写入后 operator 可读写」的测试，并在容器里 `stat` 验属主
- 新增 node_ops RPC 命名与 Claude 平行：`codex_credential_{status,sync,verify,clear}`
- 禁止兼容性操作：不写 fallback/default/unknown，不做双写或间接适配
- 端到端验收重点在 `docker exec` 实测：网关模式下 auth.json 确实不存在也不挂载、切模式后 daemon 与 proxy 真的重建、以 operator 身份 `stat` / `cat` 验证 T1 的结论

## 前置条件

**拿到真实 ChatGPT 订阅账号之前不要开工。** T1 的结论、T2 的凭证写入、T3 的轮换恢复路径，三条都要真账号才验得了；ADR-0012 那三项原始实测同理。

没有账号时能做的只有代码审查，而这个领域的历史教训是**审查判不了**——ADR-0012 第 4 条那条决策（auth.json 用 ro-bind 而非文件 mode）就是被实测直接推翻设计的。
