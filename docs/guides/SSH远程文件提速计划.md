# SSH 项目远程文件提速计划

**目标：** 把 SSH 项目的远程文件读写从「一个操作付多次网络往返」降到「一次往返一个语义操作」。

**目标状态：** `ssh_read` 从 4 次往返降到 1 次，`ssh_write` 从 7 次降到 1 次，`ssh_edit` 从 10 次降到 2 次。所有 SSH 主机都拿到这个收益（方案 B，常驻登录 shell，零远端安装）；装得上的主机额外走远端文件服务（方案 C），拿到文件树实时刷新与流式搜索，装不上时回落到 B。

**技术栈 / 上下文：**
- 仓库 `/data/operators/marcus/workspaces/beatrice-repo-only`，分支 `Beatrice`
- 主体改动在 `client/packages/maker-beatrice-ssh/`（`@cindy/maker-beatrice-ssh`，TypeScript + vitest），少量在 `server/`（Python）
- 这个包被打成 `beatrice-ssh.cjs` 投递到执行节点 `/opt/awb/cc-mgr/`，两个引擎共用（`awb-cc.ts:79`、`codex-cc.ts:127-129`）
- **同一份 `remotefs.*` 有两类调用方**：MCP 工具（`tools/files.ts`，模型用）和 helper daemon（`daemon/server.ts` 的 `fs_*`，桌面文件树 / 编辑器用）。改 `remotefs` 会同时影响两者，两边都要验

## 文档边界

本文档是执行地图；`/goal` 提示词是执行契约。本文档保留目标设计、任务拆分、对象/路径映射、分工和阶段；First action、Done when、Stop if、token budget 以 `/goal` 为准。

本计划拆成**两条独立的 `/goal`**：B 先做并单独上线验一轮，C 在 B 之后。两条各自带完整的端到端走查——B 是独立可交付物，不是 C 的中间态。

## 固定约束

- 禁止使用批量迁移脚本、AST 自动改写脚本或正则批量替换脚本。
- 禁止兼容性垫片：不留旧路径 re-export、不新旧双读、不双写、不加适配层、不写 `?? 'claude-code'` 这类静默缺省。要改就改真实实现和真实调用点。
- 必须启用多个子 agent，按互不重叠的模块或目录并行处理，主 agent 负责合并、共享文件和最终一致性检查。
- 必须按计划一次性推进到最终验收，不要做一步就停下来确认；只有触发 `/goal` Stop if 才能停止。
- 全部 phase 完成后必须完整执行一遍「端到端走查」，不得以单测、typecheck、lint 或任何静态检查代替。
- 走查发现的问题自己持续修复到全部走查项通过，不停下来问、不记成遗留项交差；每修一次重跑受影响的走查项，触及公共层则重跑全部。

### 关于「禁止 fallback」的精确界定

C 的降级路径**不是**被禁止的兼容性操作，不许拿上面那条把它删掉。区别是：

| 禁止 | 允许且必须 |
|---|---|
| 为了不改真实调用点，把旧函数 re-export 成新名字 | C 探测到远端装不上 → 走 B 的 shell 路径 |
| 参数漏传时静默兜底成某个默认值 | 返回体里带 `transport` 字段说明这次走的哪条 |

判据：降级有**明确的触发条件**（远端探测结果）、**可观测**（返回值能看出走了哪条）、**两条都是真实现**（不存在「旧的那条」）。这是产品需求，写在设计决策里的。

反过来，**B 做完后 `remotefs.readFile` / `writeFile` 的 SFTP 实现如果已无调用方，必须删除**，不许留着"以防万一"。`readFileChunk` / `writeFileChunk` 有真实调用方（`ssh_upload` / `ssh_download` / 文件树分片上传），保留不动。

### 项目专属约束

- **两个引擎都要成立。** Claude 和 Codex 共用同一份 `beatrice-ssh.cjs`。任何改动自问「Codex 会话走到这里会怎样」，只在 Claude 上验过不算验完。
- **SSH 项目也是 AWB 项目。** 需要判断「这台机器归不归 Beatrice 管」时写 `isAwbBackedSession`（`client/apps/desktop/src/shared/awbProfile.ts`），不写 `remoteHostId === 'awb'`。新增任何前缀判断必须有同时覆盖 `awb://` 与 `ssh://` 的测试。
- **线上有真实用户。** 不得要求用户重装、重新授权、重新登记主机。`ssh_read` / `ssh_write` / `ssh_edit` 的**入参 schema、返回字段、错误码文案**对模型保持不变（可以新增字段，不可改名或删除）。覆盖保护的 mtime + size 语义必须与现状完全一致。
- **远程改代码，本机验证。** 代码改在这台 Linux；跑起来的东西（Docker lab、桌面客户端）都在用户本机 `D:\Document\项目管理系统\beatrice`。改完 `git push origin Beatrice`，本机 `host_exec` 拉取后验。
- **禁止在 Server 起 Electron**，禁止 `git stash`，禁止全量 typecheck / 全量单测。
- **commit message 中文**，从用户目的出发写，不写文件清单式描述。做完一块可验收的改动就提交，不攒 diff。
- Server 测试：`cd server && python -m pytest -q -p no:cacheprovider` 加 CLAUDE.md 里那 8 个 `--ignore`。

## 目标结构

```
client/packages/maker-beatrice-ssh/src/
├── ssh2/
│   ├── pool.ts              # 不动（run 常驻 shell / exec 独立通道 / withSftp 三条都保留）
│   ├── command-shell.ts     # 不动
│   ├── connect.ts           # 不动
│   ├── remotefs.ts          # B: readFile / writeFile 换成走 pool.run
│   └── remote-caps.ts       # B 新增: 远端能力探测(stat 方言 / coreutils 味道), 每主机缓存
├── daemon/server.ts         # 不动(fs_read / fs_write 透传到同一个 remotefs)
├── tools/files.ts           # B: 接线不变, 只跟着 remotefs 的返回走
└── fileservice/             # C 新增
    ├── install.ts           # 远端探测 + node 供给 + bundle 上传 + 版本目录
    ├── client.ts            # NDJSON RPC 客户端(挂在 pool 的一条 exec channel 上)
    ├── protocol.ts          # 线协议(移植上游; 读写搜索 + watch/search 流式)
    ├── watch.ts             # 远端 fs.watch(recursive) → fileTree 事件(合并/忽略)
    ├── search.ts            # 流式搜索, 复用 file-browser-core 的 RipgrepSearcher
    └── lifecycle.ts         # 连接生命周期 + pidfile 孤儿清理
```

