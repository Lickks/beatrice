# Beatrice 生产部署：Execution Node

Node 是执行节点，用户的 agent、工作区、会话都在这里跑。共用前提（拓扑、MySQL、Nginx、验收总表）见 [生产部署总览](部署手册-生产总览.md)。

**Node 必须部署在专用、受管、最小化的 Linux 主机或虚拟机上。** 宿主机要改两个内核/AppArmor 开关（见 1.1），不适合与别的业务共用。

| 你的情况 | 跳到 |
|---|---|
| 全新机器，第一台 Node | 第 1 节 |
| CP 已在线，加一台新 Node | 第 2 节 |
| 已有 Node，升级到新版本 | 第 3 节 |

## 1. 全新机器部署

### 1.1 宿主机准备（先于启动 Docker）

**这一步不做，Node 起不来。** 要同时改两个系统开关，各治一个故障，缺一不可：

- **卸载 `bwrap-userns-restrict` profile**（Ubuntu / Debian 自带）。只改 sysctl 不卸它：Node 启动时的沙箱自检会失败，节点拒绝就绪，日志里带 `isolation_host_apparmor_bwrap`。
- **置 `kernel.apparmor_restrict_unprivileged_userns=0`**。只卸 profile 不置它：宿主上依赖沙箱的组件会跟着坏，典型是 GNOME——图片解码全部失败，登录界面只剩时钟、没有账号输入框。

两边都要到位，也不要单边还原：恢复 profile 会让节点拒绝就绪，改回 sysctl 会再弄挂宿主桌面。

