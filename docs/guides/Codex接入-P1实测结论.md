# Codex 接入 · P1 地基实测结论

> 实测时间 2026-09-04，环境：本机 lab 执行节点容器 `beatrice-node-a`（Debian 12 / x86_64 / glibc 2.36 / bwrap 0.8.0）。
> codex 版本 `0.145.0`，产物 `codex-x86_64-unknown-linux-musl.tar.gz`，sha256 与 `client/tools/codex/latest.json` 记录**精确一致**。
> 所有命令以 operator `marcus`（uid 30003）身份、在 `build_bwrap_command` 构造的真实沙箱内执行。

## 判定汇总

| 闸 | 内容 | 判定 |
|---|---|---|
| **G1** | 网关支持 codex 走的 Responses API | **通过** |
| **G2** | codex standalone 在 bwrap 内以 operator 身份起得来 | **通过** |

两闸均通过，可进 Phase 1。

---

## G1 · 网关支持 Responses API

lab 网关是 New API（`ANTHROPIC_BASE_URL` 指向的实例）。

| 请求 | 结果 |
|---|---|
| `POST /v1/responses` + `gpt-5.4` | **HTTP 200**，返回标准 Responses 对象：`{"object":"response","status":"completed","output":[{...,"content":[{"type":"output_text","text":"OK"}]}],"usage":{...}}` |
| `POST /v1/responses` + `gpt-5`（目录里没有这个名字） | HTTP 503 `model_not_found` —— **结构化网关错误，不是 404**，说明端点存在且已路由 |
| `POST /responses`（少一层 `/v1`） | HTTP 200 但返回管理台 SPA 的 HTML —— 说明正确路径是 `/v1/responses` |
| `POST /v1/messages` + `claude-sonnet-4-5-20250929` | HTTP 503 `model_not_found`（该模型未在网关开通，与本闸无关） |

**结论**：网关的 OpenAI 兼容入口在 `{base}/v1/responses`，能应答 codex 的 wire protocol。

网关模型目录共 8 项，其中 OpenAI 系包括 `gpt-5.4` / `gpt-5.5` / `gpt-5.3-codex-spark` 等。
`gpt-5.3-codex-spark` 单独打时 40 秒超时无响应（该 channel 当前不可用），**是模型通道问题，不是端点问题**——
`gpt-5.4` 同一端点 200。C 组做 catalog engine 维度时按实际目录取值，不要写死 `gpt-5`。

### 端到端：网关模式真出字

沙箱内、operator 身份、`config.toml` 用 `wire_api = "responses"` + `env_key = "XDT_CODEX_API_KEY"`：

```
OpenAI Codex v0.145.0
model: gpt-5.4   provider: awbgw   approval: never   sandbox: danger-full-access
codex
BEATRICE-CODEX-OK
tokens used 8,977
```

**网关模式整条链路已验证可出字**，凭证走哨兵 env、真 key 不进子进程环境的形态成立。

---

## G2 · 沙箱可执行

| 检查 | 结果 |
|---|---|
| 二进制形态 | **statically linked**（musl）。沙箱只需 ro-bind `/opt/awb/codex` 一处，**不必挂动态链接库** |
| 不加 ro-bind 时在沙箱内 exec | `FileNotFoundError` —— 证明这条 ro-bind 是必须的 |
| 加 `extra_ro_binds=["/opt/awb/codex"]` 后 | `exit=0`，`codex-cli 0.145.0`，operator uid 30003 |
| `_sandbox_shell_smoke` 回归 | `ok=True，sandbox shell exec ok` —— 新增挂载未引入 Permission denied 回归 |

**方案 §6.3 担心的动态链接依赖不存在**，单条 ro-bind 足够。

启动时恒有一行非致命告警，**不要为它写兜底分支**：
```
WARNING: proceeding, even though we could not create PATH aliases: Permission denied (os error 13)
```

---

## 计量后门：实测推翻了方案原定手段

方案 §1.3 / §2 第 12 条专项主张「auth.json 属主 root、mode 0400 即可堵死 `codex login`」。**实测不成立。**