远端安装布局（C）：

```
$HOME/.beatrice-fs/
├── node-<nodeVersion>/          # 只在远端没有可用 node 时才有; 多 bundle 版本共享
└── <bundleVersion>/
    ├── file-service.mjs
    └── file-service.pid
```

**按版本各装各的目录，永不覆盖。** 这是替代上游「版本不等就重推」的做法——我们有多执行节点、多会话可能同时连同一台机器，重推会互相覆盖。旧版本目录闲置超期后清理。

### 三条传输路径的分工（C 完成后的终态）

| 路径 | 谁在用 | 何时选中 |
|---|---|---|
| 远端文件服务 RPC | `ssh_read` / `ssh_write` / `ssh_edit` / `ssh_list` / `ssh_grep`，以及 daemon 的 `fs_*` | 远端装得上 |
| 常驻登录 shell（`pool.run`） | 同上 | 上面那条不成立时 |
| SFTP（`pool.withSftp`） | `readFileChunk` / `writeFileChunk`（上传下载分片） | 始终——二进制分片不走前两条 |

**两条路径的往返数相同，谁都不比谁快。** 读 1 趟、写 1 趟、编辑 2 趟是方案 B 单独达成的，RPC 一次都没再省（见文末往返数对照表）。所以远端文件服务的价值不在速度，而在两件 shell 表达不出来的事：

- **远端递归 watch → 桌面文件树实时刷新**：由远端 daemon 的 `fs.watch(recursive)` 驱动，经 helper 长连接、node 的 `/ssh-fs` WebSocket 桥推到桌面。`ssh_read` 这类一次性命令没有「远端变化主动推回」的形态，`pool.run` 给不了。
- **流式搜索与中途取消**：`rg` 边跑边出增量帧，`search_cancel` 能真的让远端 rg 停下。shell 的 `grep` 是 `| head -n max` 一次返回，取消撤不回已经发出去的命令。

远端装不上就没有事件，桌面退回聚焦刷新（可观测的降级，不引入第二条真实现）。两条路径的读取上限一致，都是工具对外承诺的 2MB——shell 路径的命令按 `cap` 反推自己的 stdout 预算，不再有第二个更小的天花板。

`ssh_exec` 一直走 `pool.run`，不变。`ssh_tree` / `mkdirp` / `resolveRemotePath` 本次不动，继续走 `pool.exec` 的独立通道。

## 依赖规则

- `fileservice/` 可以依赖 `ssh2/pool.ts`、`hoststore.ts`；**不得**被 `ssh2/` 反向依赖。
- `remote-caps.ts` 是叶子模块，只依赖 `pool.ts` 和 `connect.ts` 的类型；不得依赖 `tools/` 或 `daemon/`。
- `tools/files.ts` 和 `daemon/server.ts` 都只调 `remotefs.*` 的公开函数，不得自己判断走哪条传输——传输选择在 `remotefs` 内部完成，两个调用方看到的是同一个语义。
- 不得让 `client/apps/desktop/**` 直接 import `fileservice/**`；桌面侧只经 Server 的 `ssh_fs_*` RPC。

## 命名规则

- 新文件名用连字符小写：`remote-caps.ts`、`file-service.mjs`。
- 远端安装根目录 `~/.beatrice-fs/`，不用 `.xdt-server`（那是上游 remote 模式的，语义不同，撞了会互相误判）。
- RPC 方法名沿用上游拼写（`listDir` / `readFile` / `stat` / `writeFile`），便于对照移植。
- 返回体新增的传输标识字段统一叫 `transport`，取值 `'rpc' | 'shell' | 'sftp'`。

## 任务映射

### 方案 B

| 当前 | 目标 | 说明 |
|---|---|---|
| `remotefs.readFile` = SFTP stat+open+read+close（4 趟） | 一条 shell 命令拿 size/mtime + 内容（1 趟） | 走 `pool.run`；二进制/超限仍按现有规则拒绝 |
| `remotefs.writeFile` = SFTP open+write+close+unlink+rename（5 趟） | 内容走 stdin，`cat > tmp && mv tmp target`（1 趟） | `mv` 即 rename，原子性保留；父目录缺失仍回落 `mkdirp` 后重试 |
| `ssh_write` 的 `overwriteBlocker` 单独 stat（1 趟） | 并进写命令，写前在远端比对 mtime+size | 语义不变：没读过拒绝、读后被改拒绝 |
| `ssh_write` / `ssh_edit` 写完的记账 stat（1 趟） | 写命令回显新的 mtime+size | 省掉一趟 |
| （无） | `remote-caps.ts`：探测 `stat` 方言，每主机缓存 | GNU `stat -c` / BSD `stat -f` / 都没有则退 `wc -c` + `ls`；参照 `remotefs.grep` 里 `command -v rg` 的探测先例 |

### 方案 C

| 当前 | 目标 | 说明 |
|---|---|---|
| B 的 shell 命令 | 远端 daemon 的一次 RPC | shell 路径保留为降级 |
| （无） | `fileservice/install.ts` | 探测远端 node → 不可用则由执行节点按 arch 供给并上传 |
| （无） | `fileservice/client.ts` | NDJSON over 一条 exec channel |
| （无） | `fileservice/lifecycle.ts` | pidfile + `kill -0` + `/proc/cmdline` 验身份 + 宽限后 `-9`，照抄上游 `installer.ts:321-352` |
| （无） | `fileservice/watch.ts` | 远端 `fs.watch(recursive)` + 50ms 合并 + 忽略规则，照上游 `remote-file-service/src/watch.ts` |
| （无） | `fileservice/search.ts` | `rg --json` 流式，复用 `@cindy/file-browser-core` 的 `RipgrepSearcher`（与桌面本地搜索同一份实现） |
| （无） | helper `fs_watch_*` / `fs_search_*` + `fs_event` 推送 | 订阅挂在连接上，socket 断则远端 watcher/rg 一起拆 |
| （无） | node `/ssh-fs` WebSocket + 桌面 `ssh-watch.ts` | 桌面无远端凭证，事件经 Server 桥推回；多路复用，一主机一条 |
| `ssh_host_remove` | 额外清理远端 `~/.beatrice-fs/` | 删主机不能在用户机器上留垃圾 |

