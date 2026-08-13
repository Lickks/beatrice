# Plan: Operator → Linux 系统账号完全体隔离

> 状态：设计文档（未实施）  
> 日期：2026-08-13  
> 类型：计划 / 架构说明  
> 相关：[`CONTEXT.md`](CONTEXT.md)、[`plan-cindy-primary.md`](plan-cindy-primary.md)、[ADR-0003](adr/0003-app-protocol-not-ssh.md)  
> 范围：远程 **Claude Code 所在 Linux 服务器** 上的系统账号级隔离（文件、HOME、配置、用户级 skill/plugin、进程 uid）

---

## 0. 一句话

**产品身份仍是 Access Token → Operator；执行身份升级为每 Operator 绑定独立 Linux 用户，Claude/tmux 以该 uid 运行，HOME/`~/.claude`/用户级 skill 与 workspace 目录按账号彻底分家。**

这不是「路径沙箱假装多租户」，也不是最小闭环 demo，而是可上线的完全体：供给、数据模型、运行时、部署、凭证策略、审计、验收一起设计。

---

## 1. 背景与问题

### 1.1 今天实际隔离到哪

| 层 | 现状 | 强度 |
|---|---|---|
| 产品身份 | `Bearer token → Operator` | 硬 |
| 文件 API | `fs_*` 锁在 `personal_root/workspaces/*`，防 `..` | 硬（应用层） |
| 会话/Turn | DB 带 `operator_id` 过滤 | 硬（查询层） |
| 目录布局 | `data/operators/<name>/...` | 物理分目录 |
| Claude 进程 uid | **与 Server 同用户**（systemd/Docker 多为 `awb`） | 无 OS 隔离 |
| `HOME` / `~/.claude` | **全员共享 Server 环境** | 配置串号 |
| 用户级 skill/plugin | 落在共享 HOME 时互相可见 | 串号 |
| 凭证 | 进程级共享 `ANTHROPIC_*` | 共享商业身份 |
| tmux | 单 uid 下的 `awb-<session>` | 会话级，非账号 OS 级 |

结论：

- **API 层**：Alice 调不到 Bob 的 workspace/session（逻辑隔离已有）。
- **系统层**：若 Claude 以共享 uid 跑且 `bypassPermissions`，进程仍可能读到同机其他 personal_root；配置/plugin 更容易串。

主计划 Phase 5 已写明后续项：`per-operator 系统用户 / 目录 ACL（OS 级）`。本文即该条目的完全体方案。

### 1.2 本计划要回答的问题

1. 远程服务器上，能否用**系统账号**把不同 Operator 的文件、Claude 配置、插件/skill 隔开？
2. 怎样接进现有 AWB（Token、RPC、tmux、Docker lab），而不是改成 SSH 登录工作流？
3. 这和 Claude 官方封号/风控是什么关系？
4. 落地时改哪些模块、如何验收？

---

## 2. 目标与非目标

### 2.1 目标

1. **Operator ↔ Linux user 1:1 绑定**（可配置关闭，兼容旧部署）。
2. **独立 HOME**：每账号自己的 Claude 用户配置、用户级 skill/plugin、cache。
3. **独立 workspace 属主**：目录 DAC `0700`（或等价 ACL），Bob 在系统层读 Alice 失败，而不仅是 API 404。
4. **进程降权**：`turn` 触发的 Claude / tmux **必须以目标 Operator 的 uid** 运行。
5. **可选硬沙箱**：bwrap / systemd-run，进一步限制可见挂载与 `/tmp`。
6. **凭证策略可配置**：默认公司网关 inherit；可选 per-operator secrets。
7. **产品协议不变**：Cindy 仍只持 token；不把系统账号登录做成 Operator 主路径。
8. **可运维**：`awbctl` 供给、doctor、降级可观测、审计事件完整。

### 2.2 非目标

- 用 SSH / 系统密码登录替代 Access Token 产品流。
- 一 Operator 一容器编排网格（可作为后续 Shape B，非本文必达）。
- 保证「不会被 Claude 官方封号」。
- 在 Windows 上实现等价 uid 隔离（Windows 仅 demo / isolation off）。
- 改写 Cindy 云登录或非 AWB 本地 harness。
- 防止**同一 uid 内部**被恶意 prompt 破坏（那是 permission_mode / 沙箱策略问题，另论）。

---

## 3. 隔离能到什么程度

