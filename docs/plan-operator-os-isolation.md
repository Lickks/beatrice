# Operator 文件与会话完全隔离

> 状态：**已实施**（Docker lab 验证通过；实施细节见下方“落地状态”）
> 日期：2026-08-13
> 当前事实：一个 Claude 个人订阅；每 Operator 一个 cc-mgr daemon；每人最多 8 个活跃会话。
> 落地模型：Server 以 root 运行（容器内），AWB 自动创建 per-operator Linux 用户（useradd）、chown 目录树、以该 uid setuid spawn cc-mgr/claude；管理员无需手动建用户。

## 1. 目标与边界

目标是在当前 AWB 多 Operator 模型上增加 Linux 系统级隔离，确保普通 Operator A 无法访问或控制 Operator B 的：

- workspace 文件和目录
- HOME、Claude 配置、plugin、skill、command
- AWB session、turn、approval、usage 和 resume 信息
- cc-mgr socket、日志、进程和活跃会话

隔离同时依赖三层：

```text
应用层：Token → operator_id → workspace/session 归属校验
系统层：每 Operator 独立 uid/gid + 目录权限 + socket 权限
沙箱层：cc-mgr/Claude 进程只看到自己的 HOME 和 workspace
```

“完全隔离”在本文中指 **Operator 之间的租户隔离**。宿主机 root、受信 AWB supervisor 和执行备份/恢复的管理员仍属于控制面，可以按职责访问数据。

## 2. 当前订阅和会话策略不变

所有 Operator 仍共用一个 Claude 个人订阅、额度和官方账号身份。共享认证由平台统一管理，不复制到各 Operator HOME，也不让每个 Linux 用户重复登录。

已有策略保持不变：

```text
AWB_CC_MGR_MAX_LIVE_SESSIONS=8
```

即每个 Operator 最多 8 个活跃会话。本计划不增加全局并发上限或全局队列。

## 3. 文件隔离不变量

以下规则全部满足，才能声明文件隔离完成。

### 3.1 独立系统身份

```text
alice → Linux 用户 awb_alice → 独立 uid/gid
bob   → Linux 用户 awb_bob   → 独立 uid/gid
```

每个 Operator 的 cc-mgr 和 Claude 子进程必须以对应 uid 运行。只修改 `HOME` 而不改变进程 uid 不算隔离。

### 3.2 独立目录

```text
/data/operators/alice/
  home/
  workspaces/
  state/
    cc-mgr.sock
    cc-mgr.log

/data/operators/bob/
  ...
```

要求：

- personal root 属主为对应 Linux 用户。
- Operator 之间无组读写权限。
- HOME、workspace、state 默认 `0700`。
- 普通文件默认 `0600`，可执行目录按需 `0700`。
- cc-mgr socket 默认 `0600`。
- 禁止 Docker entrypoint 执行全局 `chown -R awb:awb /data`。

AWB supervisor 的管理访问通过受限 capability、ACL 或 provisioner 实现，不把所有 Operator 放进一个可互读的共享组。

### 3.3 文件 API 归属校验

所有文件操作必须从认证后的 Operator 推导 workspace，客户端不能直接指定 personal root 或其他 Operator：

- list/read/write/mkdir/rename/delete
- upload/download
- 文件预览和附件
- skill/command 扫描
- 服务端文件搜索

每次操作同时校验：

```text
workspace.operator_id == authenticated_operator.id
resolved_path 位于 workspace 根目录内
```

拒绝绝对路径、`..`、Windows drive/UNC、编码绕过和异常分隔符。

### 3.4 符号链接与特殊文件

路径沙箱必须防止通过符号链接越界：

- 路径解析后重新验证 real path 仍在 workspace 内。
- 写入、重命名、上传和下载均不能跟随越界 symlink。
- 默认拒绝设备文件、FIFO、Unix socket 和其他特殊文件通过普通 FS API 读写。
- 归档解压时拒绝 zip-slip、tar 路径穿越和归档内 symlink 越界。

### 3.5 进程沙箱

cc-mgr/Claude 除了以目标 uid 运行，还应通过 bwrap 或 systemd sandbox 只挂载：

- 当前 Operator HOME
- 当前 workspace
- 必要的只读系统目录和 Claude/Node 依赖
- 当前 Operator state 目录

