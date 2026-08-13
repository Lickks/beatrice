# Operator 系统账号隔离简版计划

> 状态：设计计划，未实施
> 日期：2026-08-13
> 依据：当前产品使用一个 Claude 个人订阅；产品主链路为每个 Operator 一个 cc-mgr daemon；每人最多 8 个活跃会话的限制已经实现。

## 1. 目标

每个 AWB Operator 使用独立 Linux 用户运行自己的 cc-mgr 和 Claude 子进程，隔离：

- workspace 文件
- HOME 和 Claude 本地配置
- 用户级 plugin、skill、command
- cc-mgr socket、日志和进程

产品身份和执行链路保持不变：

```text
Cindy Access Token
  → AWB Operator
  → 该 Operator 的 cc-mgr daemon
  → Claude Agent SDK / Claude Code
```

增加系统隔离后：

```text
Operator alice → Linux 用户 awb_alice → 独立 HOME/workspace/cc-mgr
Operator bob   → Linux 用户 awb_bob   → 独立 HOME/workspace/cc-mgr
```

## 2. 当前订阅模型

项目当前只有**一个 Claude 个人订阅**。因此采用：

```text
一个 Claude 服务端账号 / 订阅 / 认证域
  ├─ Operator alice 的 cc-mgr
  ├─ Operator bob 的 cc-mgr
  └─ 其他 Operator 的 cc-mgr
```

多个 Linux 用户只代表多个本地执行身份，不代表多个 Claude 订阅账号。

明确约束：

- 所有 Operator 共用同一个 Claude 账号、订阅额度和官方风控主体。
- 不为每个 Linux 用户重复执行 Claude 登录。
- 不复制完整 `~/.claude` 认证目录到多个 HOME。
- 共享认证由 AWB 平台统一管理，在 cc-mgr 启动时受控注入。
- Operator HOME 只保存该人的配置、plugin、skill 和工作状态，不保存可独立扩散的共享订阅凭证。

系统账号隔离解决服务器内部的数据边界，不能把一个个人订阅变成多个官方用户。

## 3. 会话并发保持现状

当前已经实现：

```text
AWB_CC_MGR_MAX_LIVE_SESSIONS=8
```

即每个 Operator 最多 8 个活跃会话。计划保持这一行为：

- 不新增全局并发上限。
- 不新增全局单通道队列。
- 不改变 cc-mgr 的会话回收策略。
- Admin 页面继续按 Operator 展示活跃会话和用量。

系统账号隔离只改变进程 uid、HOME、目录和权限，不改变现有每人 8 会话的产品规则。

## 4. 管理员只操作一个入口

提供统一工具 `awb-admin`，常见管理同时放进现有 Admin Web 页面。CLI 和 Web 使用同一套管理 API。

首次安装：

```bash
sudo ./awb-admin install
```

程序自动完成：

1. 检查 Linux、Python、Node、Claude、systemd 和沙箱能力。
2. 创建 AWB supervisor、管理组、数据目录和服务。
3. 生成受限的系统用户供给权限。
4. 配置日志、目录权限和默认备份路径。
5. 配置一次共享 Claude 认证。
6. 启动 Server，创建临时 Operator 验证跨用户隔离。
7. 输出 Admin 页面地址和健康状态。

管理员只需手动完成：

- 提供并维护当前个人订阅的有效认证。
- 配置域名、HTTPS、防火墙和外部备份位置。
- 决定允许安装哪些 plugin/skill。
- 决定磁盘、审计和数据保留策略。

安装命令必须幂等，不覆盖认证、不更改已有 uid、不重新签发 Token。

## 5. 创建 Operator

管理员执行：

```bash
sudo awb-admin operator create alice --display-name Alice
```

程序自动完成：

1. 创建 AWB Operator。
2. 创建 Linux 用户 `awb_alice`。
3. 创建独立 HOME、workspace、state 和 cc-mgr 目录。
4. 设置 uid/gid、属主和目录权限。
5. 初始化不含共享认证的 Claude 配置目录。
6. 创建默认 workspace。
7. 启动该用户的 cc-mgr 健康检查。
8. 验证跨 Operator 文件不可读。
9. 签发 Cindy 连接包。

