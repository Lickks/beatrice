# Claude 层隔离（期望实现）

> 状态：目标设计  
> 日期：2026-08-14  
> 范围：Claude Code / cc-mgr 运行时的 **用户态隔离**  
> 相关：`docs/plan-operator-os-isolation.md`（OS / 应用 / 沙箱总计划）、`docs/CONTEXT.md`

## 1. 目标

多 Operator 共用一台 AWB Server 时，**Operator A 的 Claude 用户态**不得读写或控制 **Operator B 的 Claude 用户态**。

本文定义 **期望的 Claude 层实现**：Claude 进程实际会读到、写到、恢复到、加载到的状态面应如何切开。  
不描述现状完成度，不枚举“已经做了什么”。

完成时必须成立：

```text
每个 Operator 的 Claude 只看见自己的：
  HOME + workspace + session/resume + plugin/skill/command
  + settings / MCP / hooks / memory + TMP / cache + env 可见面
```

宿主机 root、AWB supervisor、Admin 控制面按职责管理，不属于租户互访。

## 2. 边界与非目标

### 2.1 在范围内

- Claude Code 与 cc-mgr daemon 的用户态状态
- per-operator `HOME` / workspace / state 目录布局
- skill / command / plugin / settings / hooks / MCP
- transcript、resume、本地 session 记录
- Claude 进程环境变量可见面
- approval / canUseTool 运行时归属
- 共享订阅认证对 Claude 用户态的不可导出边界

### 2.2 不在本文展开

- AWB token 签发、DB schema、Admin Web 全量 RPC 设计
- Docker / systemd 部署手册（只列 Claude 相关约束）
- 客户端 Beatrice 本机 UI 缓存（仅作互补约束；底座为 Cindy fork）

### 2.3 产品策略（期望保持）

```text
所有 Operator 共用一个 Claude 个人订阅 / 官方账号身份 / 额度池
每 Operator 一个 cc-mgr daemon
每 Operator 最多 5 个活跃会话
```

共享的是 **平台认证域**，不是共享 `~/.claude` 用户态目录。

## 3. 核心模型：Claude 的用户态宇宙

Claude 运行时依赖两棵树 + 一个会话标识：

```text
HOME（用户级）
  ~/.claude/
    skills/
    commands/
    plugins/
    settings.json / settings.local.json
    MCP / hooks / memory / logs / 本地缓存 ...

workspace / cwd（项目级）
  .claude/
    skills/
    commands/
    ...
  CLAUDE.md
  业务源码与产物

session / resume
  Claude session_id / transcript
  由本 Operator 的 cc-mgr daemon + 本 HOME 历史共同支撑
```

期望隔离主轴：

```text
per-operator HOME
+ per-operator workspace
+ per-operator cc-mgr daemon / resume 绑定
+ 进程 env / TMPDIR 注入
+ 失败 fail-closed
```

只在 AWB 元数据里区分 `operator_id`，但 Claude 仍共用同一个 `HOME`，**不满足**本文件的完成定义。

## 4. 期望目录布局

每个 Operator 的 Personal Root：

```text
/data/operators/<op>/
  home/                         # Claude 进程 HOME
    .claude/                    # 用户级 Claude 状态
      skills/
      commands/
      plugins/
      settings.json
      ...
    tmp/                        # TMPDIR=$HOME/tmp
  workspaces/
    <ws-name>/                  # Claude cwd / 工程根
      .claude/                  # 项目级 skill/command 等
      CLAUDE.md
      ...
  state/
    cc-mgr.sock                 # 本 Operator daemon socket
    cc-mgr.log
```

启动时进程视图必须是：

| 项 | 期望值 |
|---|---|
| `HOME` | `/data/operators/<op>/home` |
| `cwd` | 当前 session 绑定的本 Operator workspace |
| `TMPDIR` | `/data/operators/<op>/home/tmp` |
| `USER` / `LOGNAME` | 对应 `awb_<op>`（OS 身份启用时） |
| cc-mgr socket | 仅本 Operator `state/` 下，权限 `0600` |

目录权限基线：

- `/data` 与 `/data/operators` → `0711`（可 traverse 已知路径，不可 `ls` 枚举）
- `personal_root` 与 `home/`、`workspaces/`、`state/` → `0700`（属主 = op uid）
- 控制面密钥/状态：`*-profile.json`、`audit.jsonl`、`awb.sqlite3` → `0600`
- 控制面目录：`ccmgr/`、`ccmgr-logs/`、`tmp/` → `0700`
- Operator 之间无组互读；禁止共享组“自觉”隔离

## 5. 隔离面：期望切法

### 5.1 以文件夹为主路径切开

下列状态天然落盘；期望用 **独立 HOME + 独立 workspace + 正确权限** 切开。