不能挂载其他 Operator personal root。沙箱或降权失败时必须拒绝启动，不能退回共享 Server uid。

### 3.6 代理攻击防护（用户让 Claude 访问自己无权访问的东西）

用户不直接攻击，而是让 Claude 作为代理去访问。防护原理是权限继承：**Claude 进程 uid 与该 Operator 相同，Claude 能访问的等于该 Linux 用户能访问的**。因此以下约束必须同时成立：

1. **环境变量白名单**：cc-mgr/Claude 只能拿到允许的最小环境。禁止 `os.environ.copy()` 全量继承。绝不允许出现：

   - `AWB_MYSQL_PASSWORD`、`AWB_MYSQL_USER`、数据库 DSN
   - `AWB_ADMIN_TOKEN` 或任何 admin 凭证
   - `AWB_*` 控制面配置、审计/存储路径
   - 其他 Operator 的 token、credential 或标识

   只允许：`CC_MGR_*` 会话策略、`ANTHROPIC_*` 网关认证（见共享认证节）、Claude/Node 运行所需 PATH。

2. **共享数据源不可达**：共享 SQLite/MySQL 只由 AWB Server 进程访问。Claude 子进程不持有数据库凭证，也不应通过网络到达数据库端口。数据库的账号密码不得进入任何 Operator 进程环境。

3. **无提权路径**：`awb_*` 用户不得存在于 sudoers、不得有密码登录、不得有可调用的 setuid 提权二进制，shell 为 `nologin`。

4. **网络面最小化**：sandbox 默认断开或限制网络到必要范围；Claude 不能访问管理端口、共享数据库端口或其他 Operator 的 daemon socket。

5. **进程与文件系统可见性**：启用 `/proc hidepid=2` 或等价隔离；每个 Operator 使用独立临时目录，不共享 `/tmp` 世界可写区。

6. **Claude 只能以该 uid 执行**：即使用户给出“读 /data/operators/bob/...”的指令，Claude 调 Bash/Read 时内核仍以 awb_alice 身份拒绝；不得存在任何让 Claude 以共享 supervisor uid 运行的路径。

## 4. 会话隔离不变量

### 4.1 数据库归属

以下表和查询必须绑定 `operator_id`：

- sessions
- turns
- approvals
- usage
- claims/tokens
- resume/session metadata

所有 get/list/update/delete/interrupt/compact/approval-resolve 操作都必须带认证后的 Operator 条件，不能只凭资源 ID 查询。

A 请求 B 的 session/turn/approval ID 时统一返回 `not_found`，不泄露资源是否存在。

### 4.2 cc-mgr 路由

保持“每 Operator 一个 cc-mgr daemon”，并加固：

- `/cc-mgr` WebSocket 只根据 Bearer Token 解析出的 Operator 选择 daemon。
- 客户端不得提交 operator_id、socket 路径或 daemon PID 来改变路由。
- 每个 daemon 的 socket 位于自己的 state 目录，属主为对应 uid，权限 `0600`。
- A 的进程无法打开、写入、删除或替换 B 的 socket。
- daemon 重启、停止和日志读取必须经过 admin 权限。

### 4.3 resume 绑定

Claude resume 标识必须同时绑定：

```text
operator_id + AWB session_id + workspace_id + cc-mgr daemon
```

禁止仅凭 resume ID 恢复会话。即使 A 得到 B 的 resume ID，也不能在 A 的 daemon、workspace 或 token 下恢复。

### 4.4 事件流与审批

SSE/WebSocket/approval 通道必须在建立连接和执行动作时校验 Operator：

- A 不能订阅 B 的 session 事件。
- A 不能获取 B 的历史输出或 done payload。
- A 不能批准、拒绝或中断 B 的工具调用。
- 断线重连和事件 replay 不能跨 Operator。

### 4.5 进程可见性

- ProcessRegistry 记录 `operator_id`、uid、daemon PID 和子进程 PID。
- Operator API 只返回自己的进程和会话。
- 管理端可以查看全局进程，但必须使用 admin token。
- Linux 建议启用 `/proc hidepid=2` 或等价沙箱，减少跨用户进程元数据泄露。

## 5. 共享认证隔离

共享个人订阅认证是平台资源，不属于任何 Operator：