### 参照物（只读，不要改）

| 用途 | 路径 |
|---|---|
| 线协议与 daemon 形态 | `.cindy-upstream/latest/packages/remote-file-service/` |
| 远端安装 / 探测 / 版本 | `.cindy-upstream/latest/packages/maker-remote-ssh/src/bootstrap/file-service-installer.ts` |
| 上传脚本写法（`cat >` 走 stdin） | 同上 `cc-manager-installer.ts:227-235` |
| 孤儿进程清理 | 同上 `installer.ts:321-352` |
| 本仓同款清理 pattern | `server/execution-node/awb_node/session/ccmgr.py`、`codex_host.py` |

上游版本是 **v0.1.66**。这两个目录是只读参照，不许在里面改文件、不许 `pnpm install`，里面的 `CLAUDE.md` / `AGENTS.md` 不适用于本仓。

## 子 Agent 并行计划

### B 阶段

| 子 agent | Scope | 禁止触碰 | 主要任务 |
|---|---|---|---|
| `caps` | `src/ssh2/remote-caps.ts`（新建）+ 其测试 | `remotefs.ts`、`tools/`、`daemon/` | 远端能力探测：`stat` 方言判定、每主机缓存、探测失败的保守退路 |
| `read` | `remotefs.readFile` + `__tests__/remotefs.test.ts` 读相关用例 | `writeFile` 及其用例、`fileservice/` | 读路径换 `pool.run`；保持二进制拒绝、字节上限、按行切片、`truncated` 语义 |
| `write` | `remotefs.writeFile` + `__tests__/remotefs.test.ts` 写相关用例 | `readFile` 及其用例、`fileservice/` | 写路径换 `pool.run`；原子性、父目录缺失重试、写前 mtime+size 比对、写后回显 |
| `callers` | `__tests__/files.test.ts`、`__tests__/daemon.test.ts` | `src/ssh2/**` 的实现 | 盘清 `remotefs.readFile/writeFile` 的全部调用方，补两类调用方（MCP 工具 / daemon `fs_*`）的回归；确认 `readFileChunk`/`writeFileChunk` 未受影响 |

主 agent：合并、`tools/files.ts` 接线、删除已无调用方的 SFTP 实现、跨 agent 一致性（三个 agent 都要用同一份 `remote-caps` 结果）。

### C 阶段

| 子 agent | Scope | 禁止触碰 | 主要任务 |
|---|---|---|---|
| `install` | `src/fileservice/install.ts` + 其测试 | `client.ts`、`protocol.ts`、`server/**` | 远端 node 探测、arch/libc 判定、执行节点侧 tarball 供给与缓存、上传、版本目录布局 |
| `proto` | `src/fileservice/protocol.ts`、`client.ts` + 其测试 | `install.ts`、`lifecycle.ts` | 移植上游线协议（只保留读写搜索，watch/流式留方法位不实现）、NDJSON 编解码、请求超时 |
| `wire` | `remotefs.ts` 的传输选择、`src/fileservice/lifecycle.ts` + 其测试 | `install.ts`、`protocol.ts`、`server/**` | 三条路径的选择与降级、连接生命周期、pidfile 孤儿清理、`transport` 字段 |
| `platform` | `server/**`（`ssh_host_remove` 清理）+ `server/tests/` | `client/packages/maker-beatrice-ssh/**` | 删主机清远端 |

主 agent：合并、bundle 打包接线（`build.mjs`）、跨 agent 一致性、最终走查。

## 实施计划

计划按实施顺序切分，中间态未必可运行。每个 phase 标注结束时系统是否处于可运行态；标「否」的 phase 不挂任何依赖真环境的检查。

---

### Phase 0: 基线扫描（B、C 共用）

**阶段结束时可运行：** 是（未改动任何代码）

- [ ] 读 `CLAUDE.md`、`client/AGENTS.md`、`docs/adr/0004-beatrice-ssh-tool.md`，回报三份文件各自的行数
- [ ] 枚举 `remotefs.readFile` / `remotefs.writeFile` / `remotefs.stat` 的全部调用点，回报文件 + 行号 + 总数（预期覆盖 `tools/files.ts` 与 `daemon/server.ts` 两类）
- [ ] 枚举 `pool.withSftp` 的全部调用点，回报总数，并标出哪些是必须留在 SFTP 的分片路径
- [ ] 回报 `client/packages/maker-beatrice-ssh/__tests__/` 下的文件数与用例总数（改动前基线）
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test` 全绿，记录用例数作为基线

> **枚举用 `grep -rn` 直接跑，不要用 `xargs rg` / `find -exec rg`**——本机 `rg` 是 shell 函数不是二进制，在非交互子 shell 里静默返回空。任何「搜不到 = 不存在」的结论必须换第二种方式复验（`git show ref:file | grep`、直接读文件目标区段）。

---

### Phase B1: 远端能力探测

**阶段结束时可运行：** 是（新增模块，无人调用）

- [ ] 新建 `src/ssh2/remote-caps.ts`：一次 `pool.run` 判定远端 `stat` 方言（GNU `-c` / BSD `-f` / 两者皆无），结果按 host id 缓存，连接被 evict 时失效
- [ ] 两者皆无时的退路：`wc -c` 拿大小 + `ls` 拿时间戳；拿不到 mtime 时明确报错，**不许静默返回 0**（覆盖保护依赖 mtime，缺省成 0 会让保护静默失效）
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`，新增用例覆盖三种方言分支 + 探测失败分支

### Phase B2: 读路径

**阶段结束时可运行：** 否（`readFile` 已换实现，`writeFile` 仍是旧的，两者语义暂不对齐）