| 对象 | 系统账号完全体 | 说明 |
|---|---|---|
| 工作区文件 | ✅ | 不同 uid + `0700` |
| Claude 用户配置 | ✅ | 独立 `HOME` / `~/.claude` |
| 用户级 plugin / skill | ✅ | 装在各自 HOME；勿装系统全局私有插件 |
| 项目级 skill | ✅ | 跟 workspace 走，属主为 op |
| 会话 transcript / resume 文件 | ✅ | 落在 op 可写树内 |
| 进程属主 | ✅ | Claude/tmux = op uid |
| 进程列表互相可见 | ⚠️ | 默认同机可 `ps`；要更严需 hidepid/容器 |
| 网络出口 / 公网 IP | ❌ 默认共享 | 同机 NAT |
| Anthropic 订阅/商业身份 | ❌ 不自动分裂 | 取决于 key/seat 是否分户 |
| 内核 / 硬件指纹 | ❌ | 同机共享 |
| Server 管理面 | ⚠️ | supervisor/admin 仍可跨用户运维 |

**精确表述：**

- 对内（操作员互窥/互写）：可做到**接近全隔**。
- 对机器与官方账号身份：仍是共享底座，除非再做凭证分户与更强部署形态。

---

## 4. 目标架构

```text
Cindy（基本不变）
  Authorization: Bearer <access_token>
  /rpc  session_* turn_* fs_* skill_list
  /stream|/events
                 │
                 ▼
┌──────── awb-server（Linux 特权 supervisor）─────────┐
│  token → Operator(+ unix_user, home_dir, mode)       │
│  SQLite + audit = 控制面                              │
│  fs_* = 路径沙箱 + 组 ACL（可读业务树，禁 secrets）   │
│                                                      │
│  turn_start:                                         │
│    env = allowlist ⊕ HOME ⊕ 凭证策略                 │
│    spawn as uid=awb_<op>                              │
│      ├─ claude 直跑                                  │
│      └─ tmux(该 uid 的 server) + claude -p           │
│    可选 bwrap / systemd-run 限制挂载                  │
└──────────────────────┬───────────────────────────────┘
                       ▼
 /var/lib/awb/operators/alice/     uid=awb_alice  mode=0700
   home/           ← HOME，~/.claude，用户 skill/plugin
   workspaces/     ← Claude cwd
   secrets/        ← 可选 per-op 凭证 0600
   state/          ← tmux log 等
 /var/lib/awb/operators/bob/ ...
```

### 4.1 两条身份线（不要混）

| 线 | 是什么 | 给谁用 |
|---|---|---|
| **产品身份** | Access Token → Operator | Cindy、RPC 鉴权、会话归属 |
| **执行身份** | Linux `awb_<op>` uid/gid/HOME | Claude、tmux、文件属主 |

ADR-0003 仍然成立：远程主路径是应用协议，不是 SSH。  
OS 用户是 **执行面加固**，不是产品登录方式。

### 4.2 与现有代码的衔接点

| 环节 | 现状入口 | 完全体改造点 |
|---|---|---|
| 建账号 | `store.create_operator` / `awbctl operator create` | 可选创建系统用户、目录契约、chmod/chown |
| 元数据 | `operators` 表仅 name/root | 增 unix 绑定字段 + 迁移 |
| 起 Turn | `runtime_claude._run_claude` / `_run_claude_tmux` | per-uid spawn + env |
| tmux | `tmux_launcher.ensure_session` | 每 uid 独立 tmux server/socket |
| 技能列表 | `fs.list_claude_skills` 偏项目级 | 增加扫 `HOME/.claude`，禁止扫 supervisor HOME |
| 进程表 | `process_registry` | 记录 operator/unix_user，跨 uid 回收 |
| 部署 | 单用户 `awb` + Docker 全局 chown | supervisor + 多 uid；禁止抹属主 |

客户端（`@cindy/awb-remote` / desktop AWB 桥）**默认零阻塞改动**：仍只传 token 与 workspace 相对路径。

---

## 5. 目录与数据模型契约

### 5.1 磁盘布局

```text
{data_dir}/
  awb.sqlite3                 # 控制面，supervisor 可写
  audit.jsonl
  operators/
    <op_name>/                # personal_root
      home/                   # HOME
        .claude/              # 用户级配置 / plugin / skill / 状态
      workspaces/
        <ws_name>/            # Turn cwd
          .claude/            # 项目级 skill/commands（可选）
      secrets/                # 0600；默认禁止 fs_read
      state/
        tmux-logs/
```

权限基线：