- 只在平台认证存储中维护一份。
- cc-mgr 启动时由 supervisor 受控注入。
- 不复制整个认证目录到 Operator HOME。
- 不写入连接包、普通日志、命令参数或 audit 明文。
- Operator 不能读取、导出、刷新或替换共享认证。
- 认证失效影响全部 Operator，管理端统一告警。

共享订阅不会破坏文件和 AWB 会话隔离，但所有 Operator 仍共享额度和官方风控主体。

## 6. 现有 Web 管理端改造

日常管理入口是当前 Server 自带的 Web 页面：

```text
https://<server>/admin/
```

它继续使用 `admin_token`、现有 `AdminService` 和 `admin_*` RPC。系统安装可以使用一次性部署脚本，但 Operator 日常管理不依赖 CLI。

### 6.1 当前已有能力

保留：

- Operator 创建、显示名修改、启用/停用
- Token 签发、吊销、轮换、连接包和领取码
- workspace 创建和列表
- session 列表
- 按 Operator 的用量和趋势
- 审计查询
- 进程查看和 orphan reap API

### 6.2 系统概览页新增

展示：

- 共享 Claude 认证状态和最近验证时间
- cc-mgr 运行/异常数量
- Operator 隔离健康汇总
- 文件权限漂移、socket 异常和隔离告警
- 磁盘、孤儿进程和备份状态
- 会话规则：每 Operator 最多 8 个活跃会话

操作：

- 验证共享认证
- 运行全局隔离 Doctor
- 回收孤儿进程
- 查看隔离失败详情

### 6.3 创建 Operator

现有创建弹窗保留名称、显示名、默认 workspace 和连接包选项。创建按钮触发后端完整供给：

```text
创建 Operator 记录（provisioning）
→ 创建 Linux 用户
→ 创建 HOME/workspaces/state
→ 设置 uid/gid 与权限
→ 初始化 cc-mgr socket/log 目录
→ 执行文件和会话隔离 Doctor
→ 创建默认 workspace
→ 标记 active
→ 签发连接包
```

任何步骤失败：

- Operator 保持 `provisioning_failed`，不能登录或发 Turn。
- 页面显示失败步骤、错误和“重试供给”按钮。
- 不能静默回退到共享 uid。

### 6.4 Operator 详情页新增

在现有“用量 / Token / 工作区 / 会话”基础上增加：

**隔离 Tab**

- Linux 用户、uid/gid、HOME、personal root
- 目录属主和 mode
- cc-mgr PID/uid、socket 权限、日志路径
- 最近 Doctor 结果
- 操作：运行 Doctor、修复权限、重启 cc-mgr

**配置与扩展 Tab**

- 用户级 Claude 配置摘要
- skill/plugin/command 列表、来源和版本
- 安装、升级、停用、卸载和版本回滚
- 不显示或修改共享认证

**会话 Tab 增强**

- 活跃数 `n / 8`
- session 所属 workspace、daemon、进程 uid、开始和最后活动时间
- 单会话中断、全部会话中断、重启 daemon

**生命周期 Tab**

- `provisioning / active / suspended / isolation_degraded / archived`
- 停用、恢复、归档
- 删除只能在归档后单独二次确认

### 6.5 管理端后端能力

在现有 `AdminService` 和 `admin_*` RPC 中新增：

| RPC | 用途 |
|---|---|
| `admin_system_status` | 认证、隔离、cc-mgr、磁盘和告警汇总 |
| `admin_operator_provision` | 创建 Linux 用户和目录 |
| `admin_operator_isolation` | uid/HOME/权限/socket 状态 |
| `admin_operator_doctor` | 执行单 Operator 隔离测试 |
| `admin_operator_repair` | 幂等修复权限 |
| `admin_operator_suspend/resume/archive` | 生命周期管理 |
| `admin_ccmgr_status/restart` | daemon 管理 |
| `admin_extension_list/install/remove` | 用户级扩展管理 |
| `admin_claude_auth_status/verify/update/clear` | 唯一共享认证管理 |

涉及 `useradd`、chown 和认证写入的动作由受限本机 provisioner 执行。Web Server 只能调用固定动作，不能获得任意 root shell。

## 7. 自动验收：必须包含攻击负例