| 手段 | operator 能否绕过 |
|---|---|
| $CODEX_HOME 归 operator + auth.json root:0400 | **能**。`rm -f auth.json` 直接成功 —— unlink 只看**目录**写权限，与文件 mode 无关。删掉再写自己的即可绕过计量 |
| $CODEX_HOME 顶层改 root 属主 | 后门堵住了，但 **codex 自己也起不来**（见下） |
| **平台文件放 operator 树外 + bwrap `--ro-bind` 覆盖到 `$CODEX_HOME/auth.json`** | **不能**。覆写 → `Read-only file system`；删除 → `Device or resource busy` |

**结论：锁 auth.json 的手段是 bwrap 挂载，不是文件权限。**

两个必须记住的细节：

1. **mode 必须 `0444`，不能是 `0400`**。codex 以 operator 身份运行，`0400`（root 属主）会让 **codex 自己读不到**凭证（实测 `cat: Permission denied`）。`0444` + ro-bind 才同时满足「codex 读得到 / operator 写不动 / operator 删不掉」。
2. 生效前提是 `isolation.py` 里 `extra_ro_binds` 的挂载**排在 personal_root `--bind` 之后**（bwrap 后挂覆盖先挂）。现有代码顺序正确，**不要调整**。

`codex login` 本身的现状（0.145.0）：上游已移除 `--api-key` flag，唯一路径是
`printenv KEY | codex login --with-api-key`，而它要写 `$CODEX_HOME/auth.json` → 被 ro-bind 挡住。
实测跑完 auth.json 内容原封不动仍是平台那份。

---

## $CODEX_HOME 布局：codex 实际要写什么

一轮 `codex exec` 后，codex 在 `$CODEX_HOME` **顶层**创建了 13 项：

```
.sandbox_migration   .tmp/                config.toml          goals_1.sqlite (+ -shm / -wal)
installation_id      logs_2.sqlite        memories_1.sqlite    sessions/
shell_snapshots/     skills/              state_5.sqlite       tmp/
```

- `sessions/` 按 `YYYY/MM/DD/rollout-<ts>-<session_id>.jsonl` 分层，首行是 `session_meta`（含 `session_id` / `cwd` / `originator` / `cli_version`）。**这是 `thread/resume` 的数据源**，D 组决策 7 的落点就是这里。
- `skills/.system/` 是 codex 自带的系统 skill（imagegen / openai-docs / plugin-creator / review-agent / skill-creator / skill-installer），上百个文件。做 codex-home 软链时**注意别和它撞名**。
- `.tmp/` 会做 git clone（plugins），需要可写。

因此 **$CODEX_HOME 必须归 operator（0700）**，不能整体只读。隔离靠的是「目录归 operator、单个凭证文件用挂载压只读」这个组合。

### 隔离不变量 12 的复核

顶层出现 `memories_1.sqlite` / `logs_2.sqlite` / `state_5.sqlite` / `goals_1.sqlite` 四个 sqlite。
它们落在 operator 自己的 personal_root 内，**不跨 operator、不落共享目录**，符合不变量。
本轮**没有**检查这几个库的内容里是否含凭证明文或请求体 —— 该项进未验清单。

---

## 仍未实测（订阅模式，需要真实 ChatGPT 订阅账号）

本轮全程使用**网关模式**。下列三项代码照方案写全，但**没有任何实测支撑，上线前必须补**：

| # | 未验的东西 | 拿到订阅号后怎么补 |
|---|---|---|
| 1 | 只含 `access_token` + `account_id` 的派生 auth.json 能不能让 codex 真出字 | 按本文档 G1 的端到端跑法，把 provider 换成 `requires_openai_auth=true` 直连 `chatgpt.com/backend-api/codex` |
| 2 | codex 拿不到 refresh_token、又写不回 auth.json 时的失败方式（干净报错 / 崩溃 / 静默降级） | 用一张过期 access token 跑一轮，看是否是可识别的 401 |
| 3 | 四个 sqlite 与 `logs_2.sqlite` 里会不会落凭证明文或请求体 | 真出字后 dump 这几个库检查 |

第 2 条中「`codex login` 被堵死」这一半**本轮已在网关模式下验证**（见上），不再属于未验项。