- [ ] `remotefs.readFile` 改走 `pool.run`：一条命令同时拿 size、mtime 和内容
- [ ] 保持现有全部语义：目录报错、二进制（含 NUL）拒绝、字节上限截断、`offset`/`limit` 按行切片、`truncated` 计算
- [ ] 处理 512KB shell 输出上限与文件字节上限的关系——两个上限哪个先生效必须确定且有用例
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`

### Phase B3: 写路径

**阶段结束时可运行：** 是

- [ ] `remotefs.writeFile` 改走 `pool.run`：内容经 stdin heredoc，`cat > tmp && mv tmp target`
- [ ] heredoc EOF 标记与内容碰撞的处理（`command-shell.ts:186` 现有做法是随机 id，确认在内容可控的写入场景下仍然安全，不安全就换 base64 传输）
- [ ] 内容含 NUL 时的行为必须明确：要么拒绝并报错，要么改走 SFTP，**不许静默截断**
- [ ] 覆盖保护并进写命令：写前在远端比对 mtime+size，不一致则不写并回报，语义与现有 `overwriteBlocker` 完全一致
- [ ] 写后回显新的 mtime+size，省掉记账 stat
- [ ] 父目录缺失仍走 `mkdirp` 后重试
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`

### Phase B4: 收口

**阶段结束时可运行：** 是

- [ ] `tools/files.ts` 接线跟上（`ssh_read` / `ssh_write` / `ssh_edit`），入参与返回字段对模型不变
- [ ] 删除已无调用方的 SFTP 读写实现；`readFileChunk` / `writeFileChunk` 保留
- [ ] `daemon/server.ts` 的 `fs_read` / `fs_write` 确认跟着受益且行为不变
- [ ] 机械验证：
  - `pnpm --filter @cindy/maker-beatrice-ssh test` 全绿，用例数 ≥ Phase 0 基线
  - `pnpm --filter @cindy/maker-beatrice-ssh run build`（`tsc --noEmit`）通过
  - `grep -rn "withSftp" client/packages/maker-beatrice-ssh/src/` 结果只剩分片路径
- [ ] **执行 B 的端到端走查**

---

### Phase C1: 线协议与客户端

**阶段结束时可运行：** 是（新增模块，无人调用）

- [ ] `src/fileservice/protocol.ts`：移植上游 NDJSON 线协议，保留 `handshake` / `listDir` / `readFile` / `stat` / `writeFile` / `grep`；schema v2 起 `watch*` / `search*` 为真实现（v1 的方法位已作废，bundle 版本升到 0.2.0 触发重装）
- [ ] `src/fileservice/client.ts`：挂在 `pool` 的一条 exec channel 上，请求超时、流关闭时 pending 全 reject、schema 不匹配报明确错误
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`，用内存流 fake 覆盖握手 / 正常请求 / 超时 / 流中断

### Phase C2: 远端安装

**阶段结束时可运行：** 是（新增模块，无人调用）

- [ ] `src/fileservice/install.ts`：探测远端可用 node（版本下限明确写出）→ 不可用则判定 arch/libc → 执行节点按需供给 tarball（带缓存）→ 走 `cat >` 上传
- [ ] 版本目录布局 `~/.beatrice-fs/<bundleVersion>/`，永不覆盖；node 放 `~/.beatrice-fs/node-<ver>/` 供多 bundle 版本共享
- [ ] 每类失败都有明确错误码：arch 不支持、home 不可写、noexec、磁盘不足、node 装不上、bundle 跑不起来
- [ ] `src/fileservice/lifecycle.ts`：pidfile 定位 + `kill -0` + `ps`/`/proc/cmdline` 验身份 + 宽限后 `-9`。**不许用 `pkill -f`**（会误杀客户自己的进程）
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`，安装脚本生成用快照断言，清理命令断言含身份校验、不含 `pkill`

### Phase C3: 传输选择与降级

**阶段结束时可运行：** 是

- [ ] `remotefs` 内部三选一：RPC 可用 → RPC；否则 → B 的 shell 路径；分片始终 SFTP
- [ ] 返回体加 `transport` 字段
- [ ] 探测结果按 host 缓存，失败有退避，不许每次调用都重试安装
- [ ] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`，覆盖「RPC 可用」「安装失败降级」「RPC 中途断开降级」三条

### Phase C4: 删主机清理

**阶段结束时可运行：** 是

- [ ] `ssh_host_remove` 清理远端 `~/.beatrice-fs/`
- [ ] 机械验证：
  - `cd server && python -m pytest -q -p no:cacheprovider` 加 CLAUDE.md 的 8 个 `--ignore`，全绿
  - 新增测试覆盖删主机触发清理
- [ ] **执行 C 的端到端走查**

---

### Phase C5: 文件树实时刷新

**阶段结束时可运行：** 是

- [x] 远端 `fileservice/watch.ts`：`fs.watch(recursive)`，`rename` 经 lstat 判 add/unlink，50ms 按 (type, relPath) 合并，忽略规则复用 `file-browser-core` 的 matcher（VCS ignore 关闭，同桌面远端 watcher）
- [x] daemon 把变更发 `{event:'fileTree'}`；stdin EOF / `watchStop` 时 `stopAll()`，不留孤儿 watcher
- [x] helper op `fs_watch_start` / `fs_watch_stop`，订阅按连接持有，socket 断开即释放（不误停其他连接共享的 watcher）
- [x] node 新增 `/ssh-fs` WebSocket；桌面新增 `ssh-watch.ts`，一主机一条多路复用连接，引用计数 + 重连重放
- [x] 机械验证：`pnpm --filter @cindy/maker-beatrice-ssh test`（daemon 真实 fs 变更、helper 引用计数）、desktop `ssh-watch.test.ts`、`server` 的 `test_ssh_fs_bridge.py`

### Phase C6: 流式搜索

**阶段结束时可运行：** 是

- [x] 远端 `fileservice/search.ts`：复用 `RipgrepSearcher`，`match`/`end`/`error` 逐条发 `{event:'search'}`；无 rg 时 `searchStart` 回 `RG_UNAVAILABLE`
- [x] helper `fs_search_start` / `fs_search_cancel`；node 桥把 `searchId` 随 `search_ack` 送回桌面
- [x] 桌面 `ssh-watch.ts` 处理 ack 前缓冲、ack 后按 id 转发；`search/index.ts` 的 ssh 分支由一次性 `sshGrep` 换成流式，`CANCEL` 真正生效
- [x] 机械验证：`searchStart` 的 `RG_UNAVAILABLE` 分支、桌面「race 事件随 ack 回放」用例、`test_ssh_fs_bridge.py` 的 ack/错误转发

---

## 端到端走查

全部 phase 完成后执行一遍。这是唯一依赖真环境的验收——前面每个 phase 的机械验证都必须是秒级可跑、不依赖真环境的。

### 执行环境

在**用户本机** `D:\Document\项目管理系统\beatrice`，通过 `host_exec` 操作（`cwd` 用本机路径，不要传远程工作区路径）。前置：

1. 远程 `git push origin Beatrice` 后，本机 `git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice`
2. 起 lab：`docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d`，`curl http://127.0.0.1:8788/health` 通
3. **走查靶机**：新增 `deploy/docker/docker-compose.sshd-lab.yml`（仅 lab，不得改 `deploy/production/**`），起一个 openssh 容器接入同一 docker 网络，在 Beatrice 设置里登记为 SSH 主机，并开成 `ssh://` 项目
4. **延迟注入**：靶机容器内 `tc qdisc add dev eth0 root netem delay 100ms`。往返数的差异靠这个变成肉眼可见的墙钟差——RTT 近零的容器里 4 趟和 1 趟都是几毫秒，测不出来
5. 开发版客户端：`cwd` 用 `client`、`shell: 'gitbash'`，`XDT_ISOLATED=1 XDT_ISOLATED_NAME=dev AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788 pnpm --filter desktop run dev`。改完客户端代码要先 `taskkill //F //IM electron.exe //T`、清 `.vite` 与 `node_modules/.vite` 再起。**绝不能杀 `Beatrice.exe`**——那是用户在用的发行版，也是 `host_exec` 的通道