- `personal_root`：属主 `awb_<op>`，`0700` 或「属主 rwx + 组 `awb-ops` 受限 rx」
- `secrets/`：`0600`，仅 op（及必要时 supervisor 写入供给工具）
- 系统 Claude 二进制：全局只读可执行，例如 `/usr/local/bin/claude`

### 5.2 SQLite `operators` 扩展

| 字段 | 含义 |
|---|---|
| `unix_user` | 如 `awb_alice` |
| `unix_uid` / `unix_gid` | 缓存，避免热路径反复查 |
| `home_dir` | 绝对路径，通常 `{personal_root}/home` |
| `isolation_mode` | `off` \| `os_user` \| `os_user_sandbox` |
| `credential_mode` | `inherit` \| `operator_file` \| `operator_env` |
| `created_unix` | 是否由控制面创建过系统用户 |

迁移策略：

- 旧行默认 `isolation_mode=off`，行为与今天一致。
- `awbctl operator provision-os <name>` 补绑定并 `chown` 树。

### 5.3 whoami 扩展（向后兼容）

```json
{
  "kind": "operator",
  "operator_id": "op_...",
  "name": "alice",
  "display_name": "Alice",
  "personal_root": "/data/operators/alice",
  "isolation": {
    "mode": "os_user_sandbox",
    "unix_user": "awb_alice",
    "home_dir": "/data/operators/alice/home"
  }
}
```

客户端可不解析；运维与后续 Settings 可展示。

---

## 6. 供给面（awbctl）

在 `control/awbctl.py` 扩展（执行这些命令的主机需具备 `useradd`/`chown` 等权限）：

| 命令 | 行为 |
|---|---|
| `operator create <name> [--os-user]` | DB + 目录；可选系统用户 |
| `operator provision-os <name>` | 已有 Operator 补 OS 绑定 |
| `operator deprovision-os <name> [--keep-data]` | 停会话、杀 tmux、锁定/删除系统用户（策略可配） |
| `operator show <name>` | 打印 unix 绑定与权限 |
| `operator doctor <name>` | 检查 uid、HOME、0700、claude、tmux、模式降级原因 |
| `credential set --operator <name> ...` | 写入 `secrets/` |
| `credential clear --operator <name>` | 回到 inherit |

系统用户约定：

- 名：`awb_<sanitized_op_name>`
- 无交互登录密码
- shell：`nologin` 或仅供 `runuser` 的受限壳
- 附属组：`awb-ops`（供 supervisor FS RPC 组 ACL，若采用该方案）

---

## 7. 运行时设计

### 7.1 新模块（建议）

`server/awb_server/isolation.py`：

- 解析 Operator 执行身份
- `build_turn_env(operator, session, turn)`
- `spawn_as_operator(cmd, cwd, env, operator)`
- `ensure_os_tree(operator)`
- `sandbox_wrap(...)`（可选）

### 7.2 环境变量契约

**os_user 模式必须设置：**

- `HOME=home_dir`
- `USER` / `LOGNAME=unix_user`
- `XDG_CONFIG_HOME` / `XDG_CACHE_HOME` 落到 HOME 下
- 精简 `PATH`（含 claude）
- 可选 `AWB_OPERATOR` / `AWB_SESSION_ID` 便于审计

**禁止：**无过滤的 `os.environ.copy()` 把 supervisor 全部秘密带进每个 turn。

**凭证模式：**

| mode | 行为 |
|---|---|
| `inherit` | 注入 Server 配置的公司/网关 `ANTHROPIC_*`（当前 lab 默认语义） |
| `operator_file` | 从该 op 的 `secrets/` 加载，仅子进程可见 |
| `operator_env` | 供给时写入的 op 级 env 映射 |

Audit / 日志不得打印 key。

### 7.3 Claude 启动

**direct 模式：** 以 op uid 对 `_build_claude_cmd(...)` 做 `Popen`（`user=` / setuid / `runuser -u` 可配置后端）。

**claude-tmux 产品模式（重点）：**

- 每个 uid 使用**自己的 tmux server**（`/tmp/tmux-<uid>/` 或显式 socket 路径）。
- `ensure_session` / `send-keys` / `capture-pane` 全部以该 uid 执行。
- turn 输出文件仍在 workspace，属主为 op。
- 日志目录改为 per-op，避免全局 `/tmp/awb-tmux-logs` 世界可读。

### 7.4 硬沙箱模式 `os_user_sandbox`

在降 uid 之后再包一层（可配置）：

- `systemd-run --uid --gid` + `PrivateTmp` + 最小 BindPaths
- 或 `bwrap --die-with-parent` 只挂载 home、workspace、必要只读系统路径与 claude 依赖