管理员只输入账号名和显示名，不手工执行 `useradd`、`chown` 或复制配置目录。

## 6. 配置、plugin 和 skill

按三层管理：

| 层级 | 位置 | 内容 |
|---|---|---|
| 平台级 | AWB 只读模板目录 | 组织统一策略和允许列表 |
| 用户级 | Operator HOME 下的 Claude 配置目录 | 该用户的 plugin、skill、command、偏好 |
| 项目级 | workspace 的 `.claude/` | 该项目专用 skill/command |

管理命令：

```bash
sudo awb-admin operator configure alice
sudo awb-admin skill install alice ./skills/code-review
sudo awb-admin plugin install alice <approved-plugin>
```

程序负责以目标 uid 写入、校验来源、备份旧配置、失败回滚和刷新缓存。

禁止把 Server、root 或其他 Operator 的整个 Claude HOME 复制给新用户。共享订阅认证与用户配置必须分开管理。

## 7. 共享认证管理

共享个人订阅只有一份平台级认证配置：

```bash
sudo awb-admin claude-auth setup
sudo awb-admin claude-auth status
sudo awb-admin claude-auth refresh
sudo awb-admin claude-auth clear
```

要求：

- 认证只配置一次，不按 Operator 重复登录。
- cc-mgr 启动时从受控平台配置获取认证。
- 认证不出现在连接包、命令参数、shell history、普通日志或 audit 明文中。
- Admin 页面只展示登录状态、脱敏账号标识、到期状态和最近验证时间。
- 认证失效时统一告警；不能自动切换到其他账号或隐藏重试。

实现方式应根据当前 Claude 接入确定：

- 当前网关/API 环境：继续由 Server 环境 allowlist 注入 `ANTHROPIC_*`。
- 若改为 Claude Code 本地订阅登录：使用一个平台认证目录，由 provisioner 以只读或受控方式提供给 cc-mgr，不复制到 Operator HOME。

## 8. 运行时改造

当前 `CcMgrHost` 已经按 Operator 创建 daemon、socket 和会话注册表，但所有 daemon 仍继承 Server 的 uid、HOME 和完整环境。

需要改为：

1. Token 解析得到 Operator。
2. 查询对应 Linux uid/gid、HOME 和 workspace。
3. 构造环境变量 allowlist，并注入同一份平台认证。
4. 以该 Operator 的 uid 启动 cc-mgr daemon。
5. cc-mgr 产生的 Claude 子进程继续继承该 Operator uid 和 HOME。
6. socket、日志和状态文件放在该 Operator 的 `state/` 下。
7. 可用时通过 bwrap/systemd-run 只暴露其 HOME、workspace 和必要系统文件。
8. 降权或沙箱失败时拒绝执行并告警，不能退回共享 Server uid。

目录：

```text
/data/operators/alice/
  home/                 # 用户配置，不含共享认证副本
  workspaces/
  state/
    cc-mgr.sock
    cc-mgr.log
```

普通文件继续经过现有 AWB 路径沙箱和 Linux 权限双重保护。

## 9. 管理端改造

管理端不是新做一套后台，而是扩展当前已经存在的 Admin Web、`AdminService` 和 `admin_*` RPC。

### 9.1 当前已经具备

当前 Admin Web 已有：

- Operator 创建、显示名修改、启用/停用。
- Token 签发、吊销、全部轮换、连接包和领取码。
- 默认 workspace 创建和列表。
- 会话列表。
- 按 Operator 的模型用量与趋势。
- 审计查询。
- Server 进程列表和 orphan reap API。

这些能力保留，不重复开发。

### 9.2 本次必须新增

#### 系统概览页

展示：

