# SSH helper 健壮性修复计划

**目标：** 在 SSH 共享层一次修掉六类可用性缺陷，B（常驻登录 shell）与 C（远端文件服务）两条传输路径同时受益。

**目标状态：** 每次 helper 调用按 op 有明确超时预算；任一调用结束都不在客户机留 `find` / `rg` 孤儿；SSH 连接带 keepalive；假活 daemon 自动重启；单租户 SSH 负载不阻塞同节点其它 RPC；桌面任意 RPC 有上限。

**技术栈 / 上下文：** 节点 Python（FastAPI + 单进程 uvicorn）+ 打进 node 镜像的 `beatrice-ssh.cjs` bundle（TS，`@cindy/maker-beatrice-ssh`）+ 桌面 Electron main 进程。三层经 `/rpc` 与 unix socket 串联；B、C 都骑在这层上。

## 文档边界

本文档是执行地图；`/goal` 提示词是执行契约。First action、Done when、Stop if、token budget 以 `/goal` 为准。

## 固定约束

- 禁止使用批量迁移脚本、AST 自动改写脚本或正则批量替换脚本。
- 禁止兼容性垫片：不留旧路径 re-export、不新旧双读、不双写、不加适配层、不写静默缺省。
- 必须启用多个子 agent，按互不重叠的模块或目录并行处理，主 agent 负责合并、共享文件与最终一致性检查。
- 必须按计划一次性推进到最终验收；只有触发 Stop if 才停止。
- 两个引擎共用同一份 bundle；NDJSON 协议只可新增可选字段；任务走 worktree，merge 回 Beatrice。
- 全部任务完成后必须跑端到端走查，不得以静态检查代替。

## 目标结构

```
server/execution-node/awb_node/
├── tools/sshhelper.py   # op→预算映射、ping 探针、per-operator 锁、独立 executor、错误带 op 名与耗时
├── app.py               # /rpc 改 async：SSH 方法 → 独立有界 executor，其余 → 原线程池
└── rpc.py               # _ssh_call / _ssh_fs / _ssh_remote_home 传 op 级预算

client/packages/maker-beatrice-ssh/src/
├── ssh2/connect.ts      # openClient 加 keepaliveInterval / keepaliveCountMax
├── ssh2/pool.ts         # exec / execStream 把下发的时间预算透传给 runExec
├── ssh2/remotefs.ts     # fs_tree / fs_grep 透传时间预算
└── daemon/
    ├── protocol.ts      # 请求新增可选 timeoutMs
    ├── server.ts        # 按连接登记在途 exec，socket close 时取消
    └── fsstream.ts      # 复核连接断开时的持有物清理

client/apps/desktop/src/main/awb/
├── httpClient.ts        # rpc() 接受并强制生效 timeoutMs，超时抛固定 code
└── sshFsBridge.ts       # 重活调用点传入 > 节点侧的超时值
```

## 依赖规则

- `daemon/` 不得被 `ssh2/` 反向依赖（沿用现状）。
- 预算表的唯一事实源在节点 Python（`sshhelper.py`）；bundle 不自行决定预算，只接受请求下发的 `timeoutMs`，缺省时用 bundle 内保守值。
- 桌面侧超时值必须严格大于节点侧同名 op 的预算。
- `/rpc` 之外不得新增 SSH 入口；两条 WebSocket 桥不在本次范围。

## 命名规则

- 预算字段：Python 侧 `timeout_ms`，TS 侧 `timeoutMs`，沿用仓内既有命名。
- 超时错误码沿用 `ssh_helper_timeout`；桌面侧新增固定字面量 `rpc_timeout`。
- 新增用例追加进既有文件：`server/tests/test_ssh_helper.py`、各 `__tests__/*.test.ts`。

## 任务映射

| 当前 | 目标 | 说明 |
|---|---|---|
| `CALL_TIMEOUT_SEC = 60.0` 全局唯一 | 按 op 的预算表，`call(timeout=...)` 传入 | 重活 300s，小 op 秒级 |
| `socket.timeout` 后只关自己 socket | 错误带 op 名与耗时；daemon 同时取消在途命令 | 双道取消 |
| daemon 不跟踪在途一次性命令 | 按 Connection 登记，socket close 时 kill | 消灭孤儿 |
| `remotefs` 调 `pool.exec` 不带 timeoutMs | 透传请求下发的时间预算 | `runExec` 已支持 |
| `_socket_alive` 只 connect | connect + ping 往返（有上限） | 假活可识别 |
| `_spawn_lock` 单把全局锁 | 按 operator 维度 | 租户解耦 |
| `/rpc` sync，SSH 占默认线程池 | async，SSH 走独立有界 executor | 跨租户解耦 |
| `openClient` 无 keepalive | 加 `keepaliveInterval` / `keepaliveCountMax` | 静默断链可发现 |
| 桌面 `rpc()` 无超时 | 强制 timeoutMs + 固定 code | UI 不再无限转圈 |

## 子 Agent 并行计划