缺依赖时：**显式降级**到 `os_user` 并写 audit，禁止静默共 uid。

### 7.5 FS RPC 与 DAC

Server 若不再是文件属主，需二选一（推荐 A）：

- **A.** supervisor 在组 `awb-ops` 中，业务树组 ACL 允许控制面读写；`secrets/` 除外。
- **B.** 所有 `fs_*` 子进程化以 op 身份访问（更纯、更慢）。

同时保留现有 `resolve_under` 路径沙箱。  
`secrets/` 对普通 `fs_read` / download **黑名单**。

### 7.6 skill_list

- `project`：`workspace/.claude/skills|commands`（已有方向）
- `user`：`home_dir/.claude/skills|commands`
- **禁止**扫描 supervisor 的 `~/.claude`
- 客户端已有 AWB `skill_list` 通道，一般只需服务端返回正确 scope

### 7.7 ProcessRegistry / 中断 / 回收

- 记录 `operator_id`、`unix_user`、tmux socket
- interrupt 能终止 direct 子进程与 tmux 内 turn
- orphan reaper 具备跨 uid 杀权（`CAP_KILL` 或等价），且不得误杀无关进程

### 7.8 permission_mode 说明

OS 隔离解决的是**跨用户**边界。  
`AWB_CLAUDE_PERMISSION_MODE=bypassPermissions` 仍只表示**该 uid 内**工具是否自动批准；不能替代跨账号隔离，也不应在文档里伪装成安全边界。

---

## 8. 配置面

建议新增（TOML / env / `config.py`）：

| 项 | 含义 | 建议默认 |
|---|---|---|
| `isolation_enabled` | 总开关 | Linux 生产 true；Windows false |
| `isolation_default_mode` | `off` / `os_user` / `os_user_sandbox` | `os_user_sandbox`（可降级） |
| `isolation_user_prefix` | 系统用户前缀 | `awb_` |
| `isolation_spawn_backend` | `setuid` / `runuser` / `sudo` / `auto` | `auto` |
| `isolation_sandbox_backend` | `none` / `bwrap` / `systemd-run` / `auto` | `auto` |
| `credential_default_mode` | 凭证策略 | `inherit` |

---

## 9. 管理员控制面与责任边界

系统账号隔离不能只写成运行时能力，还必须明确：**宿主机管理员准备什么、AWB 自动完成什么、日常从哪里管理、失败时谁负责恢复。**

管理入口分为两层：

| 管理层 | 入口 | 适用范围 |
|---|---|---|
| **宿主机管理** | root/sudo、systemd、Docker、系统包管理器 | 首次部署、系统依赖、能力授权、磁盘/网络/备份 |
| **AWB 控制面** | `awbctl`（主入口）+ admin API（观察/应急） | Operator、Token、OS 绑定、凭证、隔离状态、进程与审计 |

普通 Operator 不接触 Linux 密码、sudo 或 SSH；仍只拿 Cindy 连接包。Linux 用户是内部执行身份，不是交付给用户的登录账号。

### 9.1 责任矩阵

| 事项 | AWB 程序自动做 | 管理员必须决定/手动做 |
|---|---|---|
| 安装依赖 | `doctor` 检查并给出缺项 | 安装 Python、Claude CLI、tmux、bwrap/systemd、ACL 工具 |
| 创建 Operator | 写 DB、建 personal_root、生成目录 | 指定账号名、显示名、隔离模式 |
| 创建 Linux 用户 | `awbctl --os-user` 调用受控 provisioner，`useradd`、分配 uid/gid | 授权 AWB 使用 provisioner；决定 uid 段、命名前缀、保留策略 |
| 目录权限 | 自动 mkdir/chown/chmod/ACL，验证属主 | 选择数据盘、挂载参数、备份账号权限 |
| Claude HOME | 自动创建 `home/.claude`，运行时注入 HOME/XDG | 决定哪些配置、plugin、skill 是用户级或项目级 |
| Claude 凭证 | 受限落盘、按策略注入，不写日志 | 选择公司共享通道、per-op key 或 seat；提供合法凭证 |
| Token | 签发、哈希保存、吊销、导出连接包 | 将连接包安全交给对应人员；决定轮换时机 |
| 会话/进程 | per-uid 启动、interrupt、orphan reap | 处理异常资源占用、宿主机容量与并发策略 |
| 隔离验证 | `operator doctor` + OS smoke | 审阅结果；不通过时不得对外宣称硬隔离 |
| 审计 | 写操作员、动作、进程、降级事件（脱敏） | 设定留存周期、日志归档与访问权限 |
| 备份恢复 | 提供一致性检查、导出/恢复辅助命令 | 配置真实备份系统、加密、异机恢复演练 |
| 升级 | schema migration、兼容检查、逐账号 doctor | 备份、维护窗口、批准升级/回滚 |