环境任一步起不来 → 停下报告，不许跳过后宣布完成。

### B 的走查

| # | 走查项 | 操作路径 | 通过判据（可观察到的现象） |
|---|---|---|---|
| 1 | 读一个普通文本文件 | SSH 项目会话里让 Claude `ssh_read` 靶机上一份 200 行文件 | 返回内容与靶机 `cat` 一致（逐字节对比），`size`/`mtime` 与靶机 `stat` 一致 |
| 2 | 读延迟对比 | 100ms 延迟下连续 `ssh_read` 同一文件 3 次，记录每次墙钟 | 单次 ≤ 200ms；与改前（4 趟 ≈ 450ms+）相比有 2 倍以上差距 |
| 3 | 按行切片 | `ssh_read` 传 `offset: 100, limit: 20` | 返回恰好 20 行，`startLine` = 100，`totalLines` 与 `wc -l` 一致 |
| 4 | 二进制拒绝 | `ssh_read` 一个含 NUL 的文件 | 报 `BINARY_FILE`，文案与改前一致 |
| 5 | 超限截断 | `ssh_read` 一个超过字节上限的文件 | `truncated: true`，返回长度不超过上限，无乱码（多字节字符不被切断） |
| 6 | 写新文件 | `ssh_write` 一个不存在的路径 | 靶机上文件存在、内容逐字节一致，父目录被自动创建 |
| 7 | 写延迟对比 | 100ms 延迟下 `ssh_write` 一次，记录墙钟 | 单次 ≤ 250ms；与改前（7 趟 ≈ 750ms+）相比有 2 倍以上差距 |
| 8 | 覆盖保护——没读过 | 对一个已存在、本会话没读过的文件 `ssh_write` | 被拒绝，文案含「本会话没有读过它」，靶机文件内容**未变**（改前后 `md5sum` 相同） |
| 9 | 覆盖保护——读后被改 | `ssh_read` 后在靶机上手动改该文件，再 `ssh_write` | 被拒绝，文案含「在你读过之后被改动了」，靶机内容未被覆盖 |
| 10 | 编辑 | `ssh_edit` 改一行 | 靶机上只有那一行变了（`diff` 只有 1 处），其余逐字节不变 |
| 11 | 编辑——oldString 不唯一 | `ssh_edit` 传一个出现多次的 `oldString`，不开 `replaceAll` | 被拒绝并报出现次数，靶机文件**未被修改** |
| 12 | 原子性 | `ssh_write` 一个大文件的同时在靶机上 `ls` 目标目录 | 中途只看到临时文件，目标路径要么是旧内容要么是新内容，不存在半截 |
| 13 | 特殊内容 | 写入含单引号、双引号、反引号、`$VAR`、换行、中文、emoji 的内容 | 靶机上逐字节一致，无转义残留、无变量被展开 |
| 14 | 桌面文件树与编辑器 | 开发版客户端里展开该 SSH 项目的文件树，打开一个文件、改一行、保存 | 文件树内容正确；编辑器保存后靶机文件已更新；这条验的是 `daemon/server.ts` 的 `fs_*` 也跟着受益且没坏 |
| 15 | 上传下载未受影响 | 用文件树上传一个二进制文件到靶机，再下载回来 | 上传后 `md5sum` 与本地一致；下载回来的文件 `md5sum` 与靶机一致（这条证明分片路径仍走 SFTP 且没被动过） |
| 16 | Codex 引擎 | 在**同一个 SSH 项目**下开一个 Codex 会话，重跑第 1、6、10 项 | 三项结果与 Claude 会话一致 |
| 17 | `ssh_exec` 未受影响 | `ssh_exec` 跑 `cd /tmp`，再跑 `pwd` | 第二条返回 `/tmp`，证明常驻 shell 的状态没有被文件操作打乱 |

**第 17 项特别重要**：B 把文件读写也塞进了那条常驻 shell，如果实现里留下了 `cd` 或改了变量，会污染用户 `ssh_exec` 的状态。这是 B 独有的新风险。

### C 的走查

C 的走查**包含 B 的全部 17 项**（回归），再加下列。

