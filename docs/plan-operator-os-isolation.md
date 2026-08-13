# Operator 系统账号隔离简版计划

> 状态：设计计划，未实施
> 日期：2026-08-13
> 目标：每个 AWB Operator 使用独立 Linux 用户运行 Claude Code，隔离文件、HOME、配置、plugin、skill 和进程。

## 1. 最终效果

```text
Cindy Access Token
  → AWB Operator alice
  → Linux 用户 awb_alice
  → 独立 HOME / ~/.claude / workspace / Claude 进程
```

Alice 和 Bob：

- 文件目录互相不可读。
- Claude 配置、登录状态、plugin、skill 互不共享。
- Claude / cc-mgr 子进程使用不同 uid 运行。
- 产品登录仍使用连接包和 Access Token，不开放 Linux 密码或 SSH。

说明：系统账号隔离解决服务器内部的数据边界；是否共享 Anthropic 账号、API Key 或 Team seat 是另一项凭证策略。

## 2. 管理员只操作一个入口

提供统一管理工具 `awb-admin`。它可以是 `awbctl admin` 的封装，也可以提供配套 Web 管理页，但底层只使用同一套受控管理 API。

管理员首次安装只执行：

```bash
sudo ./awb-admin install
```

安装向导自动完成：

1. 检查 Linux 版本、磁盘、Python、Claude CLI、Node、systemd 和沙箱能力。
2. 安装或提示确认所需系统依赖。
3. 创建 AWB supervisor、管理组、数据目录和 systemd 服务。
4. 生成最小权限的 sudoers/capability 配置。
5. 配置目录权限、日志轮转和默认备份目录。
6. 询问 Claude 凭证模式并安全保存配置。
7. 启动 Server，创建两个临时用户执行隔离测试。
8. 测试通过后删除临时用户并输出管理地址和健康状态。

安装命令必须幂等。重复执行只检查和修复缺失项，不覆盖凭证、不改变已有 uid、不重新签发 Token。

## 3. 日常管理

### 3.1 创建用户

```bash
sudo awb-admin operator create alice --display-name Alice
```

程序自动完成：

- 创建 AWB Operator 和 Linux 用户 `awb_alice`。
- 创建独立 HOME、workspace、secrets 和状态目录。
- 设置 uid/gid、属主、`0700` 权限和 ACL。
- 初始化最小 Claude 配置目录。
- 执行隔离检查。
- 创建默认 workspace。
- 签发连接包并显示保存位置。

管理员只需要输入账号名和显示名。

### 3.2 管理配置、skill 和 plugin

```bash
sudo awb-admin operator configure alice
sudo awb-admin skill install alice ./skills/code-review
sudo awb-admin plugin install alice <approved-plugin>
```

配置向导负责：

- 编辑该用户自己的 Claude 配置。
- 安装、升级或删除用户级 skill/plugin。
- 校验来源和文件结构。
- 自动备份旧配置，失败时回滚。
- 以目标 Linux uid 写入，避免权限漂移。

项目级 skill 仍由 Operator 放在 workspace 的 `.claude/` 中。

### 3.3 凭证

默认支持两种模式：

| 模式 | 用途 |
|---|---|
| 公司共享通道 | Server 注入合规的公司 API/gateway 凭证 |
| 用户独立凭证 | 每个 Operator 使用自己的 API Key 或 seat |

```bash
sudo awb-admin credential set alice
sudo awb-admin credential test alice
sudo awb-admin credential rotate alice
```

工具通过交互式输入读取 secret，不把凭证放入命令参数、shell history、日志或审计正文。

## 4. 管理页面

提供简洁的 Admin Web 页面，完成常见工作：

- Operator 创建、停用、恢复、归档。
- 隔离健康状态、uid、HOME、磁盘和进程状态。
- Token 签发和吊销；旧 Token 不回显明文。
- skill/plugin 列表、安装和升级。
- 凭证模式和 fingerprint；不显示 secret。
- 会话中断、孤儿进程回收、配额和审计查询。
- 一键 doctor、备份和恢复验证。

涉及 `useradd`、权限修改和凭证写入的动作，由本机受限 provisioner 执行。Web Server 不获得任意 root shell。

命令行和 Web 页面使用同一管理 API，避免两套行为不一致。