原则：**程序负责可重复、可校验的机械动作；管理员负责宿主机信任、凭证合法性、容量、备份和策略选择。**

### 9.2 首次部署：管理员只做一次的宿主机准备

管理员需要完成：

1. 准备受支持的 Linux 主机和专用数据盘，例如 `/var/lib/awb`。
2. 安装系统级只读 Claude CLI、tmux、Python；启用硬沙箱时安装 bwrap 或确认 systemd-run 能力。
3. 创建 AWB supervisor 服务身份、`awb-ops` 管理组和预留 uid/gid 段。
4. 配置 systemd capability 或受限 sudoers/provisioner，使 AWB 只能执行规定的 useradd/chown/runuser/tmux 操作。
5. 配置 HTTPS 反向代理、防火墙、Server admin token、数据盘备份和日志归档。
6. 选择全局凭证策略：公司 API/gateway（`inherit`）或强制 per-operator。
7. 运行全局检查与双用户隔离 smoke，全部通过后开放服务。

计划中的程序交付应提供：

```bash
sudo awbctl system doctor
sudo awbctl system bootstrap --data-dir /var/lib/awb --uid-range 30000:39999
sudo awbctl system verify-isolation
```

这些命令负责检测/创建确定性资源；**不自动安装系统包、不自动购买/登录 Claude 账号、不自动改防火墙或云安全组。**

`system bootstrap` 必须幂等：重复执行只修复缺失资源，不重写已存在 uid、不覆盖凭证、不重新签发 Token。

### 9.3 开通一个账号：管理员工作流

推荐唯一入口：

```bash
sudo awbctl operator create alice \
  --display-name Alice \
  --os-user \
  --isolation os_user_sandbox \
  --credential-mode inherit

sudo awbctl operator doctor alice
awbctl token issue --operator alice --profile --server-url https://awb.example.com
```

程序应自动完成：

1. 在事务中创建 Operator 行并保留可回滚状态。
2. 创建 `awb_alice`，分配保留 uid/gid，禁止密码登录。
3. 创建 home/workspaces/secrets/state，设置属主、mode 与 ACL。
4. 初始化最小 Claude 用户目录，但不复制其他用户的 `~/.claude`。
5. 写入 Operator ↔ unix identity 绑定并执行 doctor。
6. 仅在 doctor 通过后允许签发生产连接包；失败则标记 `provisioning_failed`，不静默退回共享 uid。

管理员只需要决定：显示名、隔离等级、凭证模式、初始配额/模型策略，并安全交付连接包。

### 9.4 Claude 配置、plugin 与 skill 如何管理

管理范围必须分层，避免管理员把所有内容塞进系统全局目录：

| 配置层 | 位置 | 管理者 | 适用内容 |
|---|---|---|---|
| 平台基线 | AWB 只读模板/策略目录 | 管理员 | 组织必装插件、统一安全策略、允许列表 |
| 用户级 | `<personal_root>/home/.claude/` | 管理员通过 awbctl；可授权 Operator 通过受控 API | 个人 plugin、skill、command、偏好 |
| 项目级 | `<workspace>/.claude/` | Operator | 仅该项目使用的 skill/command |

计划中的管理命令：

```bash
awbctl config show --operator alice
awbctl config set --operator alice --file alice-settings.json
awbctl skill list --operator alice --scope user
awbctl skill install --operator alice --source ./skills/code-review
awbctl skill remove --operator alice code-review
awbctl plugin list --operator alice
awbctl plugin install --operator alice <approved-plugin>
awbctl plugin remove --operator alice <plugin>
```

程序负责：以目标 uid 写入、校验来源/结构、原子替换、记录审计、失败回滚、刷新 skill cache。管理员负责：批准来源、版本和组织基线。

禁止管理员手工 `cp -r /root/.claude` 到用户 HOME；这会复制登录态、设备状态和不该共享的 secrets。跨账号分发 skill/plugin 必须走模板或 awbctl，只复制明确允许的配置项。

### 9.5 凭证管理

#### 共享公司通道（默认）

管理员在 Server 受限配置中设置公司 API/gateway 凭证；AWB 仅把 allowlist 中的 `ANTHROPIC_*` 注入 turn。Operator HOME 不保存全局 key。

#### Per-operator