| 子 agent | Scope | 禁止触碰 | 主要任务 |
|---|---|---|---|
| pyhelper | `tools/sshhelper.py` + `server/tests/test_ssh_helper.py` | `app.py`、`rpc.py`、`client/**` | 预算表、ping 探针、per-operator 锁、独立 executor、错误带 op 名与耗时 |
| pyroute | `app.py` 的 `/rpc` + `rpc.py` 的 `_ssh_call`/`_ssh_fs`/`_ssh_remote_home` + 相关测试 | `tools/sshhelper.py`、`client/**` | async 路由分流、op 级预算下发 |
| bundle-conn | `src/ssh2/connect.ts` + 其测试 | `pool.ts`、`remotefs.ts`、`daemon/**`、`server/**` | keepalive 参数 |
| bundle-daemon | `src/daemon/{protocol.ts,server.ts,fsstream.ts}`、`src/ssh2/{remotefs.ts,pool.ts}` + 其测试 | `connect.ts`、`server/**`、`client/apps/**` | 请求携带 timeoutMs、在途登记与取消、预算透传 |
| desktop | `client/apps/desktop/src/main/awb/{httpClient.ts,sshFsBridge.ts}` + 其测试 | `client/packages/**`、`server/**` | rpc 超时、重活调用点预算 |

主 agent：预算表跨层一致性核对、bundle 版本与镜像打包接线、文档、端到端走查。

## 实施计划

### Phase 1: 基线扫描（可运行：是）

- [ ] 读 `AGENTS.md`、`docs/guides/SSH远程文件提速计划.md`、`docs/adr/0004-beatrice-ssh-tool.md`，回报行数
- [ ] 枚举 `_ssh_call` / `pool.exec` / `_socket_alive` 的全部调用点，回报文件 + 行号 + 总数
- [ ] 记录测试基线：两个 Python 文件的用例数；`pnpm --filter @cindy/maker-beatrice-ssh test` 全绿并用例数
- [ ] 枚举用 `grep -rn`，不要用 `xargs rg`；搜不到的结论要换第二种方式复验

### Phase 2: 节点侧（可运行：是，旧调用方不传预算也能跑）

- [ ] `sshhelper.py`：新增 op→预算映射；`call()` 按 op 取预算；超时错误带 op 名与耗时
- [ ] `sshhelper.py`：`_socket_alive` 改为 connect + ping 往返；`ensure()` 探针失败走 unlink + respawn
- [ ] `sshhelper.py`：`_spawn_lock` 按 operator 拆分；SSH 调用走独立有界 executor
- [ ] `app.py`：`/rpc` 改 async，SSH 方法走独立 executor，其余走原线程池
- [ ] `rpc.py`：`_ssh_call` 按 op 传预算；`_ssh_fs` / `_ssh_remote_home` 把预算随请求下发
- [ ] 机械验证：`cd server && python -m pytest -q -p no:cacheprovider` 加 8 个 `--ignore`

### Phase 3: bundle 侧（可运行：是）

- [ ] `connect.ts`：`openClient` 传 `keepaliveInterval` / `keepaliveCountMax`
- [ ] `protocol.ts`：请求新增可选 `timeoutMs`
- [ ] `server.ts`：`dispatch` 把 `timeoutMs` 传给 `pool.exec`；按 Connection 登记在途 exec，socket close 时取消
- [ ] `remotefs.ts` / `pool.ts`：`fs_tree` / `fs_grep` / `exec` 透传时间预算
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`、`pnpm --filter @cindy/maker-beatrice-ssh run build`

### Phase 4: 桌面侧（可运行：是）

- [ ] `httpClient.ts`：`rpc()` 接受并强制生效 `timeoutMs`（走 `nodeRequest` 已有的 signal），超时抛 `AwbHttpError(..., 'rpc_timeout', ...)`
- [ ] `sshFsBridge.ts`：`ssh_fs_tree` / `ssh_fs_grep` 等重活调用点传入 > 节点侧预算的超时值
- [ ] 机械验证：`pnpm --filter desktop test` 相关文件

### Phase 5: 端到端走查（可运行：是）

- [ ] 用户本机 lab：`docker compose ... up --build -d`（node 镜像含新 bundle）；`beatrice-sshd-lab` 靶机 + `netem delay 100ms`
- [ ] 执行验证清单里的五项走查，每项贴可观察证据

## 验证清单

- [ ] `cd server && python -m pytest -q -p no:cacheprovider` 加 8 个 `--ignore` 全绿
- [ ] `pnpm --filter @cindy/maker-beatrice-ssh test` 全绿，用例数 ≥ 基线
- [ ] `pnpm --filter @cindy/maker-beatrice-ssh run build` 通过
- [ ] `pnpm --filter desktop test` 相关文件通过
- [ ] `grep -rn "CALL_TIMEOUT_SEC" server/` 只剩预算表内的定义与取值处
- [ ] lab 端到端五项走查全过

| # | 走查项 | 通过判据 |
|---|---|---|
| 1 | 大目录 `fs_tree` 超出旧 60s | 成功返回，节点日志显示实际耗时 > 60s 且 < 新预算 |
| 2 | 超时后无孤儿 | 触发一次必然超时的搜索后，靶机 `pgrep -c -f "rg\|find"` 不增长 |
| 3 | 静默断链自愈 | iptables 丢包模拟断链后，下一次调用自动重连成功 |
| 4 | 跨租户不受影响 | 一 operator 的 SSH 负载压满独立 executor 时，另一 operator 普通 RPC 正常返回 |
| 5 | 桌面不无限转圈 | 人为让一次 RPC 超时，UI 显示明确错误而非无期限 spinner |

## 最终报告要求

| 模块 | 子 agent | 修改范围 | 关键变更 | 验证结果 | 遗留项及原因 |
|---|---|---|---|---|---|
| 节点 helper | pyhelper | | | | |
| 节点路由 | pyroute | | | | |
| bundle 连接 | bundle-conn | | | | |
| bundle daemon | bundle-daemon | | | | |
| 桌面 RPC | desktop | | | | |
| 端到端走查 | 主 agent | | | | |