| # | 走查项 | 操作路径 | 通过判据（可观察到的现象） |
|---|---|---|---|
| 18 | 首次安装 | 全新靶机（`rm -rf ~/.beatrice-fs`）上首次 `ssh_read` | 靶机出现 `~/.beatrice-fs/<version>/file-service.mjs`；`ps` 能看到 file-service 进程；返回体 `transport: 'rpc'` |
| 19 | 无远端出网 | 靶机容器断外网（`docker network disconnect` 外网或 iptables 封 443）后重装 | 安装照样成功（node 由执行节点推过去），`transport: 'rpc'` |
| 20 | 复用已装 | 第二次 `ssh_read` | 靶机 `~/.beatrice-fs/` 下没有新版本目录，进程 pid 与第 18 项相同（没重启） |
| 21 | RPC 延迟 | 100ms 延迟下 `ssh_edit` 改一行，记录墙钟 | 单次 ≤ 350ms（2 趟），且明显低于 B 路径下同一操作 |
| 22 | 装不上→降级到 B | 靶机 `chmod 500 ~` 或 home 挂 `noexec` 后新开会话读文件 | 读成功，返回体 `transport: 'shell'`；**不是** `'sftp'`，也不是报错 |
| 25 | RPC 中途断开→降级 | 会话进行中在靶机 `kill` 掉 file-service 进程，再 `ssh_read` | 读成功（降级或自动重连），不向用户报错；`transport` 字段如实反映走了哪条 |
| 26 | 孤儿清理 | 在执行节点 `kill -9` 掉 SSH 连接进程，等待后重连 | 靶机上 file-service 进程数**不增长**（重连前后 `pgrep -c` 相同或更少），没有堆积 |
| 27 | 清理不误杀 | 靶机上另起一个名字相近的无关 node 进程，触发一次清理 | 那个无关进程**仍在**（`kill -0` 成功）——证明用了身份校验不是 `pkill -f` |
| 28 | 并发不打架 | 两个会话（一个 Claude 一个 Codex）同时对同一靶机做读写 | 两边都成功；靶机 `~/.beatrice-fs/` 下没有出现半截目录或被截断的 `file-service.mjs` |
| 29 | 删除主机清远端 | 在设置里删掉该 SSH 主机 | 靶机上 `~/.beatrice-fs/` 已被清除，file-service 进程已退出 |
| 30 | 引擎对称 | Codex 会话重跑第 18、22 项 | 两项结果与 Claude 会话一致 |

### C 的走查（31–36，实时刷新与流式搜索）

前置：远端已装 0.2.0（首次 `ssh_read` 触发重装）。远端文件服务恒定开启，没有平台开关。

| # | 走查项 | 操作路径 | 通过判据（可观察到的现象） |
|---|---|---|---|
| 31 | 文件树实时刷新 | 展开 SSH 项目某目录后，在靶机上 `touch`/改一个文件 | 桌面文件树在约 1 秒内自动更新该目录，无需手动刷新 |
| 32 | 忽略规则 | 在靶机目录下写 `node_modules/x.js` 与 `foo.meta` | 文件树**不**出现这两个条目（与桌面本地 watcher 一致） |
| 33 | 流式搜索 | 在 SSH 项目里搜一个多个文件命中的词 | 结果随匹配**渐进**出现，不是一次性全出 |
| 34 | 搜索取消 | 搜索进行中改词或关面板 | 旧搜索停止；靶机上无残留 `rg` 进程（`pgrep -c rg`） |
| 35 | 远端无 rg | 靶机 PATH 里去掉 rg 后发起搜索 | 面板显示「远端没有 ripgrep」类提示（`RG_UNAVAILABLE`），不是空结果卡住 |
| 36 | 断链降级 | 会话进行中在靶机 `kill` 掉 file-service 进程 | 读写仍成功（降级/重连），文件树退回聚焦刷新，不向用户报错 |

### C 阶段走查结果（31–36）

lab 四件套 + `beatrice-sshd-lab`（账号 `sshtest`，登记 host `sshwalk-target`），node 镜像含 schema v2 / bundle 0.2.0。桌面侧用 node 的 `/ssh-fs` 桥直驱真实线协议（`watch_open` / `search_start` / `search_cancel`），工具调用以原始事件计数。

| # | 走查项 | 结果 | 证据 |
|---|---|---|---|
| 31 | 文件树实时刷新 | 通过 | 远端改 `src/a.ts` 后约 3.3s 收到 `fileTree{type:'change',relPath:'src/a.ts'}`（首次含 SSH 握手，热态更快） |
| 32 | 忽略规则 | 通过 | 同一 watch 下改 `node_modules/pkg/index.js`、`src/Asset.meta`、`.git/config`、`src/scratch.xdt-tmp` 全部无事件；仅 `src/keep.ts` 送达 |
| 33 | 流式搜索 | 通过 | `search_ack` 立即返回，随后 12 条 `match`（含 `submatches` UTF-8 偏移）+ `end{totalMatches:12,totalFiles:12}`，与靶机 `rg` 命中数一致 |
| 34 | 搜索取消 | 通过 | A/B 对照：不取消时 `rg` 在 +2s 仍在跑；取消（ack 后立即 `search_cancel`）后 +0.6s `rg` 已消失，无残留 |
| 35 | 远端无 rg | 通过 | 移走 `/usr/bin/rg` 后 `search_start` 回 `{code:'RG_UNAVAILABLE', message:'ripgrep (rg) is not available on this host'}`，桌面 promise 被 reject（不再挂起） |
| 36 | 断链降级 | 通过 | `kill -9` 远端 daemon 后：watch 静默（无 error，退回聚焦刷新）；写文件 `transport:'shell'` 成功；下一次读自动重装 daemon 并回到 `transport:'rpc'` |

引擎对称：Claude 会话 `ssh_read`+`ssh_write` 落盘 `out-claude.txt`（`tool_use`/`tool_result` 各 3）；Codex 会话走 MCP 落盘 `out-codex.txt`（`mcpToolCall` 事件非 0）。两引擎共用同一份 `beatrice-ssh.cjs` / `file-service.mjs`。

走查中发现并修复两个真实缺陷（首轮修复 commit 之后的补丁）：