```bash
sudo awbctl credential set --operator alice --stdin --mode operator_file
sudo awbctl credential test --operator alice
sudo awbctl credential rotate --operator alice --stdin
sudo awbctl credential clear --operator alice
```

要求：

- stdin/文件描述符输入，不把 secret 放命令行参数或 shell history。
- 文件 `0600`，audit 只记 fingerprint/版本，不记明文。
- rotate 原子切换；旧凭证可设置短暂回滚窗口。
- 凭证失败只影响该 Operator，不自动回退到个人/共享登录态，除非管理员明确修改策略。

### 9.6 日常管理

管理员日常使用 `awbctl`，不直接进 SQLite、不手工改目录属主：

```bash
awbctl operator list --with-isolation
awbctl operator show alice
awbctl operator doctor alice
awbctl session list --operator alice
awbctl process list --operator alice
awbctl audit list --operator alice --since 24h
awbctl quota show --operator alice
```

建议状态模型：

| 状态 | 能否登录/发 Turn | 用途 |
|---|---|---|
| `provisioning` | 否 | OS 用户和目录正在创建 |
| `active` | 是 | 正常 |
| `suspended` | 否 | 临时停用；保留数据 |
| `isolation_degraded` | 默认否 | doctor/运行时发现隔离降级，等待管理员处理 |
| `deprovisioning` | 否 | 正在回收 |
| `archived` | 否 | 数据归档，系统用户锁定/删除 |

隔离降级应 fail closed：生产模式下不能因为 runuser/bwrap 失败而退回 Server 共享 uid 继续执行。

### 9.7 停用、离职与删除

标准流程：

```bash
awbctl operator suspend alice --reason "offboarding"
awbctl token revoke-all --operator alice
awbctl session interrupt-all --operator alice
sudo awbctl operator archive alice --export /backup/awb/alice-YYYYMMDD.tar.zst
sudo awbctl operator deprovision-os alice --keep-data
```

程序负责：先拒绝新 Turn、吊销 token、停止进程/tmux、做一致性检查、生成 manifest/checksum、锁系统用户。管理员负责确认数据保留期和最终销毁。

删除必须是独立二阶段操作：`archive` 后经过保留期，再 `purge --confirm <operator-id>`；不得把「停用」实现成即时删 HOME。

### 9.8 巡检、告警与审计

程序应周期巡检：

- DB 中 uid/gid 与 `/etc/passwd` 是否一致。
- personal_root/HOME/workspace 属主和 mode 是否漂移。
- tmux/Claude 进程实际 uid 是否匹配 Operator。
- sandbox backend 是否仍可用。
- 是否出现跨 personal_root 的拒绝访问、异常绝对路径或降级事件。
- secrets 权限、Token 吊销、孤儿进程和磁盘配额。

管理员需要配置告警出口与阈值：磁盘、并发、凭证失败、隔离降级、重复启动失败、异常审计量。

关键 audit 事件：

`operator.provisioned`、`operator.suspended`、`unix_identity.changed`、`credential.rotated`、`isolation.degraded`、`turn.spawned(uid=...)`、`cross_root.denied`、`operator.archived`。

### 9.9 备份与恢复

备份必须同时覆盖：

1. SQLite（事务一致快照）。
2. `operators/<op>/` 数据树（保留 uid/gid 或记录映射 manifest）。
3. 审计日志。
4. 加密后的 per-op secrets（若启用；可单独密钥管理）。
5. 平台配置和组织级 skill/plugin 模板。

恢复流程不能盲目按旧 uid 写回：先恢复 Operator 元数据，再通过 provisioner 重建/映射系统用户，最后按 manifest 修复属主并执行 doctor + OS isolation smoke。

管理员至少每季度做一次异机恢复演练；程序提供 `backup verify` / `restore doctor`，但不会替代真实备份基础设施。

### 9.10 管理界面范围

首版以 **awbctl 为权威管理面**：可审计、易自动化、适合 root/sudo 边界。现有 admin HTTP API 继续承担进程观察与应急，不直接暴露 `useradd`、凭证明文或任意 shell。

后续可做 Admin Web/UI，但只调用受控管理 API，并至少具备：

- Operator 列表、状态、隔离健康、uid/HOME 展示。
- 开通/停用/归档审批流。
- Token 元数据与吊销（不回显旧明文）。
- skill/plugin 清单与来源。
- 凭证状态/fingerprint（不显示 secret）。
- 会话/进程、配额、审计、告警。

Admin UI 不是本完全体的前置依赖；**CLI + admin API + audit** 必须先完整。