| 面 | 期望落点 | 期望切法 |
|---|---|---|
| 工程文件 | `workspaces/<ws>/...` | 每 Operator 独立 workspace 根 |
| skill | `~/.claude/skills`、`workspace/.claude/skills` | per-HOME / per-project |
| command | `~/.claude/commands`、`workspace/.claude/commands` | 同上 |
| plugin | `~/.claude/plugins` 及同类安装目录 | per-HOME |
| settings | `~/.claude/settings*.json` | per-HOME |
| hooks 配置与脚本 | HOME 或项目内 hook 路径 | 配置与脚本都在自己树内 |
| MCP 配置文件 | 用户/项目 MCP 配置 | per-HOME / per-project |
| CLAUDE.md / memory | 项目 `CLAUDE.md`、用户 memory | workspace + HOME |
| transcript / 本地历史 | HOME 下 Claude 会话记录 | per-HOME |
| 日志 / debug | `state/` 或 `~/.claude` 日志 | per-op 目录 |
| 用户级缓存 | HOME 或 `TMPDIR` | per-HOME + 独立 TMPDIR |

补充期望：

- 用户级扩展（skill/command/plugin）安装、升级、停用、卸载只作用于本 Operator HOME
- 项目级 `.claude/` 只属于该 workspace；workspace 必须属于当前 Operator
- 面向 Operator 的 skill/command 列表与扫描，只能看见本树内容

### 5.2 文件夹是载体，必须配套注入

只建目录不够。期望启动链路保证进程 **真的指到** 自己的树：

| 面 | 期望行为 |
|---|---|
| HOME 生效 | 启动 cc-mgr / Claude 时强制 `HOME=.../home`，禁止继承 supervisor HOME |
| cwd 生效 | turn / session 只能进入本 Operator 拥有的 workspace |
| TMP/cache | 强制 `TMPDIR=$HOME/tmp`，不使用世界可写共享 `/tmp` 作为默认落点 |
| OS DAC | 独立 uid，或至少目录互不可读；同 uid + 世界可读目录不算完成 |

### 5.3 不能只靠文件夹，必须额外机制

| 面 | 为什么 | 期望机制 |
|---|---|---|
| resume 绑定 | resume 是标识，不只是文件 | 绑定 `operator_id + session_id + workspace_id + daemon` |
| approval / canUseTool | 运行时 RPC 路由 | 仅本 Operator daemon / session 可 resolve |
| env 可见面 | Bash / `printenv` 读进程环境 | env allowlist；禁止全量继承 server 环境 |
| 共享订阅认证 | 平台资源，不进用户态 HOME | supervisor 受控注入；Operator 不可读 / 导出 / 改写 |
| cc-mgr 路由 | socket 可分文件，路由可被伪造 | token → operator → 本 daemon；客户端不可指定他人 socket |
| MCP 数据面 | 配置可分文件，后端可能共享 | MCP 目标与凭证不得成为跨 Operator 数据通道 |
| 路径穿越 | symlink / `..` / 归档 | realpath 校验；拒绝越界读写与解压 |

## 6. 不变量（期望始终成立）

### 6.1 文件与配置

1. A 的 Claude 不能读 / 写 B 的 `home/`、`workspaces/`、`state/`。
2. skill / command / plugin / settings / hooks / MCP 不得落在共享全局目录并被多人加载。
3. 项目级 `.claude/` 不得跨 Operator 归属使用。
4. symlink、rename、upload、解压不得把路径解析到其他 Operator 树外。

### 6.2 会话与 resume

1. Claude `resume_id` 只允许在同一 Operator、同一（或显式允许的）workspace、同一 daemon 语境恢复。
2. 仅持有 B 的 resume 字符串，A 不得恢复出 B 的上下文。
3. transcript / 本地历史随 HOME 隔离；AWB session 元数据也必须绑 `operator_id`。

### 6.3 运行时与审批

1. 每 Operator 独立 cc-mgr daemon；socket 仅本人可连。
2. approval / canUseTool 不得跨 Operator 放行。
3. 事件流、历史输出、interrupt / compact 不得跨 Operator。

### 6.4 环境与凭证

1. Claude / cc-mgr 环境仅 allowlist，不得出现：
   - `AWB_MYSQL_*` / DB DSN
   - `AWB_ADMIN_TOKEN` 及控制面密钥
   - 其他 Operator 的 token 或可利用路径密钥
2. 共享 Claude 认证：
   - 平台只维护一份
   - 不复制整棵认证目录到 Operator HOME
   - 不进连接包、普通日志、命令行明文
   - Operator 不能读取、导出、刷新、替换
3. 隔离或降权失败必须 **fail-closed**，禁止静默退回共享 server uid / HOME。

## 7. 期望的进程注入视图