- 共享 Claude 认证状态、脱敏账号标识和最近验证时间。
- cc-mgr 总数、运行数、异常数。
- Operator 隔离健康汇总。
- 磁盘、孤儿进程、最近隔离告警。
- 当前会话策略：每 Operator 最多 8 个活跃会话。

操作：

- `验证 Claude 认证`
- `运行全局 Doctor`
- `回收孤儿进程`
- `查看隔离告警`

#### 创建 Operator 弹窗

保留名称、显示名、默认 workspace、立即签发连接包；新增：

- `创建 Linux 隔离用户`，生产环境默认勾选且不可静默关闭。
- 隔离模式：`os_user` / `os_user_sandbox`。
- 初始化组织级 skill/plugin 模板。

点击创建后，后端必须串行执行：

```text
建 Operator
→ 建 Linux 用户
→ 建 HOME/workspace/state
→ 设置属主和权限
→ 初始化 cc-mgr 目录
→ 执行隔离 Doctor
→ 建默认 workspace
→ 签发连接包
```

任一步失败，页面显示失败步骤和可重试动作；不能建完数据库记录却假装账号可用。

#### Operator 详情页

在现有“用量 / Token / 工作区 / 会话”基础上新增三个 Tab：

**隔离**

- Linux 用户、uid/gid、HOME。
- personal_root 权限和实际属主。
- cc-mgr PID、实际 uid、socket、日志位置和状态。
- 最近 Doctor 结果。
- 操作：`运行 Doctor`、`修复权限`、`重启 cc-mgr`。

**配置与扩展**

- 用户级 Claude 配置摘要。
- 用户级 skill/plugin/command 列表、来源和版本。
- 操作：安装、升级、停用、卸载、恢复上个版本。
- 项目级内容只展示 workspace 归属，不混入用户级配置。

**生命周期**

- 状态：`provisioning / active / suspended / isolation_degraded / archived`。
- 操作：停用、恢复、归档、下载归档清单。
- 删除必须在归档后单独二次确认，不能直接删除 HOME。

#### 会话与进程

现有会话列表增加：

- 是否活跃、对应 cc-mgr PID、Linux uid、开始时间和最后活动时间。
- 当前活跃数，例如 `5 / 8`。
- 单会话中断、Operator 全部会话中断、重启 daemon。

只展示和操作现有每人 8 会话策略，不增加全局并发限制。

#### 共享认证页

因为当前只有一个个人订阅，管理端只提供**平台级**认证页，不提供 per-operator 登录按钮：

- 显示已配置/失效、脱敏账号、最近验证时间。
- 操作：配置、验证、刷新、清除共享认证。
- 修改认证时明确提示会影响全部 Operator。
- 不显示 credential 明文，不将其写入 audit 详情。

### 9.3 需要新增的后端管理能力

在现有 `AdminService` 和 `admin_*` RPC 中新增：

| RPC | 用途 |
|---|---|
| `admin_system_status` | 认证、隔离、cc-mgr、磁盘和告警汇总 |
| `admin_operator_provision` | 创建/修复 Linux 用户与目录 |
| `admin_operator_isolation` | 返回 uid/HOME/权限/Doctor 状态 |
| `admin_operator_doctor` | 执行单账号隔离检查 |
| `admin_operator_repair` | 幂等修复属主和权限 |
| `admin_operator_suspend` / `resume` | 停用/恢复并处理 daemon |
| `admin_operator_archive` | 归档 HOME/workspace 和 manifest |
| `admin_ccmgr_status` / `restart` | 管理 Operator daemon |
| `admin_extension_list/install/remove` | 管理用户级 skill/plugin |
| `admin_claude_auth_status/verify/update/clear` | 管理唯一共享认证 |

涉及 `useradd`、chown 和认证文件写入的操作由受限本机 provisioner 执行；Admin Web 只能调用固定动作，不能获得任意 root shell。

### 9.4 管理端完成定义

管理员应能只通过 Admin Web 完成：