---

## 10. 部署形态

### 10.1 主路径：systemd 多用户 + 特权 supervisor

- Server 不再以「无特权单业务用户」假设跑全部 Claude。
- 使用具备最小 capability 集的 supervisor（`CAP_SETUID` / `SETGID` / `KILL` 等，具体以实现与安全评审为准）。
- `awbctl operator create --os-user` 纳入上机手册。
- 适合与现网「Linux + tmux + Claude CLI」产品路径一致。

### 10.2 Lab 路径：单容器多 uid（强化现有 Docker，而非假隔离）

- 镜像内可建多个 `awb_*` 用户。
- **禁止** entrypoint `chown -R awb:awb /data` 破坏多属主。
- 按树 chown；以 supervisor 启 Server。
- 现有 Docker smoke 升级为双 uid 断言。

说明：当前 compose 单 `awb` + 共享 `ANTHROPIC_*` **不能**宣称 OS 隔离；本计划落地前 lab 仍只证明引擎链路。

### 10.3 后续可选 Shape B（非本文必达）

- 一 Operator 一容器 / userns。
- 更强，但要动网关与元数据面，超出「系统账号完全体」主路径。

### 10.4 Windows

- 强制 `isolation_enabled=false`
- 保留 demo / 本机开发
- OS 级断言测试 skip

---

## 11. 凭证策略与官方封号关系

这两件事正交，文档必须写清，避免实现时误宣传。

| 问题 | 结论 |
|---|---|
| 系统账号隔离会不会**因为 useradd 本身**被封？ | 不会。官方不针对「Linux 多用户目录」。 |
| 能否靠多 Linux 用户把**一个个人订阅**洗成多个合法身份？ | **不能。** 底层仍是同一凭证/出口时，风控侧仍可能视为共享。 |
| 真正抬高风险的是什么？ | 个人消费级登录态多人高并发共享、账号池、转售式用法、明显滥用。 |
| 相对稳妥姿势 | 公司合规 API / Team·Enterprise + OS 隔离做数据边界；敏感场景 per-op key/seat。 |

**本计划默认：**

1. 数据与配置互不可见 → 靠 OS 用户隔离交付。
2. 商业身份 → `inherit` 公司通道或显式 per-op secrets，不在隔离开关里「顺便解决封号」。
3. 不在任何对外文案中写「隔离后不会封号」。

---

## 12. 客户端影响

| 项 | 结论 |
|---|---|
| 连接包 | 不变：`server_url` + `access_token` + operator 展示名 |
| 聊天 / 文件 / 审批 | 协议不变 |
| skill 面板 | 继续走 Server `skill_list`；用户级 skill 由 Server 按 HOME 汇总 |
| 必改代码 | **默认无** |
| 可选 | Settings 展示 isolation 状态；切换 profile 时清 skill 缓存 |

---

## 13. 测试与验收

### 13.1 保留

- `smoke_fs` / `smoke_awb_alice_bob` / hardening / 现有 turn·stream 合同

### 13.2 新增（Linux）

`scripts/smoke_awb_os_isolation.py` → `SMOKE_AWB_OS_ISOLATION_OK`

至少覆盖：

1. alice/bob 落盘文件 `st_uid` 不同
2. 以 bob 系统身份直接读 alice workspace **失败**（DAC，不只 API）
3. 各自 `HOME/.claude` 写入不串读
4. `skill_list` 的 user scope 仅见自己
5. tmux 按 uid 分 server/socket
6. `inherit` 下子进程可见允许的凭证；secrets 不进 audit 明文
7. 缺 capability 时降级可观测，而不是静默共 uid

Docker lab：双用户实跑纳入 `smoke_awb_tmux_docker` 升级版或独立脚本。

### 13.3 完成定义（DoD）

1. provision-os 后 alice/bob 为不同 Linux uid
2. Turn 中 Claude/tmux 进程 uid 正确
3. HOME 配置与用户级 skill 互不可见
4. 跨用户直读文件 DAC 失败
5. API 双人 smoke + OS smoke 在 Linux/Docker lab 通过
6. `inherit` 与 `operator_file` 均有文档与验证路径
7. 降级路径写 audit

---

## 14. 实施分期（同一完全体的施工顺序）

> 分期只为施工与 commit 粒度；**不以 Phase I 冒充完全体交付**。

### Phase I — 模型与供给

- DB 迁移与 Operator 字段
- 目录契约
- `awbctl` create/provision-os/show/doctor/credential
- Docker entrypoint 去掉错误全局 chown
- ADR/runbook 初稿挂钩