## 5. 程序自动做与管理员决定的边界

| 程序自动完成 | 管理员只需决定 |
|---|---|
| 系统检查、用户创建、目录和权限 | 账号名、显示名 |
| Claude/cc-mgr 按目标 uid 启动 | 使用共享还是独立凭证 |
| HOME、配置、skill/plugin 隔离 | 允许安装哪些 plugin/skill |
| Token、连接包、隔离测试 | 把连接包交给谁 |
| 巡检、告警、进程回收 | 磁盘、并发和保留策略 |
| 备份校验、归档清单 | 备份位置和最终删除时间 |

程序无法替管理员完成的事项：

- 购买或分配 Anthropic API、Team、Enterprise 凭证。
- 配置云厂商安全组、域名、证书和企业备份系统，除非明确接入对应平台。
- 决定组织的数据保留、审计和 plugin 允许策略。

## 6. 运行时要求

每次 Turn：

1. Token 解析出 Operator。
2. 查询对应 `unix_user`、uid/gid 和 HOME。
3. 仅注入允许的环境变量和该用户的凭证。
4. 以该 uid 启动独立 Claude / cc-mgr 子进程。
5. 可用时通过 bwrap/systemd-run 只暴露该用户 HOME、workspace 和必要系统目录。
6. 沙箱或降权失败时拒绝执行并告警，不能退回共享 Server uid。

目录结构：

```text
/data/operators/alice/
  home/.claude/
  workspaces/
  secrets/
  state/
```

普通文件走现有路径沙箱和 Linux 权限双重检查；`secrets/` 永远不能通过普通文件 API 下载。

## 7. 停用与离职

管理员执行：

```bash
sudo awb-admin operator suspend alice
sudo awb-admin operator archive alice
```

程序自动：

1. 拒绝新 Turn。
2. 吊销全部 Token。
3. 停止 Claude / cc-mgr 相关进程。
4. 生成带 checksum 的归档。
5. 锁定 Linux 用户并保留数据。

删除必须另行确认并经过保留期，停用不能直接删除 HOME。

## 8. 自动巡检与验收

```bash
sudo awb-admin doctor
sudo awb-admin doctor alice
```

自动检查：

- DB 与 Linux uid/gid 是否一致。
- HOME、workspace、secrets 权限是否正确。
- Claude/cc-mgr 实际 uid 是否正确。
- Alice 是否无法读取 Bob 的目录。
- 用户级配置、skill/plugin 是否串号。
- 沙箱、凭证、磁盘、孤儿进程和备份状态。

验收必须证明：

1. 两个 Operator 使用不同 uid。
2. 跨账号直接读文件被 Linux 拒绝。
3. Claude 配置和用户级 skill/plugin 互不可见。
4. Turn 进程属于正确账号。
5. 降权失败时系统关闭执行，而不是退回共享 uid。

## 9. 实施范围

需要改造：

- `store.py`：Operator 增加 unix identity 和状态字段。
- `runtime_claude.py` / `ccmgr.py`：per-uid 启动。
- 新增 isolation/provisioner 管理模块。
- `awbctl`：统一 `awb-admin` 命令和管理 API。
- `fs.py`：用户级 skill 和 secrets 禁止访问。
- systemd / Docker：supervisor、多 uid、禁止全局 chown。
- 新增 Admin Web 页面。
- 新增 Linux 双用户隔离 smoke。

客户端聊天、文件和审批协议保持不变。

## 10. 封号风险说明

创建多个 Linux 用户本身不会导致 Claude 封号。

但 Linux 用户不能把一个个人订阅变成多个合法独立账号。若多人共享个人登录态、异常并发调用或转售服务，仍可能触发官方限制。

建议：

- 企业内部使用合规 API、Team 或 Enterprise 通道。
- 需要独立计费和责任追踪时使用 per-operator key/seat。
- 系统账号隔离只承诺服务器数据和配置互不可见，不承诺规避官方风控。

## 11. 完成定义

完成后，管理员的正常工作应收敛为：

```bash
sudo ./awb-admin install
sudo awb-admin operator create alice --display-name Alice
```

其余用户创建、Linux 权限、HOME、Claude 配置目录、连接包、隔离测试和巡检均由程序自动完成；常见管理可在 Admin Web 页面处理。