```text
HOME       = /data/operators/<op>/home
cwd        = /data/operators/<op>/workspaces/<ws>
TMPDIR     = /data/operators/<op>/home/tmp
USER       = awb_<op>
LOGNAME    = awb_<op>
PATH       = 最小必要
ANTHROPIC_*= 平台受控网关凭证（仅在策略允许时）
CC_MGR_*   = 本 daemon 会话策略（idle / max live sessions 等）
```

明确不得注入：

```text
AWB_MYSQL_* / MYSQL_DSN
AWB_ADMIN_TOKEN
完整 server 环境
其他 Operator 的 HOME / socket / token
```

## 8. 期望运行时行为

### 8.1 供给（provision）

创建 Operator 时同步完成：

```text
创建 personal root
→ 创建 home / workspaces / state
→ 初始化 home/tmp
→ 设置属主与 0700/0600
→ 绑定 OS 身份（若启用）
→ 准备 cc-mgr socket/log 位置
→ 隔离自检通过后才允许发 Turn
```

任一步失败：Operator 不得进入可工作状态，不得退回共享 HOME。

### 8.2 启动 Claude / cc-mgr

1. 解析 token → operator  
2. 解析 session → 本 operator 的 workspace  
3. 确保本 operator 的 HOME / state 就绪  
4. 以本 operator 身份启动或复用本 daemon  
5. 仅注入 allowlist 环境  
6. Claude 只在本 cwd / 本 HOME 下工作  

### 8.3 扩展管理

Admin 或 Operator 管理 skill / plugin / command 时：

- 安装目标只能是该 Operator 的 HOME 或指定本属 workspace
- 列表、升级、停用、回滚不得扫到其他 Operator 树
- 不提供“安装到全局共享 Claude 目录供全员使用”的默认路径

### 8.4 resume / compact / interrupt

- 所有动作先校验资源属于当前 operator
- resume 必须同时满足 operator、session、workspace、daemon 约束
- compact / interrupt 不得作用到他人 session

## 9. 验收（按期望行为定义）

### 9.1 正向

- A / B 各自 Claude 读写自己的 workspace 正常
- 各自安装 skill / command / plugin 只出现在自己的 HOME 或本属 project
- 各自多轮 resume 正常
- 每 Operator 活跃会话上限独立生效
- 共享订阅可调用模型，但用户态目录不共享

### 9.2 负例（必须失败）

1. A 的 Claude 读 B 的 `home/.claude` 或 workspace  
2. A 加载 B 的 skill / command / plugin / settings  
3. A 使用 B 的 resume_id 恢复上下文  
4. A resolve B 的 approval  
5. A 的 Claude `printenv` 出现 DB / admin / 他人凭证  
6. A 连接 B 的 cc-mgr socket  
7. 通过 symlink / `..` / 解压把路径落到 B 的树  

成功标准：

- 应用层：统一拒绝或 `not_found`
- OS 层：`Permission denied`
- 会话类资源不额外泄露“是否存在”

任一隔离负例失败：该 Operator 应进入降级/熔断，禁止新 Turn，直到修复并通过自检。

## 10. 实施优先级（期望交付顺序）

### P0 — 文件夹主路径 + 注入

- per-op `HOME` / `workspaces` / `state` 与权限
- cc-mgr / Claude 强制 `HOME` + `cwd` + env allowlist
- skill / command / plugin / settings 全部落在 per-op 树
- resume 绑定 operator + session + workspace + daemon
- 独立 `TMPDIR`

### P1 — 运行时与防代理

- approval / 事件流严格本 daemon
- MCP / hooks 仅加载本树配置
- 共享认证不可进 HOME、不可被 Claude 导出
- path realpath / symlink 越界防护

### P2 — 硬化

- bwrap（`os_user_sandbox`）：仅 bind 本 `personal_root`（可写）+ 最小只读 `/usr`/`/lib`/证书/`/opt/awb/cc-mgr`；不挂其他 op、不挂 `/opt/awb/server`、不挂 `/data` 控制面
- Claude 视角正/负例一键 Doctor
- isolation_degraded 时禁止新 Turn

## 11. 完成定义

同时满足以下条件，才可声明 **Claude 层隔离完成**：

1. 不同 Operator 的 Claude 使用不同 HOME 与 workspace 树  
2. skill / command / plugin / settings / hooks / MCP 配置不跨人加载  
3. transcript / resume 不跨人恢复  
4. approval 与 cc-mgr 路由不跨人  
5. Claude 环境无控制面 / DB / 他人凭证  
6. 共享订阅认证对 Operator 用户态不可导出  
7. 文件夹越界与代理攻击负例通过  
8. 失败 fail-closed，不退回共享 HOME / uid  

## 12. 一句话

**期望实现 = 把 Claude 的用户态宇宙按 Operator 切开。**  
落盘状态用 `home/` + `workspaces/` + `state/` 做主隔离；  
resume、approval、env、共享认证在文件夹之外再钉运行时与注入边界。