### Phase II — 运行时降权

- `isolation.py`
- `_run_claude` / `_run_claude_tmux` / `TmuxLauncher` per-uid
- env allowlist + 凭证模式
- ProcessRegistry / interrupt / reap
- skill_list user HOME
- FS secrets 黑名单 + 组 ACL 策略

### Phase III — 硬沙箱与部署

- bwrap 或 systemd-run 后端
- systemd unit 最小 capability
- Docker lab 双 uid
- auto 降级 + audit 事件

### Phase IV — 验收与硬化

- OS smoke 接入总集（Linux）
- 负例：跨读、串 HOME、错误降级
- 故障手册
- 并发双用户粗测

建议 commit 粒度（与仓库约定一致）：schema+ctl / runtime+tmux / deploy / smoke+docs 分开。

---

## 15. 风险与缓解

| 风险 | 缓解 |
|---|---|
| supervisor 无 SETUID 能力 | doctor 失败；拒绝宣称 os 模式；文档写清部署前提 |
| tmux 多 uid 行为复杂 | 封装 per-uid socket；单测 + docker 实跑 |
| FS RPC 与 0700 冲突 | `awb-ops` 组 ACL；secrets 黑名单 |
| 旧 entrypoint 全局 chown | 删除该逻辑并加回归 |
| 共 uid 被误当成已隔离 | whoami/doctor/audit 暴露真实 mode |
| 共享 API key 风控被误解 | 第十章固定话术；实现与文档同步 |
| Windows CI 噪声 | isolation skip |

---

## 16. 文档交付与后续动作

### 16.1 本文定位

- 本文是**设计/实施计划文档**，本身**不包含代码改动**。
- 实施前建议另补正式 ADR：`docs/adr/0004-operator-os-user-isolation.md`（决策记录版，可从本文压缩）。
- 实施时应回写：`plan-cindy-primary.md` Phase 5 OS 条目、`CONTEXT.md` 术语（Execution Identity / Operator Home）、`runbook-server.md` 操作步骤。

### 16.2 建议术语（写入 CONTEXT 时）

**Execution Identity**  
Operator 在服务器上运行 Claude/tmux 时使用的 Linux 用户身份。  
_Avoid_: 用系统登录替代 Access Token

**Operator Home**  
该 Operator 的 `HOME`，承载 Claude 用户配置与用户级 skill/plugin。  
_Avoid_: 共享 server 进程 HOME

---

## 17. 总结

| 问题 | 答案 |
|---|---|
| 能不能按系统账号隔离？ | 能，且是正确增强方向 |
| 文件 / 配置 / skill 能否分家？ | 能：uid + HOME + 用户级安装路径 |
| 是否「全部隔离」？ | 数据与执行面接近全隔；机器出口与官方订阅身份默认共享 |
| 和封号关系？ | 隔离解决互窥；封号看凭证与使用模式，二者正交 |
| 产品路径变不变？ | 不变：仍是 Token 应用协议；OS 用户只做执行面 |
| 下一步？ | 评审本文 → 写 ADR-0004 → 按 Phase I–IV 实施（另开任务，不在本文范围） |

---

## 附录 A — 与现状文件映射（实施时）

| 区域 | 路径 |
|---|---|
| Store / Operator | `server/awb_server/store.py` |
| Runtime | `server/awb_server/runtime_claude.py` |
| Tmux | `server/awb_server/tmux_launcher.py` |
| FS / skills | `server/awb_server/fs.py` |
| RPC | `server/awb_server/rpc.py` |
| Config | `server/awb_server/config.py` |
| 控制面 | `control/awbctl.py` |
| systemd | `deploy/systemd/awb-server.service` |
| Docker | `deploy/docker/Dockerfile`, `entrypoint.sh`, `docker-compose.yml` |
| 双人 API smoke | `scripts/smoke_awb_alice_bob.py` |
| 计划主文档 | `docs/plan-cindy-primary.md` |

## 附录 B — 一页决策表

| 决策项 | 选择 |
|---|---|
| 产品登录 | Access Token（不变） |
| 执行隔离 | Linux user per Operator |
| 配置隔离 | per-op HOME |
| 产品引擎 | claude-tmux 仍为主路径，但 per-uid |
| 硬沙箱 | 可配，默认追求 os_user_sandbox |
| 凭证默认 | inherit 公司通道 |
| 客户端 | 默认不改协议 |
| Docker lab | 单容器多 uid，禁止全局 chown |
| 多容器 mesh | 非必达后续项 |