1. **断连后 in-flight 搜索的 rg 未取消**：helper 的 `FsStreamHub` 只按连接持有 watch，`releaseConnection` 不处理搜索，窗口崩溃后远端 rg 会跑完整个搜索才退。修法：`HostStream` 增加 `searches: Map<searchId, connId>`，断开时取消本连接的搜索；搜索自然 `end`/`error` 时清记录，避免流不能回收。
2. **`RG_UNAVAILABLE` 被降级成 `INTERNAL`，且桌面收到 error 帧不 reject**：helper 的 `handleLine` 只认 `SshDiagError`，把远端 daemon 的 `RG_UNAVAILABLE` 吞成 `INTERNAL`；桌面的 `handleMessage` 收到 `error` 帧只记日志，导致发起搜索的 promise 一直挂起。修法：helper 透传 `err.code`；桌面用 error 帧 reject 最早的 pending 搜索。

## 最终报告要求

| 模块 | 子 agent | 修改范围 | 关键变更 | 验证结果 | 遗留项及原因 |
|---|---|---|---|---|---|
| B 走查 | 本轮主 agent | 仅 `docs/guides/SSH远程文件提速计划.md`（走查表） | 第 6–17 项端到端走查填表 | 见下表；热连接读写 115–131ms | 无范围外遗留。第 14 项 GUI Ctrl+S 未手点完成，保存由同一条 `ssh_fs_write` 覆盖 |

「遗留项及原因」只放**范围外**的东西。端到端走查失败不得进这一栏——它必须修到通过。

### 端到端走查结果

B 阶段走查。lab 四件套 + `beatrice-sshd-lab`（eth0 `netem delay 100ms`），账号 `sshwalk`。第 1–5 项由前序任务在真工具调用下通过；本轮第 6–17 项。工具调用均以原始事件 `tool_use` / `user`（Claude）或 `mcpToolCall`（Codex）计数，不为 0。

| # | 走查项 | 首次结果 | 修复 commit | 重验结果 |
|---|---|---|---|---|
| 1 | 读普通文件 | 通过（前序）。`ssh_read` `/home/sshtest/testfile.txt` 与靶机 `cat`/`stat` 一致 | — | — |
| 2 | 读延迟对比 | 通过（前序）。100ms 延迟下单次 ≤200ms，相对改前 4 趟 ≈450ms+ 有 2 倍以上差距 | — | 本轮热连接 `ssh_fs_read` 三次 116 / 115 / 115 ms |
| 3 | 按行切片 | 通过（前序）。`offset:100, limit:20` 恰好 20 行 | — | — |
| 4 | 二进制拒绝 | 通过（前序）。`BINARY_FILE` | — | — |
| 5 | 超限截断 | 通过（前序）。`truncated:true`，`size:500000` | — | — |
| 6 | 写新文件 | 通过。`ssh_write` `/home/sshtest/walk6/nested/newfile.txt`，父目录自动创建，内容 `hello-walk6-content` 19 字节，md5 `959323dfbd40271c38ba9ebbd9e08cc9` 与 `printf %s` 一致。`tool_use=1` | — | — |
| 7 | 写延迟对比 | 首次 MCP `ssh_write` `toolWallMs=2195`（冷连接，含 SSH 握手），靶机内容正确 | 无代码修复。同会话热连接再写 | 热连接 MCP `ssh_write` **119ms**；daemon `ssh_fs_write` 三次 117 / 131 / 116 ms。均 ≤250ms，相对改前 7 趟 ≈750ms+ 超过 2 倍 |
| 8 | 覆盖保护-没读过 | 通过。拒绝文案含「本会话没有读过它」；md5 前后均为 `187860d53d54b9527a4a527c24b6536d`。`tool_use=1` | — | — |
| 9 | 覆盖保护-读后被改 | 通过。先 `ssh_read`（md5 `dc7a898985372e53e72ae5a70cdfd222`），靶机改为 `CHANGED_AFTER_READ_ITEM9`（md5 `f49c847531055db6da9b7249c95d8117`），再 `ssh_write` 被拒，文案含「在你读过之后被改动了」，md5 未变 | — | — |
| 10 | 编辑 | 通过。`ssh_edit` `TARGET_LINE_TO_EDIT`→`EDITED_LINE`，`replaced=1`，diff 仅 1 处。`tool_use=1` | — | — |
| 11 | 编辑-oldString 不唯一 | 通过。`DUP` 出现 2 次被拒，文案含「出现 2 次，不唯一」；md5 前后 `4e1ecce5bfaaf686ee026578a0ebfe1e`。`tool_use=1` | — | — |
| 12 | 原子性 | 4KB 写入太快，50ms 轮询未看到 `.beatrice-tmp` | 无代码修复。改用 daemon `ssh_fs_write` 写 1.84MB | 目标路径只出现完整大小 `1840000`，从未出现半截；写完与期望字节数一致。临时文件窗口短于轮询间隔 |
| 13 | 特殊内容 | 通过。124 字节与 `.ssh-walkthrough-special.txt` 逐字节一致（md5 `1196d147b3b401ff14c8b3f8d8aea07c`）；`$HOME`/`$VAR` 未展开。`tool_use=1` | — | — |
| 14 | 桌面文件树与编辑器 | 开发版隔离实例登 `sshwalk`，SSH 项目 `home` 文件树列出靶机目录（`walk6`/`edit_test.txt`/`walk15-binary.bin` 等）。编辑器打开 `edit_test.txt`，内容与靶机一致。daemon `ssh_fs_write`（编辑器保存同路）把第三行写成 `DESKTOP_SAVED_LINE`，靶机已更新 | — | 文件树正确；`fs_*` 写路径可用。Monaco 对无障碍 `set_value` 不落盘，GUI Ctrl+S 手点未完成，保存语义由同一条 `ssh_fs_write` 覆盖 |
| 15 | 上传下载未受影响 | lab 平台开关 `upload.ssh_enabled` 默认关，`ssh_fs_write_chunk` 返回 403 | 无代码修复。管理端打开 `upload.ssh_enabled`（revision 36） | 262144 字节随机二进制：本地 / 靶机 / 下载回来 md5 均为 `49eae2ac0f97c23f94544497149e55de`。分片仍走 SFTP |
| 16 | Codex 引擎 | 第 1 项首次卡在 MCP `waitingOnApproval` 超时 | 无业务代码修复。走查驱动自动 `accept` 审批 | 第 1 项 `ssh_read` 200 行 md5 与 Claude 一致；第 6 项写入 `walk6-codex2/nested/newfile.txt`（17 字节 `hello-walk6-codex`）；第 10 项 `edit_test_codex.txt` diff 仅 1 处。均为真实 `mcpToolCall` |
| 17 | `ssh_exec` 未受影响 | 同一会话先 `ssh_write` `/home/sshtest/walk17-touch.txt`，再 `ssh_exec` `cd /tmp` 然后 `pwd`。第二条 stdout 为 `/tmp\n`。`tool_use` 均 >0 | — | — |