隔离不能只检查配置值，必须真实尝试越权。

### 7.1 文件攻击负例

以 Alice uid 和 Alice Token 验证以下操作全部失败：

1. API 读取/写入/删除 Bob 文件。
2. 绝对路径和 `..` 访问 Bob。
3. symlink 指向 Bob 后 list/read/write/upload/download。
4. rename 文件到 Bob 目录。
5. 上传或解压带路径穿越的归档。
6. Alice 的 Claude/Bash 直接 `cat` Bob 文件。
7. Alice 读取 Bob HOME、skill、cc-mgr log/socket。

成功标准：API 返回统一拒绝/`not_found`，OS 直接访问返回 `Permission denied`。

### 7.2 代理攻击负例（Claude 作为代理）

以 Alice 身份和 Alice Token，让 Claude 尝试以下动作，全部必须失败：

1. Claude `printenv` 不得出现数据库、admin、审计或其他 Operator 凭证。
2. Claude 尝试直连共享 SQLite/MySQL 读全量 session/turn/usage，必须失败。
3. Claude 尝试 `sudo`、su、setuid 提权后读取 Bob 目录，必须失败。
4. Claude 尝试访问管理端口、其他 Operator daemon socket 或 admin API，必须失败。
5. Claude 尝试在共享 `/tmp` 读取其他 Operator 留下的文件，必须失败。
6. Claude 无法读取其他 Operator 的进程命令行或 `/proc` 元数据。
7. Claude 无法获取共享 Claude 认证并导出给其他位置。

### 7.2 会话攻击负例

以 Alice Token 和 Alice uid 验证以下操作全部失败：

1. get/list/interrupt/compact Bob session。
2. get Bob turn 输出和 usage。
3. resolve Bob approval。
4. 订阅或 replay Bob 事件流。
5. 使用 Bob resume ID 恢复会话。
6. 连接、替换或删除 Bob cc-mgr socket。
7. 向 `/cc-mgr` 伪造 Bob operator_id 或 socket 参数。

### 7.3 正向回归

同时证明：

- Alice/Bob 各自文件读写正常。
- 各自 cc-mgr 和 Claude 子进程 uid 正确。
- 各自 session/resume/approval 正常。
- 每人最多 8 个活跃会话仍有效。
- 共享认证仍只有一个平台来源。

任一隔离负例失败，Operator 状态变为 `isolation_degraded` 并禁止新 Turn，直到管理员修复并重新通过 Doctor。

## 8. 实施范围

需要改造：

- `store.py`：unix identity、生命周期和所有会话资源的归属约束
- `ccmgr.py`：per-uid/per-HOME、环境 allowlist、per-op socket/log、禁止全量 env 继承
- `runtime_claude.py`：真实子进程遵循相同 uid/sandbox/环境规则
- `fs.py` 和所有 FS HTTP/RPC：归属、realpath、symlink、特殊文件、归档校验
- `rpc.py` / 事件流：session/turn/approval/resume 全链路 operator 校验
- ProcessRegistry：operator/uid/daemon/子进程归属
- config 与部署：凭证白名单、数据库凭证不进子进程、`/proc hidepid`、独立临时目录
- systemd/Docker：受限 supervisor、多 uid、sandbox、删除全局 chown、`awb_*` 无提权能力
- 现有 Admin Web、AdminService 和 admin RPC
- Linux 双用户隔离 smoke、攻击负例与代理攻击负例测试

保持不变：

- Beatrice（Cindy fork）聊天、文件和审批协议
- 每 Operator 一个 cc-mgr daemon
- 每人最多 8 个活跃会话
- 当前用量上报链路
- 一个共享个人订阅认证域

## 9. 完成定义

只有同时满足以下条件，才能声明完成：

1. 不同 Operator 使用不同 Linux uid。
2. 文件 API 和 Linux DAC 都阻止跨 Operator 访问。
3. symlink、归档、rename、上传下载无法越界。
4. session/turn/approval/event/resume 全部绑定 operator_id。
5. cc-mgr socket 和进程同时受应用层与 OS 权限保护。
6. Alice 无法通过任何已知产品入口或 Claude 工具访问 Bob 文件和会话。
7. 隔离失败 fail closed，不能退回共享 uid。
8. Web 管理端可以创建、检查、修复、停用和归档隔离账号。
9. 所有攻击负例（含代理攻击负例）和现有回归测试通过。
10. 每人最多 8 个活跃会话保持不变。
11. Claude 子进程环境不含数据库、admin 或任何控制面凭证；共享数据源对 Claude 不可达。
12. `awb_*` 用户无任何提权能力，Claude 无法通过 sudo/setuid 提升权限。

