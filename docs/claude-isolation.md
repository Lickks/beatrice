# Claude 层隔离

> 状态：设计基线（与实现同步演进）  
> 日期：2026-08-14  
> 范围：Claude Code / cc-mgr 运行时的 **用户态隔离**  
> 相关：`docs/plan-operator-os-isolation.md`（OS/应用/沙箱总计划）、`docs/CONTEXT.md`

## 1. 目标

在多 Operator 共享一台 AWB Server 时，保证 **Operator A 的 Claude 用户态** 不能读写或控制 **Operator B 的 Claude 用户态**。

本文只谈 **Claude 层**：Claude 进程实际会读到、写到、恢复到、加载到的状态面。  
不重复展开 AWB 应用层 token/DB 全表设计；那些在 OS 隔离计划中覆盖。

“Claude 层隔离完成”指：

```text
每个 Operator 的 Claude 只看见自己的：
  HOME + workspace + session/resume + plugin/skill/command
  + settings/MCP/hooks/memory + TMP/cache + env 可见面
```

宿主机 root、AWB supervisor、Admin 控制面仍可按职责管理，不属于租户互访。

## 2. 边界与非目标

### 2.1 在范围内

- Claude Code 进程与 cc-mgr daemon 的用户态状态
- per-operator `HOME` / workspace / state 目录布局
- skill / command / plugin / settings / hooks / MCP 配置
- transcript、resume、本地 session 记录
- Claude 进程环境变量可见面
- approval / canUseTool 运行时归属
- 共享订阅认证对 Claude 用户态的不可导出边界

### 2.2 不在本文展开

- AWB token 签发、DB schema、Admin Web 全量 RPC
- Docker/systemd 部署细节（只列 Claude 相关约束）
- 客户端 Cindy 本机 UI 缓存（仅作互补说明）

### 2.3 当前产品策略（刻意不变）

```text
所有 Operator 共用一个 Claude 个人订阅 / 官方账号身份 / 额度池
每 Operator 一个 cc-mgr daemon
每 Operator 最多 8 个活跃会话（AWB_CC_MGR_MAX_LIVE_SESSIONS=8）
```

共享的是 **平台认证域**，不是共享 `~/.claude` 用户态目录。

## 3. 核心模型：Claude 的用户态宇宙

Claude 运行时主要依赖两棵树 + 一个会话标识：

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
  由 cc-mgr daemon + HOME 下历史共同支撑
```

因此 Claude 层隔离的主轴是：

```text
per-operator HOME
+ per-operator workspace
+ per-operator cc-mgr daemon / resume 绑定
+ 进程 env / TMPDIR 注入
```

只改 AWB 数据库里的 `operator_id`，但 Claude 仍共用同一个 `HOME`，**不算** Claude 层隔离。

## 4. 目标目录布局

每个 Operator 的 Personal Root：

```text
/data/operators/<op>/
  home/                         # Claude 进程 HOME
    .claude/                    # 用户级 Claude 状态（自动形成）
      skills/
      commands/
      plugins/
      settings.json
      ...
    tmp/                        # 建议：TMPDIR=$HOME/tmp
  workspaces/
    <ws-name>/                  # Claude cwd / 工程根
      .claude/                  # 项目级 skill/command 等
      CLAUDE.md
      ...
  state/
    cc-mgr.sock                 # 本 Operator daemon socket（0600）
    cc-mgr.log