在每台 Node 宿主机、**启动 Docker 之前**写入三个文件并启用，内容与启用命令见[附录 A](#附录-a-宿主机-apparmor-三件套)。系统包升级可能重新启用该 profile，所以用 systemd 单元保证它在 Docker 之前跑。

验证：

```bash
systemctl status beatrice-apparmor-guard               # 应显示 sandbox-ok
sysctl kernel.apparmor_restrict_unprivileged_userns    # 应为 0
```

### 1.2 物理机 Claude 登录

产出物是物理机上一个已登录的 `~/.claude` 目录，后面整目录挂进容器。**不要挂单个 json 文件**——单文件 bind 会钉住 inode，物理机重新登录后容器仍读旧文件。

1. **【人工】** 在 Node 物理机用运维账号执行 `claude auth login`。这是交互式浏览器登录，没法脚本化，必须人在机器上完成。
2. 把该账号的整个 `~/.claude` 目录**读写**挂进容器 `/root/.claude`（节点刷新订阅时会写回同一份凭据并创建 `.oauth_refresh.lock`，所以不能是 `:ro`）：

```text
-v /home/devops/.claude:/root/.claude
```

3. 在管理端节点详情点「从节点 Claude 登录同步」。
4. 在「设置 → 模型与认证」把认证模式改成 `claude_subscription`。**只同步、不切模式，会话仍走网关**；保存后同一页的模型表只显示订阅目录。

订阅模式下的出网要求与代理配置见[附录 B](#附录-b-claude-订阅与出网)。

### 1.3 环境变量

```dotenv
AWB_ROLE=execution-node
AWB_MYSQL_HOST=<共享MySQL私网地址>
AWB_MYSQL_PORT=3306
AWB_MYSQL_USER=beatrice_node_01
AWB_MYSQL_PASSWORD=<该Node数据库密码>
AWB_MYSQL_DATABASE=beatrice_node_01
AWB_MYSQL_SSL_CA=/run/secrets/mysql-ca.pem
AWB_DATA_DIR=/data
AWB_ADMIN_TOKEN=<Node Admin token>
AWB_NODE_ID=<CP登记的Node ID>
AWB_NODE_NAME=<Node显示名称>
AWB_NODE_PUBLIC_URL=https://node-01.example.internal
AWB_NODE_MANAGEMENT_URL=https://node-01.example.internal
AWB_CONTROL_PLANE_URL=http://beatrice.bgintech.local
AWB_NODE_CREDENTIAL=<CP生成的Node credential>
AWB_TOKEN_SIGNING_PUBLIC_KEY=/keys/node-token.pub
AWB_CC_MGR_BUNDLE=/opt/awb/cc-mgr/cc-mgr.mjs
AWB_CC_MGR_ENABLED=true
AWB_ISOLATION_SANDBOX=bwrap
AWB_ISOLATION_SPAWN=sudo
AWB_ISOLATION_USER_PREFIX=awb_
```

`AWB_NODE_ID` / `AWB_NODE_NAME` / `AWB_NODE_PUBLIC_URL` / `AWB_CONTROL_PLANE_URL` / `AWB_NODE_CREDENTIAL` 是容器入口的必填项，缺一个直接起不来。`AWB_NODE_MANAGEMENT_URL` 不填时取 `AWB_NODE_PUBLIC_URL`。

生产认证是节点 Claude 订阅。镜像里的 `ANTHROPIC_*=REPLACE-ME` 是占位符，不要拿它当现场配置；网关变量只用于开发联调。

### 1.4 容器要求

- 镜像 `beatrice-execution-node:<版本>`。
- 数据目录挂到容器 `/data`。
- MySQL CA 只读挂到 `/run/secrets/mysql-ca.pem`。
- CP 签名公钥只读挂到 `/keys/node-token.pub`。
- 物理机 Claude 登录目录**整目录读写**挂到 `/root/.claude`（见 1.2）。
- 容器端口 `8788` **只绑宿主 `127.0.0.1:8788`**。
- 需要 `CAP_SYS_ADMIN`、`seccomp=unconfined`、`apparmor=unconfined`。
- 必须 `--init`（或 compose `init: true`）：PID 1 用 tini 收割沙箱子进程。Python 当 PID 1 时，短命 `bwrap` 会变成僵尸并把节点打挂。

### 1.5 验收

访问 `http://127.0.0.1:8788/ready`，应返回 `status=ready`、`role=execution-node` 和正确的 `node_id`。`dependencies` 直接指出缺哪一项：

| 键 | 含义 |
|---|---|
| `database` | 连不上本 Node 的库——查地址、账号、CA 挂载 |
| `token_verifier` | 没读到 CP 签名公钥——查 `/keys/node-token.pub` 挂载 |
| `node_identity` | `node_id` / `node_name` / `public_url` / `management_url` 有空的 |
| `cc_mgr_bundle` | cc-mgr bundle 不在或不可执行 |
| `claude_binary` | 容器里没有可执行的 `claude`（非默认名用 `AWB_CLAUDE_BIN` 指定） |

启动失败且日志含 `isolation_host_apparmor_bwrap` 时，回到 1.1。

就绪后在 CP 管理端确认节点在线，再做端到端验证（总览第 5 节）。

## 2. 加一台新 Node

与全新部署的差别只有一处：机器还没在 CP 登记过，先去拿身份。顺序：

1. 建库建账号：复制 `init-databases.sql` 的 Node 段，改库名、账号、来源主机、密码后执行，再对该库执行 `init-schema-node.sql`。库名账号与已有 Node 区分开。
2. 在 CP 建节点，拿到 `node_id` 和 credential（见下）。
3. 按第 1 节走完：宿主 AppArmor → Claude 登录 → 环境变量（填刚拿到的 `node_id` 和 credential）→ 起容器 → 验收。

### 2.1 建节点并取得 credential

在 CP 主机执行（`AWB_ADMIN_TOKEN` 用 CP 篇里生成的那个）：

```bash
curl -s -X POST http://127.0.0.1:8788/rpc \
  -H "Authorization: Bearer $AWB_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"admin_node_create","params":{"name":"node-01","public_url":"https://node-01.example.internal"}}'
```

返回的 `result.node.id` 是 `node_id`，`result.credential` 是 credential。**credential 只在这里出现一次**，当场记下——它只存哈希，事后取不回，丢了只能在管理端对这台节点重发（`admin_node_rotate_credential`），重发后旧的要换掉才能上线。

也可以在管理端「资源 → 新增节点」里操作，效果相同。两种方式都要求这台节点的对外地址此时已定。

## 3. 已有机器升级

Node 升级是换镜像重启。按顺序：

1. 按[总览 3.2](部署手册-生产总览.md)查**每个** Node 库当前的 schema 版本，把终点版本高于它的脚本按顺序跑完。没有这样的脚本就跳过这步。
2. `docker load -i images/beatrice-execution-node-<版本>.tar`。
3. 停旧容器，用新 tag 起——**环境变量、挂载、端口保持不变**，`/data` 沿用同一个卷。
4. 等 `/ready` 返回 `ready`，在 CP 管理端确认节点仍在线。

多台 Node 升级期间新旧版本会共存，CP 侧兼容，可以逐台滚动。

注意事项：

- 数据目录 `/data` 下是各 operator 的工作区与状态，换卷等于清空用户数据。
- `/root/.claude` 的挂载必须保持读写且指向物理机同一目录，否则订阅凭证会在升级后失联。
- 宿主 AppArmor 开关是宿主级的，升级容器镜像不影响；但**宿主包升级可能重新启用 `bwrap-userns-restrict`**，升级宿主后回查一次 1.1 的验证命令。

## 附录 A 宿主机 AppArmor 三件套

下面三个文件按原文写入对应路径。

`/usr/local/sbin/beatrice-apparmor-guard`：

```sh
#!/bin/sh
set -eu
PROFILE_NAME="bwrap-userns-restrict"
PROFILE="/etc/apparmor.d/${PROFILE_NAME}"
DISABLE_DIR="/etc/apparmor.d/disable"
DISABLE_LINK="${DISABLE_DIR}/${PROFILE_NAME}"
if [ ! -e "$PROFILE" ]; then
  echo "beatrice-apparmor-guard: ${PROFILE} not present"
  exit 0
fi
mkdir -p "$DISABLE_DIR"
[ -L "$DISABLE_LINK" ] || ln -sfn "$PROFILE" "$DISABLE_LINK"
command -v apparmor_parser >/dev/null 2>&1 && apparmor_parser -R "$PROFILE" 2>/dev/null || true
if [ -r /sys/kernel/security/apparmor/profiles ] && \
   grep -E "(^|/)(unpriv_bwrap|${PROFILE_NAME}) " /sys/kernel/security/apparmor/profiles | grep -q "(enforce)"; then
  echo "beatrice-apparmor-guard: ${PROFILE_NAME} still enforcing" >&2
  exit 1
fi
echo "beatrice-apparmor-guard: sandbox-ok"
```

`/etc/systemd/system/beatrice-apparmor-guard.service`：

```ini
[Unit]
Description=Beatrice AppArmor guard for bwrap sandbox
DefaultDependencies=no
Before=docker.service containerd.service
After=apparmor.service systemd-modules-load.service
ConditionPathExists=/etc/apparmor.d/bwrap-userns-restrict

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/beatrice-apparmor-guard

[Install]
WantedBy=multi-user.target docker.service
```

`/etc/sysctl.d/60-bwrap-userns.conf`：

```text
# Beatrice Node 宿主机要求（部署手册-生产-Node.md 1.1）：
# 与卸载 bwrap-userns-restrict 配套。只卸 profile 不置 0 时，
# 非特权 bwrap 会落进 unprivileged_userns 兜底策略（拒 net_admin），
# GNOME glycin 图片解码失败、登录界面无法构建。
kernel.apparmor_restrict_unprivileged_userns = 0
```

启用：

```bash
chmod 0755 /usr/local/sbin/beatrice-apparmor-guard
systemctl daemon-reload
systemctl enable --now beatrice-apparmor-guard.service
sysctl --system
```

## 附录 B Claude 订阅与出网

### 刷新机制

订阅凭证的续期由容器内的官方 `claude` CLI 完成，节点只负责观察 token 有没有换代。所以现场要保证三件事：

- 容器内有可执行的 `claude`（非默认名时用 `AWB_CLAUDE_BIN` 指定）。
- 挂进来的 `~/.claude` 可写：CLI 和节点写的是同一份凭据文件，并共用 `.oauth_refresh.lock` 跨进程锁。
- 节点能访问 `platform.claude.com` 和 `api.anthropic.com`——出网的是 CLI 子进程。

出网被拦时先按下面的命令判定链路，再考虑加代理。`AWB_OAUTH_REFRESH_VIA_CLI=0` 可让节点自己发请求，仅用于排查（日常不要设）。

### 判定链路是否通

Node 宿主机或容器内均可执行（400=链路通、403=被边缘拦）。其中 UA 必须照抄：它要跟节点镜像里 `claude` 的版本对上，镜像升级后这个号可能变，以镜像内 `claude --version` 为准。

```bash
curl -s -o /dev/null -w '%{http_code}\n' -m 15 -X POST \
  -H 'Content-Type: application/json' -H 'User-Agent: claude-code/2.1.246' \
  -d '{}' https://platform.claude.com/v1/oauth/token
```

带正确 UA 仍 403（例如出口 IP 被拦）时，给 Node 容器加代理环境变量，与宿主机 CLI 同一出口。刷新用的 CLI 子进程、目录/用量接口和 Claude 会话子进程都吃这组变量：

```dotenv
HTTPS_PROXY=http://<代理地址>:<端口>
NO_PROXY=127.0.0.1,localhost,<CP 内网域名>,<MySQL 私网地址>
```