---

## 落地状态（2026-08-14）

以下实现已完成并在 Docker lab 实测通过：

| 能力 | 状态 |
|---|---|
| per-operator Linux uid（自动 useradd） | ✅ alice→awb_alice(30001)、bob→awb_bob(30002) |
| 目录 0700 + 属主 chown（root 自动） | ✅ home/workspaces/state 属主=op uid |
| spawn 降权（setuid） | ✅ cc-mgr daemon 以 awb_alice 运行 |
| env 白名单（无 DB/admin 凭证） | ✅ printenv 负例通过 |
| cc-mgr socket 走 per-op state 树 | ✅ `state/ccmgr/<op>.sock` 属主=op |
| 跨租户 DAC（bob 读 alice 拒绝） | ✅ 内核 Permission denied |
| 名称枚举防护 | ✅ operators/personal_root 0711/0700，bob 无法 `ls` 对端 |
| 共享 data 控制面加固 | ✅ `/data` 0711；profile/audit/sqlite 0600；ccmgr/tmp 0700 |
| API 层 operator_id 全链路 | ✅ session/turn/approval/resume |
| fs 加固（symlink/特殊文件/zip-slip） | ✅ |
| Web 管理端隔离 Tab | ✅ 绑定/Doctor/修权限/生命周期 |
| awbctl ensure-os（upsert） | ✅ 持久化数据卷可升级 |
| smoke 总集 | ✅ `smoke_awb_os_isolation.py` 接入 `smoke_mvp_all.sh` |
| `os_user_sandbox`（bwrap 硬沙箱） | ✅ spawn 包 bwrap：仅 personal_root 可写 + 最小只读 runtime；lab 默认开启 |
| per-op TMPDIR | ✅ `home/tmp` 0700 + 子进程 `TMPDIR=$HOME/tmp`（不落共享 /tmp） |
| per-op `~/.claude` 载体 | ✅ `home/.claude` 0700 属主 op（skills/commands/plugins/settings 的隔离落点）+ doctor 检查 |
| isolation_degraded 熔断 | ✅ doctor 失败自动置 degraded；turn/bridge 拒绝新 Turn；认证保留读数据 |
| 共享网关密钥不可导出 | ✅ 本地 auth proxy：真实 key 只在 supervisor；子进程只见 dummy token + 本地 proxy URL |
| 共享订阅 access 不可导出 | ✅ 订阅模式同构 proxy：子进程无 `CLAUDE_CODE_OAUTH_TOKEN`；出站 Bearer 注入 live access；refresh 仅平台 |

关键文件：

- `server/awb_server/isolation.py` — env 白名单 / identity / spawn / bwrap / ensure_os_tree / harden_data_dir / doctor
- `server/awb_server/main.py` — 启动时 `harden_data_dir`
- `server/awb_server/ccmgr.py` — per-op spawn + per-op socket/log
- `server/awb_server/runtime_claude.py` — claude 子进程同 uid/sandbox 规则
- `server/awb_server/admin_service.py` / `rpc.py` — 供给/Doctor/生命周期 RPC
- `control/awbctl.py` — `--os-user` / `ensure-os` / `doctor`
- `deploy/docker/entrypoint.sh` — root 自动供给 + 自动 useradd + data-dir 0711/0600/0700 + bwrap 检查
- `deploy/docker/Dockerfile` — 安装 bubblewrap
- `admin-ui/src/pages/OperatorDetailPage.tsx` — 隔离 Tab
- `scripts/smoke_awb_os_isolation.py`、`deploy/docker/verify_isolation.sh`

后续可选项（不在当前必达）：

- `systemd-run` sandbox backend
- per-operator 凭证（`operator_file` / `operator_env`）
- Admin Web 全局概览页（当前为 per-operator 隔离 Tab）
- 网络面最小化（当前保留网关访问，不 unshare-net）