```

启动约束：

| 项 | 值 |
|---|---|
| 进程 `HOME` | `/data/operators/<op>/home` |
| 进程 `cwd` | 当前 session 绑定的 workspace 路径 |
| 进程 `TMPDIR` | `/data/operators/<op>/home/tmp`（推荐） |
| 进程 `USER`/`LOGNAME` | 对应 `awb_<op>`（OS 隔离开启时） |
| cc-mgr socket | 仅本 Operator `state/` 下 |

目录权限基线（OS 隔离开启时）：

- `home/`、`workspaces/`、`state/` → `0700`
- 普通文件 → `0600`
- `cc-mgr.sock` → `0600`
- Operator 之间无组互读

## 5. 隔离面清单

### 5.1 可用文件夹直接隔离的面

这些状态天然落盘；**每人独立 HOME + workspace + 正确权限** 即可切开。

| 面 | 典型路径 | 隔离方式 |
|---|---|---|
| 工程文件 | `workspaces/<ws>/...` | per-op workspace 根 |
| skill | `~/.claude/skills`、`workspace/.claude/skills` | per-HOME / per-project |
| command | `~/.claude/commands`、`workspace/.claude/commands` | 同上 |
| plugin | `~/.claude/plugins` 及同类安装目录 | per-HOME |
| settings | `~/.claude/settings*.json` | per-HOME |
| hooks 配置与脚本 | HOME 或项目内 hook 路径 | 配置/脚本都在自己树内 |
| MCP 配置文件 | 用户/项目 MCP 配置 | per-HOME / per-project |
| CLAUDE.md / memory | 项目 `CLAUDE.md`、用户 memory 文件 | workspace + HOME |
| transcript / 本地历史 | HOME/state 下 Claude 会话记录 | per-HOME |
| 日志 / debug | operator state 或 `~/.claude` 日志 | per-op 目录 |
| 用户级缓存 | HOME 或 `TMPDIR` | per-HOME + 独立 TMPDIR |

> 当前 AWB skill 列表 API 主要暴露 **project** `workspace/.claude/`；  
> 用户级 `~/.claude` 通过 per-op HOME 隔离，不作为跨租户共享扫描面。

### 5.2 文件夹是载体、但必须配套注入的面

只建目录不够，进程必须 **指到** 自己的树：

| 面 | 额外要求 |
|---|---|
| HOME 生效 | 启动 Claude/cc-mgr 时写入 `HOME=.../home`，禁止继承 supervisor HOME |
| cwd 生效 | turn/session 使用本 Operator 拥有的 workspace 路径 |
| TMP/cache | 设置 `TMPDIR=$HOME/tmp`，避免世界可写 `/tmp` 互读 |
| OS DAC | 独立 uid 或至少目录不可互读；逻辑分目录但同 uid 且 0755 是假隔离 |

### 5.3 不能只靠文件夹的面

| 面 | 原因 | 额外机制 |
|---|---|---|
| resume 绑定 | resume 是标识，不只是文件 | 绑定 `operator_id + session_id + workspace_id + daemon` |
| approval / canUseTool | 运行时 RPC 路由 | 仅本 Operator daemon/session 可 resolve |
| env 可见面 | `printenv`/Bash 读的是进程环境 | env allowlist；禁止全量 `os.environ.copy()` |
| 共享订阅认证 | 平台资源，不进用户态 HOME | supervisor 受控注入；Operator 不可读/导出/改写 |
| cc-mgr 路由 | socket 文件可分，路由不能被伪造 | token → operator → 本 daemon；客户端不可指定他人 socket |
| MCP 数据面 | 配置可分文件，后端可能共享 | MCP 目标与凭证也不得跨 Operator 共用敏感端点 |
| 路径穿越 | symlink / `..` / 归档 | realpath 校验 + 拒绝越界 |

## 6. 不变量

### 6.1 文件与配置

1. Alice 的 Claude 不能读/写 Bob 的 `home/`、`workspaces/`、`state/`。
2. skill / command / plugin / settings / hooks / MCP 配置均不得落在共享全局目录并被多人加载。
3. 项目级 `.claude/` 只属于该 workspace；workspace 必须属于当前 Operator。
4. symlink、rename、upload、解压不得把路径解析到其他 Operator 树外。

### 6.2 会话与 resume

1. Claude `resume_id` 只允许在同一 Operator、同一（或显式允许的）workspace、同一 daemon 语境恢复。
2. 仅持有 Bob 的 resume 字符串，Alice 不得成功 `--resume` 出 Bob 上下文。
3. transcript / 本地历史随 HOME 隔离；AWB session 行也必须绑 `operator_id`。

### 6.3 运行时与审批

1. 每 Operator 独立 cc-mgr daemon；socket 仅本人可连（OS 权限 + 应用路由）。
2. approval / canUseTool 回调不得跨 Operator 放行。
3. 事件流、历史输出、interrupt/compact 不得跨 Operator。

### 6.4 环境与凭证

1. Claude/cc-mgr 环境仅 allowlist；不得出现：
   - `AWB_MYSQL_*` / DB DSN
   - `AWB_ADMIN_TOKEN` 及控制面密钥
   - 其他 Operator 的 token / 路径提示性密钥
2. 共享 Claude 认证：
   - 仅平台维护一份
   - 不复制整棵认证目录到 Operator HOME
   - 不进连接包、普通日志、命令行明文
   - Operator 不能读取、导出、刷新、替换
3. 隔离或降权失败必须 **fail-closed**，禁止静默退回共享 server uid/HOME。

## 7. 启动时必须注入的 Claude 进程视图

```text
HOME      = /data/operators/<op>/home
cwd       = /data/operators/<op>/workspaces/<ws>
TMPDIR    = /data/operators/<op>/home/tmp
USER      = awb_<op>          # OS 隔离开启时
LOGNAME   = awb_<op>
PATH      = 最小必要
ANTHROPIC_*= 平台受控网关凭证（若启用前缀放行）
CC_MGR_*  = 会话策略（idle / max live sessions 等）
```

明确 **不得** 注入：

```text
AWB_MYSQL_* / MYSQL_DSN
AWB_ADMIN_TOKEN
完整 os.environ
其他 Operator 的 HOME/socket/token
```

## 8. 与 AWB 现有实现的对应关系

| 能力 | 代码/位置 | Claude 层含义 |
|---|---|---|
| per-op HOME / env allowlist | `isolation.py` `build_child_env` | Claude 用户态根与可见 env |
| per-op 目录树 | `ensure_os_tree` → `home/workspaces/state` | 文件夹隔离骨架 |
| per-op cc-mgr daemon | `ccmgr.py` | 会话/审批/resume 运行时隔离载体 |
| Claude CLI/spawn env | `runtime_claude.py` | `-p` 路径同样走 allowlist + HOME |
| project skill/command 扫描 | `fs.py` `list_claude_skills` | 只扫 workspace `.claude/` |
| session/resume 持久化 | `store.py` sessions | AWB 侧绑定；须与 Claude resume 一致约束 |
| OS 总计划 | `docs/plan-operator-os-isolation.md` | uid/socket/沙箱/攻击负例 |

## 9. 验收要点（Claude 视角）

### 9.1 正向

- Alice/Bob 各自 Claude 读写自己的 workspace 正常
- 各自安装 skill/command/plugin 只出现在自己的 HOME/project
- 各自多轮 resume 正常，且不超过 8 活跃会话策略
- 共享订阅仍可调用模型，但用户态目录不共享

### 9.2 负例（必须失败）

1. Alice Claude 读 Bob `home/.claude` 或 workspace 文件  
2. Alice 加载 Bob 的 skill/command/plugin/settings  
3. Alice 使用 Bob 的 resume_id 恢复上下文  
4. Alice resolve Bob 的 approval  
5. Alice Claude `printenv` 出现 DB/admin/他人凭证  
6. Alice 连接 Bob 的 cc-mgr socket  
7. 通过 symlink/`..`/解压把文件写到 Bob 树

成功标准：

- 应用层：统一拒绝或 `not_found`
- OS 层：`Permission denied`
- 不得部分成功、不得泄露目标是否存在的多余信息（会话类资源）

## 10. 实施优先级（仅 Claude 层）

### P0 — 文件夹主路径 + 注入

- [ ] per-op `HOME` / `workspaces` / `state` 落地且权限正确
- [ ] cc-mgr / Claude 启动强制 `HOME` + `cwd` + env allowlist
- [ ] skill / command / plugin / settings 全部落在 per-op 树
- [ ] resume 绑定 operator + session + workspace + daemon
- [ ] 独立 `TMPDIR`

### P1 — 运行时与防代理

- [ ] approval / 事件流严格本 daemon
- [ ] MCP/hooks 仅加载本树配置
- [ ] 共享认证不可进 HOME、不可被 Claude 导出
- [ ] path realpath / symlink 越界防护

### P2 — 硬化

- [ ] bwrap/systemd 仅挂载本 HOME + workspace + 必要只读依赖
- [ ] Doctor：Claude 视角正/负例一键巡检
- [ ] isolation_degraded 时禁止新 Turn

## 11. 完成定义

同时满足以下条件，可声明 **Claude 层隔离完成**：

1. 不同 Operator 的 Claude 使用不同 HOME 与 workspace 树  
2. skill / command / plugin / settings / hooks / MCP 配置不跨人加载  
3. transcript / resume 不跨人恢复  
4. approval 与 cc-mgr 路由不跨人  
5. Claude 环境无控制面/DB/他人凭证  
6. 共享订阅认证对 Operator 用户态不可导出  
7. 文件夹越界与代理攻击负例通过  
8. 失败 fail-closed，不退回共享 HOME/uid  

## 12. 一句话

**Claude 层隔离 = 把 Claude 的用户态宇宙按 Operator 切开。**  
落盘状态优先用 `home/` + `workspaces/` + `state/` 文件夹隔离；  
resume、approval、env、共享认证则在文件夹之外再钉运行时与注入边界。