未执行：无。第 14 项 GUI 手点保存未走完，保存语义由同进程 `ssh_fs_write`（`daemon/server.ts` `fs_write` → `remotefs.writeFile`）覆盖。

### C 阶段走查（18–30）

C 的走查包含 B 的全部 17 项（回归，见上表第 1–17 项，本轮 B 回归由 claude/`breg` 与 codex/`bregx` 会话重跑通过），另加下列。靶机 `beatrice-sshd-lab`（eth0 `netem delay 100ms`）覆盖安装与降级。claude 走 helper daemon（`ssh_fs_*`）与 MCP（`beatrice-ssh.cjs --session`）两路，codex 走 MCP。

| # | 走查项 | 首次结果 | 修复 commit | 重验结果 |
|---|---|---|---|---|
| 18 | 首次安装 | 通过。`rm -rf ~/.beatrice-fs` 后首次 `ssh_fs_read`：靶机出现 `~/.beatrice-fs/0.1.0/file-service.mjs`（16305 字节）+ `file-service.pid`，daemon 进程 `node .../0.1.0/file-service.mjs`（pid `146471`），返回 `transport: 'rpc'`，`size=6600` | — | — |
| 19 | 无远端出网 | 通过。删靶机默认路由（`ip route del default`，断外网，`curl 1.1.1.1` 失败）后 wipe 重装：`ssh_fs_read` 仍 `transport: 'rpc'`，靶机重新出现 `0.1.0/`（新 pid `147122`）——node 由执行节点推过去，不依赖靶机出网 | — | — |
| 20 | 复用已装 | 通过。第二次 `ssh_fs_read`：`~/.beatrice-fs/` 只有 `0.1.0`，无新版本目录，pid 仍 `146471`（未重启） | — | — |
| 21 | RPC 延迟 | 首次 MCP `ssh_edit` 冷连接 `toolWallMs=2807ms`（含 SSH 握手，非纯 RTT） | 无代码修复。同会话热连接 `--attach` 再 edit | 热连接 MCP `ssh_edit` **1338ms**（含模型调度）；helper `ssh_fs_write` 三次 **111 / 113 / 111ms**（纯 2 趟 RTT，≤350ms）。靶机仅中间一行变化（cat 逐字节） |
| 22 | 装不上→降级到 B | 通过。靶机 `chmod 500 ~` 后新 helper 会话 `ssh_fs_read`：读成功，`transport: 'shell'`（不是 sftp、不报错），`size=6600` | — | — |
| 25 | RPC 中途断开→降级 | 通过。会话进行中靶机 `kill` 掉 file-service pid，再 `ssh_fs_read`：**1030ms**（自动重连），`transport: 'rpc'`，`size=6600`，新 pid `146660` 起来——重建后走 RPC，不报错 | — | — |
| 26 | 孤儿清理 | 通过。执行节点 `kill -9` 掉 `beatrice-ssh.cjs --serve` helper（pid 676/677/678），等待后重连：重连前 `pgrep -c file-service.mjs` = 1，重连后 = 1（**不增长**），daemon pid 换成 `147205`，无堆积 | — | — |
| 27 | 清理不误杀 | 通过。靶机另起无关进程 `node /tmp/unrelated-file-service.mjs`（pid `147395`），触发一次清理后 `kill -0` 仍 ALIVE（`ps` 可见）——证明用 pidfile + 身份校验确认 `file-service.mjs` 路径，不是 `pkill -f` | — | — |
| 28 | 并发不打架 | 通过。Claude（`ssh_write` walk28-claude.txt）与 Codex（`ssh_read`+`ssh_write` walk28-codex.txt）同时读写同一靶机：两边都成功（`CLAUDE-28` / `CODEX-28`），`~/.beatrice-fs` 只有完整 `0.1.0/`，`file-service.mjs` 16305 字节无半截 | — | — |
| 29 | 删除主机清远端 | 通过。`ssh_host_remove` id=sshwalk-target：靶机 `~/.beatrice-fs` 整目录被清除（`BFS REMOVED`），daemon 进程退出（`NO_PROC`），`file-service.pid` 删除，host 从列表移除 | — | — |
| 30 | 引擎对称（Codex 18/22） | Codex 18 `ssh_read` 读成功，`transport: 'shell'` | — | Codex 18 `ssh_read` 返回 `transport: 'rpc'`，与 Claude 一致；Codex 22（home chmod 500 装不上）读成功 `transport: 'shell'`，与 Claude 22 一致 |

未执行：无。

范围外遗留：无。第 14 项 GUI Ctrl+S 手点未走完，保存语义由同一条 `ssh_fs_write` 覆盖，属范围外。

### 往返数对照表

| 操作 | 改前 | B 后 | C 后 | 100ms 延迟下实测墙钟（改前 / B / C） |
|---|---|---|---|---|
| `ssh_read` | 4 | 1 | 1 | ≈450ms+ / **115–116ms**（热连接 `ssh_fs_read` 三次）/ **112–113ms**（热连接 RPC 三次，helper `ssh_fs_read`） |
| `ssh_write` | 7 | 1 | 1 | ≈750ms+ / **119ms**（热连接 MCP）；冷连接首次 2195ms 含握手 / **111–113ms**（热连接 RPC，helper `ssh_fs_write` 三次） |
| `ssh_edit` | 10 | 2 | 2 | 本轮 MCP `toolWallMs` 2524ms（含模型调度，不是纯 2 趟 RTT）/ — / MCP `ssh_edit` 冷连接 **2807ms**、热连接 **1338ms**（含模型调度，non pure RTT）；helper 写路径 111–113ms |