1. 创建 Operator 并自动完成 Linux 隔离供给。
2. 获取连接包。
3. 查看 uid/HOME/cc-mgr/活跃会话 `n / 8`。
4. 管理用户级 skill/plugin。
5. 验证唯一共享 Claude 认证。
6. 停用、恢复、归档账号。
7. 运行 Doctor 并看到失败步骤和修复结果。

CLI `awb-admin` 与 Web 必须复用同一个 `AdminService`，不能形成两套行为。

## 10. 停用和归档

```bash
sudo awb-admin operator suspend alice
sudo awb-admin operator archive alice
```

程序自动：

1. 拒绝该 Operator 新建会话。
2. 吊销其 AWB Token。
3. 停止该 Operator 的 cc-mgr 和 Claude 子进程。
4. 生成 workspace、HOME 配置和审计清单的归档及 checksum。
5. 锁定 Linux 用户并保留数据。

停用某个 Operator不应清除或刷新平台共享 Claude 认证，也不能影响其他 Operator。

## 11. 自动巡检与验收

```bash
sudo awb-admin doctor
sudo awb-admin doctor alice
```

自动检查：

- Operator 与 Linux uid/gid 映射。
- HOME、workspace、socket 和日志属主。
- cc-mgr/Claude 子进程实际 uid。
- Alice 无法读取 Bob 的目录。
- 用户级配置、plugin 和 skill 不串号。
- 所有 daemon 使用同一个平台认证域，而不是重复复制认证目录。
- 每个 Operator 的活跃会话上限仍为 8。
- 沙箱、磁盘、孤儿进程、认证状态和备份状态。

验收必须证明：

1. 不同 Operator 使用不同 Linux uid。
2. 跨账号读文件被 Linux 拒绝。
3. 用户配置、plugin、skill 互不可见。
4. cc-mgr 和 Claude 子进程属于正确 uid。
5. 共享认证只有一个平台来源。
6. 现有每人最多 8 个活跃会话限制保持有效。
7. 隔离失败时 fail closed，不退回共享 uid。

## 12. 实施范围

需要改造：

- `store.py`：Operator 增加 unix identity 和隔离状态。
- `ccmgr.py`：per-uid、per-HOME 启动，环境 allowlist，per-op socket/log。
- `runtime_claude.py`：保留 demo/helper；涉及真实子进程时遵循相同 uid 规则。
- 新增 isolation/provisioner 和统一 `awb-admin`。
- `fs.py`：用户级 skill 读取与跨 HOME 防护。
- systemd/Docker：supervisor、多 uid、禁止启动时全局 `chown -R awb:awb /data`。
- 扩展现有 Admin Web 页面，不另造第二套后台。
- 新增 Linux 双用户隔离 smoke。

不改：

- Cindy 聊天、文件和审批协议。
- 每 Operator 一个 cc-mgr daemon 的当前结构。
- 每人最多 8 个活跃会话限制。
- 当前模型用量上报链路。

## 13. 个人订阅风险

创建多个 Linux 用户本身不会把一个订阅变成多个账号，也不会天然规避官方风控。

当前模式仍然是：多人或多个 Operator 共用同一个个人订阅、共享额度和同一服务端身份。系统隔离只承诺服务器文件、配置和进程互不可见。

需要明确接受：

- 任一 Operator 的使用都会消耗同一订阅额度。
- 认证失效或账号受限会影响全部 Operator。
- 多人共享个人订阅可能存在服务条款和风控风险。
- AWB 不提供账号池、自动切号或规避风控机制。

若后续要求独立额度和正式多人身份，应迁移到独立订阅或 Team/Enterprise seat；这不影响本计划的数据隔离结构。

## 14. 完成定义

管理员正常工作收敛为：

```bash
sudo ./awb-admin install
sudo awb-admin claude-auth setup
sudo awb-admin operator create alice --display-name Alice
```

其余 Linux 用户、HOME、权限、cc-mgr、连接包、隔离验证和巡检由程序自动完成。

计划实施后应达到：**一个共享个人订阅认证域、多个隔离的 Linux 执行身份、每 Operator 一个 cc-mgr daemon、每人最多 8 个活跃会话。**
