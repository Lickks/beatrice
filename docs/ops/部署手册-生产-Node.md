# Beatrice 生产部署：Execution Node

Node 是执行节点，用户的 agent、工作区、会话都在这里跑。共用前提（拓扑、MySQL、Nginx、验收总表）见 [生产部署总览](部署手册-生产总览.md)。

**Node 必须部署在专用、受管、最小化的 Linux 主机或虚拟机上。** 宿主机要改两个内核/AppArmor 开关（见 1.1），不适合与别的业务共用。

| 你的情况 | 跳到 |
|---|---|
| 全新机器，第一台 Node | 第 1 节（含建节点、取公钥、起容器、启用订阅） |
| CP 已在线，加一台新 Node | 第 1 节走一遍，差异见第 2 节 |
| 已有 Node，升级到新版本 | 第 3 节；部署了执行器的走 3.2 在管理端一键升级 |

**生产的 Claude 引擎恒为 Claude 订阅模式**，第 1 节的 Claude 登录与同步是必经环节。Codex 的认证模式与凭据独立，Claude 同步不会配置 Codex；生产启用 Codex 时还要完成物理机 Codex 登录（1.2 末尾）和 1.10 的同步、验证与模式设置。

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

**RHEL / Rocky / CentOS 宿主还要打开内核 PSI。** 这些发行版默认关着它，节点启动日志会出现 `memory guard: kernel PSI unavailable`。这时内存保护不生效，Team 运行的放行闸也看不到内存卡顿（见 1.5 末尾）。Ubuntu / Debian 默认就开着，不用管。打开方法：

```bash
sudo grubby --update-kernel=ALL --args=psi=1
sudo reboot
cat /proc/pressure/memory    # 重启后能读到 some / full 两行即可
```

### 1.2 物理机 Claude 登录

**生产 Claude 使用 Claude 订阅模式**，这一步是必经的：先让物理机有一个已登录的 `~/.claude`，再把它整目录挂进容器。它不涉及 Codex 登录目录。

1. **【人工】** 在 Node 物理机用运维账号执行 `claude auth login`。这是交互式浏览器登录，没法脚本化，必须人在机器上完成。
2. 记下该账号家目录下 `.claude` 的绝对路径（下文按 `/home/devops/.claude` 举例），起容器时整目录挂进去。**不要挂单个 json 文件**——单文件 bind 会钉住 inode，物理机重新登录后容器仍读旧文件。

把这份凭据灌进平台、并切到订阅模式，要等容器就绪之后做，见 [1.9](#19-启用订阅认证生产必经)。

订阅模式的出网要求与代理配置见[附录 B](#附录-b-claude-订阅与出网)。

#### 物理机 Codex 登录（启用 Codex 时必经）

Codex 走 ChatGPT 订阅，凭据来源与 Claude 同一个做法：物理机登录一次，整目录挂进容器。

1. **【人工】** 在 Node 物理机用运维账号执行 `codex login`。这是交互式浏览器登录，由 ChatGPT 订阅账号的持有人完成；物理机没有浏览器时用 `codex login --device-auth`，持有人在任意设备打开它显示的地址、输入一次性代码。拿不到账号授权就暂停 Codex 上线，不要自行改用网关。
2. 记下该账号家目录下 `.codex` 的绝对路径（下文按 `/home/devops/.codex` 举例），起容器时整目录挂到 `/codex-login`。**不要挂单个 `auth.json`**，原因与 `.claude` 相同。
3. 登录后物理机上照常可以用 codex。节点会在登录剩不到一小时时提前续期并写回这份 `auth.json`，物理机上的 codex 要到最后几分钟才续期，续期前会先重读文件，看到节点换过就直接用，两边不会抢同一次续期。
4. **每台 Node 各用一份登录**，不要让多个 Node 挂同一个目录（例如共享存储上的同一份 `.codex`）：几个节点会在同一时刻抢着续期，refresh token 会互相作废，只能重新 `codex login`。

在平台里同步、验证这份登录并切到订阅模式，要等容器就绪之后做，见 [1.10](#110-codex-chatgpt-订阅认证启用-codex-时必经)。出网要求见[附录 C](#附录-c-codex-订阅与出网)。

#### 订阅账号池（可选，一台 Node 挂多个订阅账号）

一个订阅账号的 5 小时额度不够用时，可以再加几个账号。上面登录的那份就是池里的 `default` 账号，不用改；额外的账号放在同一个登录目录下的 `beatrice-accounts/` 里，那里本来就挂进了容器，加号不用改 `docker run`、不用重建容器。

节点按用户分号：用户的 Claude / Codex 进程起来时，分到当前 5 小时用量最低的号，之后一直用它。这个号的 5 小时或每周额度用满后，节点在几分钟内把分在它上面的用户挪到别的号：Claude 会重起该用户的 Claude 进程（用户下一次发消息时按新号起来，会话内容不丢），Codex 直接换 token。所有号都用满时不挪，等重置。

**【人工】** 在 Node 物理机上用运维账号逐个登录，和 `default` 一样在这台机器上完成浏览器授权，由账号持有人完成。`<名字>` 自己起，只用字母、数字、`.`、`_`、`-`，不能叫 `default`：

```bash
# Claude 号
mkdir -p ~/.claude/beatrice-accounts/<名字> && CLAUDE_CONFIG_DIR=~/.claude/beatrice-accounts/<名字> claude auth login

# Codex 号
mkdir -p ~/.codex/beatrice-accounts/<名字> && CODEX_HOME=~/.codex/beatrice-accounts/<名字> codex login
```

登录完几分钟内管理端就能看到这个号。删号就是删掉对应的子目录，分在它上面的用户在下一轮检查时挪走。每个账号目录同样只给一台 Node 用，原因同上。

在管理端「节点 → 引擎」页，每个引擎下的「订阅账号池」表列出每个号的登录状态、5 小时用量、是否用满、分到几个用户。挂了账号池的引擎没有统一的 5 小时重置时刻，每人 5 小时 token 额度（管理端「用量额度」）改按最近 5 小时滚动计算。

多人共用订阅账号、用多个账号绕开订阅额度，可能违反 Anthropic / OpenAI 的使用条款并导致封号，启用前由现场自行评估。

### 1.3 节点身份（不用提前建）

**不需要先在管理端建节点。** 节点首次启动时自己生成一枚接入凭证并留在本机数据目录，起来直接向 CP 报到；CP 没见过这台节点，就在管理端「节点」页左侧列表顶部的「待审批」分组里挂一条，你批准即完成接入（见 [1.7](#17-批准节点)）。

你要定的只有三样：节点 ID、显示名、对外地址。它们写在 [1.5](#15-环境变量) 的环境变量里：

| 变量 | 怎么定 |
|---|---|
| `AWB_NODE_ID` | 你自己起，全局唯一，只允许字母数字和 `.` `-` `_` `:`，最长 64 字符。建议 `node-01` 这种 |
| `AWB_NODE_NAME` | 管理端显示名，全局唯一。不填取 `AWB_NODE_ID` |
| `AWB_NODE_PUBLIC_URL` | 这台节点对客户端可达的地址。**填错的表现是「能登录、一发消息就连不上」**，因为客户端登录后直连这个地址 |

不用再管凭证：它由节点自己保管在 `$AWB_DATA_DIR/node-credential`（权限 0600），明文只存在于这台机器上，CP 库里只有哈希，事后任何一侧都取不回也不需要取回。

**换机 / 重装 / 从备份恢复**时会丢这份文件，节点会当成一台新机器重新报到，管理端再出现一条待审批——**重新批准即可**，节点端不需要做任何事（[1.7](#17-批准节点) 里会显示来源地址，确认是你那台再批）。批准会作废这台节点此前的凭证。

**CP 里已经有的节点升级到本版不受影响**：旧凭证继续有效，不需要重新批准。此前部署在环境变量里写过的 `AWB_NODE_CREDENTIAL` 仍然生效、优先于本地文件，可以继续留着。

### 1.4 从 CP 取出签名公钥

节点用 CP 的公钥离线验签用户短票，**拿不到它永远不会就绪**（`/ready` 里 `token_verifier` 一直是 false）。

CP 首次启动时把公钥写在自己数据目录的 `signing/node-token.pub`。在 **CP 主机**取出（容器名换成现网 CP 的）：

```bash
docker cp beatrice-cp:/data/signing/node-token.pub /tmp/node-token.pub
```

拷到新 Node 主机、放到起容器时要挂的位置：

```bash
scp /tmp/node-token.pub <Node主机>:/etc/beatrice/node-token.pub
```

这份公钥是 **CP 级的**，所有 Node 共用同一个文件；新增 Node 时再取一份同样的即可（也可以直接从已有 Node 上拷 `/etc/beatrice/node-token.pub`）。**它和私钥不是一回事**：私钥只留在 CP，永远不要拷出来。

### 1.5 环境变量

写成 `/etc/beatrice/node-01.env`（起容器时整份传给容器）：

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
AWB_NODE_ID=node-01
AWB_NODE_NAME=node-01
AWB_NODE_PUBLIC_URL=https://node-01.example.internal
AWB_NODE_MANAGEMENT_URL=https://node-01.example.internal
AWB_CONTROL_PLANE_URL=http://beatrice.bgintech.local
AWB_TOKEN_SIGNING_PUBLIC_KEY=/keys/node-token.pub
AWB_CC_MGR_BUNDLE=/opt/awb/cc-mgr/cc-mgr.mjs
AWB_CC_MGR_ENABLED=true
```

`AWB_NODE_ID` / `AWB_NODE_PUBLIC_URL` / `AWB_CONTROL_PLANE_URL` 是容器入口的必填项，缺一个直接起不来。`AWB_NODE_NAME` 不填取 `AWB_NODE_ID`，`AWB_NODE_MANAGEMENT_URL` 不填取 `AWB_NODE_PUBLIC_URL`。文件里出现真实密码，权限收紧：`chmod 600 /etc/beatrice/node-01.env`。

`AWB_NODE_CREDENTIAL` 不再是必填项，通常整行不写（凭证由节点自己在 `$AWB_DATA_DIR` 里生成保管，见 [1.3](#13-节点身份不用提前建)）。只有两类情况需要显式写它：沿用旧部署里已经写死的那一枚；或者你要主动换一枚。写了就以它为准，本地那份文件被忽略。

管理后台「引擎更新」按节点上的安装类型更新 Claude Code：native 安装调用 Claude 官方 `claude --update`，npm / managed 安装才从 `registry.npmjs.org` 下载并安装 npm 包。Codex 仍从 npm 下载（一个包约 160MB，10 分钟没下完判失败）。npm / Codex 节点访问外网慢时，加一行 `AWB_ENGINE_NPM_REGISTRY=<内网 npm 镜像地址>` 指到内网镜像；配了就只用它。

节点内存持续告急时（可用内存低于 15%，且最近 10 秒内存 PSI full 不低于 20%），会找出工具进程合计占内存最多的账号，杀掉它名下最大的那个工具进程保住节点（杀之前在这条命令的输出里写一句原因，用户和 agent 看得到），每 30 秒最多一个，不动引擎和 daemon，日志关键字 `memory guard`。容器按 [1.6](#16-起容器) 设了 `--memory` 时，按容器上限而不是整机内存判断。内核没有 PSI 时不生效（RHEL 系的处理见 1.1 末尾）。要只记录不杀，在 env 文件加 `AWB_NODE_MEMORY_GUARD=0`。

Team 数字员工的运行按节点的可用内存放行，不按条数，也不用配置。可用内存要留出总量的 20%，最近 45 秒刚开跑的运行每条再先预留总量的 10%，剩下的够几条就放几条；内存 PSI full 10 秒均值到 10 时一条都不放。节点上一条都没在跑时，至少放一条。放不下的运行留在排队里，用户看到「节点繁忙，排队中」，前面的运行让出内存后自动接着跑。在 8 核 16G 上，轻任务大约能同时跑 30 条，带 1G 构建或测试进程的重任务大约 8 条。用户经常排队，说明这台节点不够用了，要加内存或者加节点。

节点会自动回收 Team 数字员工用完的工作目录：任务完成或取消满 24 小时删任务 worktree，运行结束满 12 小时删 `node_modules`、`.next`、`.turbo` 这类构建产物，没有记录的残留目录 72 小时后删；项目主检出和 SSH 项目目录不动。默认开启，一般不用配。要改用这些可选环境变量（时长写 `30s`、`2h`、`3d` 或秒数）：

| 变量 | 默认 | 作用 |
|---|---|---|
| `AWB_TEAM_GC` | 开 | 写 `0` 关闭回收 |
| `AWB_TEAM_GC_DRY_RUN` | 关 | 写 `1` 只在日志里写「would clean」，不真删，上线前可以先这样看一轮 |
| `AWB_TEAM_GC_INTERVAL` | `2h` | 多久扫一次 |
| `AWB_TEAM_GC_TTL` | `24h` | 任务结束后多久删 worktree |
| `AWB_TEAM_GC_ARTIFACT_TTL` | `12h` | 运行结束后多久删构建产物 |
| `AWB_TEAM_GC_ORPHAN_TTL` | `72h` | 没有记录的残留目录多久删 |
| `AWB_TEAM_GC_ARTIFACT_PATTERNS` | `node_modules,.next,.turbo` | 当作构建产物删的目录名 |

镜像里的 `ANTHROPIC_*=REPLACE-ME` 是占位符，不要拿它当现场配置；网关变量只用于开发联调，生产不要设。

### 1.6 起容器

```bash
docker run -d \
  --name beatrice-node-01 \
  --restart unless-stopped \
  --init \
  --memory <内存上限> --memory-swap <同一个值> \
  --pids-limit 32768 \
  --cap-add SYS_ADMIN \
  --security-opt seccomp=unconfined \
  --security-opt apparmor=unconfined \
  --log-opt max-size=32m --log-opt max-file=5 \
  -p 127.0.0.1:8788:8788 \
  --env-file /etc/beatrice/node-01.env \
  -v beatrice-node-01-data:/data \
  -v /etc/beatrice/mysql-ca.pem:/run/secrets/mysql-ca.pem:ro \
  -v /etc/beatrice/node-token.pub:/keys/node-token.pub:ro \
  -v /home/devops/.claude:/root/.claude \
  -v /home/devops/.codex:/codex-login \
  beatrice-execution-node:<版本>
```

每一项都不是可选的：

| 参数 | 不加的后果 |
|---|---|
| `--init` | PID 1 用 tini 收割沙箱子进程。Python 当 PID 1 时，短命 `bwrap` 会变成僵尸并把节点打挂 |
| `--memory` + `--memory-swap` 同值 | 不加时用户并发一高就吃光整机内存，宿主先换页卡死，SSH、Docker、Nginx 一起没响应，只能断电重启。加了之后内存耗尽只在容器里触发 OOM：被杀的是用户的工具或引擎进程（沙箱进程的 OOM 优先级调高过），最坏是节点进程被杀、容器按 `--restart` 自己拉起来，宿主始终能登录。上限取「整机内存 − 给宿主留的」，宿主只跑 Docker 和 Nginx 时留 2G，同机还有别的服务就再加上它们的占用，例如 32G 的机器写 `30g`。两个值相同等于关掉容器的 swap，不让它慢慢换页拖死 |
| `--pids-limit` | 用户命令里一个 fork 炸弹就能耗尽整机进程号，宿主连 SSH 都开不了 |
| `--cap-add SYS_ADMIN` + 两个 `unconfined` | 沙箱起不来，operator 降权报 EPERM |
| `-p 127.0.0.1:8788:8788` | 必须只绑本机回环，由宿主 Nginx 对外。直接暴露到内网等于把节点裸奔 |
| `--log-opt` | 默认 json-file 不限大小，长期跑会把宿主盘吃满 |
| `-v .../mysql-ca.pem:ro` | 连不上 MySQL |
| `-v .../node-token.pub:ro` | 永远不就绪（`token_verifier` 为 false） |
| `-v /home/devops/.claude:/root/.claude` | **不要加 `:ro`**。节点刷新订阅时要写回同一份凭据并创建 `.oauth_refresh.lock`，只读会让续期失败 |
| `-v /home/devops/.codex:/codex-login` | 启用 Codex 时必加，不启用可以省略。挂整个目录、**不要加 `:ro`**：节点续期时由 codex 把新凭据写回 `auth.json`，只读会让续期失败。多个 Node 不要挂同一份登录目录。容器内路径要换时用环境变量 `AWB_CODEX_LOGIN_DIR` 指定 |

`--restart` 按现场规范可改。宿主 AppArmor 那两个开关见 1.1，容器内 `apparmor=unconfined` 不够。

### 1.7 批准节点

容器的第一个动作就是向 CP 报到。CP 此前没见过这个 `node_id`，于是**不会自动接纳它**，而是在管理端挂一条待审批：

打开管理端「节点」页，关键数字下面的「待审批」区块里会出现这台节点，显示它的 `node_id`、自报名称、对外地址、**来源地址**和首次报到时间。核对来源地址确实是你这台机器后点「批准」。批准前，这台节点在平台里等于不存在：看不到任何账号数据，也不参与账号分配。

- 名称在批准前可以直接在这一条的名称输入框里改，改完再批准。
- 如果这里显示「凭证与现有记录不符」，说明这个 `node_id` 在 CP 里已经有一台节点了，而报上来的凭证和它对不上——通常是那台节点重装/从备份恢复后丢了本地凭证。确认来源地址是你那台再批准；批准会作废那台节点此前的凭证。**拿不准就不要批**，先弄明白原来那台节点是不是还在。
- 点「拒绝」后这条不再打扰你；只有它换了凭证（确实重装过）才会重新出现。

批准后节点会在下一个报到周期自动上线（最多等一个心跳间隔，默认 15 秒），不需要重启容器。

也可以不用管理端，直接调 CP 的 `/rpc`。**下面两条命令都在 CP 主机执行**：`127.0.0.1:8788` 指 CP，`AWB_ADMIN_TOKEN` 必须是 CP 的 Admin token，不是 Node 的 token；容器内环境变量不会自动出现在宿主 shell，请先把已保管的 CP token 设置到当前 shell。

```bash
curl -s -X POST http://127.0.0.1:8788/rpc \
  -H "Authorization: Bearer $AWB_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"admin_node_registration_list","params":{}}'

curl -s -X POST http://127.0.0.1:8788/rpc \
  -H "Authorization: Bearer $AWB_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"admin_node_registration_approve","params":{"node_id":"node-01","name":"node-01"}}'
```

### 1.8 验收

访问 `http://127.0.0.1:8788/ready`，应返回 `status=ready`、`role=execution-node` 和正确的 `node_id`。`dependencies` 直接指出缺哪一项：

| 键 | 含义 |
|---|---|
| `database` | 连不上本 Node 的库——查地址、账号、CA 挂载 |
| `token_verifier` | 没读到 CP 签名公钥——回到 1.4 确认公钥已拷到 `/etc/beatrice/node-token.pub` 并挂进容器 |
| `node_identity` | `node_id` / `node_name` / `public_url` / `management_url` 有空的 |
| `cc_mgr_bundle` | cc-mgr bundle 不在或不可执行 |
| `claude_binary` | 容器里没有可执行的 `claude`（非默认名用 `AWB_CLAUDE_BIN` 指定） |

这两个键专治「报到没成」：

| 键 | 含义 |
|---|---|
| `node_agent.registered` | `false` 表示 CP 还没认下这台节点。旁边看 `node_agent.pending_approval`：为 `true` 就是还等着你在管理端点批准（见 1.7） |
| `node_agent.started` | `false` 表示上报线程没起来，查日志里 `node registration or heartbeat failed` |

启动失败且日志含 `isolation_host_apparmor_bwrap` 时，回到 1.1。

### 1.9 启用订阅认证（生产必经）

节点就绪后还差最后一步才算装完：把物理机那份 Claude 登录灌进平台，并让节点用订阅而不是网关。**顺序不能颠倒**——同步这个动作由 CP 转发到节点执行，节点没起来它会直接失败。

1. 确认节点已在线：管理端「节点」页能看到它，或 `curl -H "Authorization: Bearer $AWB_ADMIN_TOKEN" ...` 调 `admin_node_list`。
2. 同步凭据（`node_id` 就是 1.3 里 `AWB_NODE_ID` 填的那个，在 CP 主机执行）：

```bash
curl -s -X POST http://127.0.0.1:8788/rpc \
  -H "Authorization: Bearer $AWB_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"admin_node_claude_credential_sync","params":{"node_id":"<node_id>"}}'
```

返回 `result.synced.configured=true` 表示本次宿主登录同步成功，`result.subscription.configured=true` 表示返回状态里已经有 Claude 订阅凭据；两者都不表示认证模式已切换，模式要看 `result.mode`。它读的是容器内 `/root/.claude`，也就是 1.2 挂进去的物理机目录；报目录为空或不可写时，回查挂载是否漏了、或误加了 `:ro`。此命令同样在 **CP 主机使用 CP Admin token** 执行。

3. 切 Claude 认证模式：在管理端「平台设置 → 认证方式」把 **Claude** 的模式设为 `claude_subscription` 并保存，确认节点已同步此模式且 Claude 凭据为「已配置」。它不会替 Codex 切模式；默认尚未设置的引擎模式是 `gateway`，仅同步凭据不会改变模式，不能据此把生产配置当成已完成。

只同步不切模式，会话仍然走网关——所以第 3 步不能省。

订阅模式的出网要求在这里才真正生效，先过一遍[附录 B](#附录-b-claude-订阅与出网)的判定命令。

### 1.10 Codex ChatGPT 订阅认证（启用 Codex 时必经）

Codex 的凭据就是 1.2 末尾在物理机登录、挂到容器 `/codex-login` 的那份 `~/.codex`。节点不另存副本，每次用时现读这份文件；节点每 5 分钟看一次，access token 剩不到一小时或被拒时，以该目录属主的身份起一个临时 codex 进程续期，新凭据由 codex 写回同一份 `auth.json`。用户的 Codex 会话只拿到短期 access token，拿不到 refresh token，也看不到这个目录。客户端的 Codex 登录写在用户 PC 本机，与这里无关。

和 1.9 一样，下面几步要等节点就绪后做，命令都在 **CP 主机使用 CP Admin token** 执行。

1. 确认挂载：在 Node 主机执行 `docker exec beatrice-node-01 ls -l /codex-login/auth.json`，文件应存在。不存在就回查 `-v` 是否漏了、路径是否指向登录用的那个账号。
2. 同步登录（`node_id` 同 1.9）：

```bash
curl -s -X POST http://127.0.0.1:8788/rpc \
  -H "Authorization: Bearer $AWB_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"admin_node_codex_credential_sync","params":{"node_id":"<node_id>"}}'
```

返回 `result.synced.configured=true` 表示节点读到了这份登录，`result.synced.plan_type` 是订阅档位。`result.subscription.host_store.writable` 应为 `true`，为 `false` 时 `reason` 会说明原因，通常是误加了 `:ro`。同步只重新读一次挂载的登录，不切模式；如果 Codex 已经是订阅模式，它还会停掉正在运行的 Codex 进程，让下一次会话按新账号启动。

3. 验证：

```bash
curl -s -X POST http://127.0.0.1:8788/rpc \
  -H "Authorization: Bearer $AWB_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"admin_node_codex_credential_verify","params":{"node_id":"<node_id>"}}'
```

节点会真起一次 codex 向 OpenAI 查询账号与余量。`result.verify.ok=true` 才算通过，`result.verify.detail` 形如 `chatgpt account, plan=plus`；失败时 `detail` 给出原因，出网问题先过一遍[附录 C](#附录-c-codex-订阅与出网)。

4. 切 Codex 认证模式：在管理端「平台设置 → 认证方式」把 **Codex** 的模式设为 `claude_subscription` 并保存。两个引擎共用这个模式值，对 Codex 来说就是 ChatGPT 订阅，并非 Claude 账号。切换会停掉正在运行的 Codex 进程。只同步不切模式，Codex 会话仍然走网关。
5. 用分配到该 Node 的验收账号新建一个 Codex 会话发一次请求，能正常回复、会话标题自动生成才算完成。标题走的是另一条链路（见[附录 C](#附录-c-codex-订阅与出网)），回复正常而标题一直不出来，多半是那条链路被代理拦了。管理端「节点详情 → 引擎与认证」页签里能看到 Codex 的认证区和「Codex 订阅余量」，余量应显示已用百分比。

上面第 2、3 步也可以在管理端「节点详情 → 引擎与认证」页签的 Codex 区里点「从节点 Codex 登录同步」「验证凭据」完成。同一区里的「清除凭据」会删掉挂载目录里的 `auth.json`，物理机那份登录随之失效，之后要在物理机重新 `codex login` 再同步；不是换账号就不要点。

每台启用 Codex 的 Node 都要分别完成登录、同步、验证与验收；`/ready` 就绪不等于 Codex 认证成功。

**曾按旧版手册手工导入过 Codex 凭据的 Node**：升级后不用重新导入。容器没挂 `/codex-login` 时，节点会自动把原来导入的凭据迁到 `/data/codex-login/auth.json` 继续使用，并删除旧的导入文件；旧凭据缺字段（如 refresh token、id token）时不迁移，节点日志里会有 `legacy codex credential is incomplete`，此时按本节从头配置。迁移后的凭据只在节点数据卷里，物理机上没有对应的登录，建议找机会改成挂载：按 1.2 末尾登录，起容器时加上 `/codex-login` 挂载，再做一次第 2、3 步。挂了 `/codex-login` 就以挂载为准，迁移过的那份不再使用。

### 1.11 端到端验证

按[总览第 5 节](部署手册-生产总览.md)建测试账号并分配到这台节点，客户端登录后分别用 Claude 和已启用的 Codex 走通新建会话、模型请求、文件操作和终端操作。这一步过了才算这台 Node 能接用户。

## 2. 加一台新 Node

**走完第 1 节即可**，只多两件与已有环境相关的事：

- 数据库：复用 `init-databases.sql` 里的 Node 段，改库名、账号、来源主机、密码，库名账号与已有 Node 区分开，再对该库执行 `init-schema-node.sql`。
- 不用动任何全局 SQL，也不用管别的 Node 在跑什么。

第 1 节里的节点公钥（1.4）可以直接从任意一台已有 Node 上拷 `/etc/beatrice/node-token.pub`，省去回 CP 主机取一次。

## 3. 已有机器升级

本包仅支持 1.5.0 升到 1.6.0，使用[总览 3.2 的全平台升级顺序](部署手册-生产总览.md#32-每版改表结构)。本版 Node 库有 ALTER（`alter-node-1.5.0-to-1.6.0.sql`），按本节第 4 步执行 ALTER 后，Node 既可以按第 5 步手工起新版，也可以在 CP 升到 1.6.0 并部署好执行器后走 [3.2](#32-管理端一键升级-node) 在管理端一键升级。Node 库的 ALTER 不要求 Node 先停服。

手工升级时，每台 Node 主机按以下步骤参与同一个变更窗口：

1. `docker load -i images/beatrice-execution-node-1.6.0.tar`，记录旧镜像 tag 和原环境、挂载配置。
2. 暂停全平台用户访问和自动任务，停这台主机上的全部 Node 容器；等待 CP 与**所有其他 Node**停服，逐台确认容器及 agent 子进程退出，DBA 确认全部应用库停止写入。
3. 在全平台持续停写期间，备份该主机每个 Node 的数据库与持久化 `/data`；与 CP 和其他 Node 的备份保持同一停写时间点，记录对应旧镜像 tag，保管宿主 Claude 登录目录等外部凭据挂载。没有可恢复的一致备份不要继续。
4. DBA 核对该主机每个 Node 库的 schema 为 v8，然后对每个 Node 库执行 `sql/alter-node-1.5.0-to-1.6.0.sql`，确认落到 v9。
5. 新版 CP 就绪后，用 `beatrice-execution-node:1.6.0` 起各 Node，**环境变量、挂载、端口保持不变**，`/data` 沿用同一个卷，仍保持用户访问关闭。
6. 等全部 Node `/ready` 返回 `ready`，在 CP 管理端确认全部节点在线、认证配置沿用，验收账号走通会话、模型、文件和终端后统一恢复访问与自动任务。

本次升级不采用逐台滚动：不能一台已备份或已迁移，其他旧 CP / Node 仍在写入。

### 3.1 管理端一键更新 Claude Code / Codex

管理端「引擎与升级」页的「引擎版本」页签可以让所有 Node 自己从官方源下载最新版，不需要管理员上传包或进入容器执行更新。Control Plane 先锁定一次 Claude Code 与 Codex 的确切版本，在线 Node 立即领取，离线 Node 恢复心跳后自动领取。

使用前确认 npm / managed 模式的 Node 容器和 Control Plane 容器能访问 `registry.npmjs.org`；native Claude 更新使用 Claude 官方更新器的网络配置。Codex 取对应平台包（如 `@openai/codex@<版本>-linux-x64`）里的二进制。Node 访问官方源失败时自动改用 `registry.npmmirror.com`；网络两个都不通就按下文配内网镜像。网络类失败（取不到版本信息、下载超时、安装失败）节点每 5 分钟自动重试同一轮目标，也可在管理端手动重试。`AWB_CLAUDE_BIN` / `AWB_CODEX_BIN` 指到默认值以外的路径时，节点视为手工管理该引擎，更新和回滚会被拒；不设，或设成默认值（`claude`、镜像内 codex 路径），节点自己管理。

操作路径：点击「检查更新」确认两个版本，再点击「全部更新」并确认；只更新部分节点或引擎时，在节点 × 引擎矩阵里勾选格子 / 整行 / 整列后点「更新所选」。npm / managed 模式节点会下载到 `/data/engine-runtimes/`，校验官方 npm integrity 后保存版本；native Claude 由官方更新器原地更新，完成后重新探测版本；已是目标版本的引擎直接跳过，不中断任务；失败会保留原版本并在页签里显示原因。单个包下载超过 10 分钟按失败处理；发起后 60 分钟仍没到终态的节点（卡死、断联后没再上报），页签直接显示失败，可以重试或回滚（每格各有按钮）。更新进行中不能回滚。`current` 和 `previous` 只在 Linux Node 上用原子链接切换，Windows 开发机不能模拟这一步。

校验成功后，节点立即停止对应引擎的全部运行进程，再切换到新版本；该引擎正在执行的任务会中断，另一引擎和终端、文件服务不受影响。下一次打开任务时会立即由新版进程接管，不必重启 Node 容器。更新期间该引擎的新发送会被暂时拒绝，失败时保持原版本。管理端回滚也会立即停止对应引擎的任务并切回上一版本。

节点状态含义：`pending` 等待节点下一次心跳领取（15 秒内），`downloading` 下载校验中，`takeover` 正在接管，`applied` 已接管，`failed` 保留原版本并显示原因、可重试，`offline` 表示节点上线后自动补同步。进度由各节点随心跳上报，Control Plane 重启不影响正在进行的更新。

每个格子在进行中会显示当前阶段（排队、查询版本、下载并带已下载 / 总大小和进度条、解压、安装依赖、校验、切换版本）、下载来源 registry 和已用时间；整张表头显示本轮已结束项数。失败时给出中文原因和处理建议（原始报错在悬停提示里），可自动重试的失败还会显示节点多久后重试。有更新进行时，「全部更新」「更新所选」和各格「更新 / 重试」置灰，正在更新的引擎不能回滚；一轮结束后弹出成功 / 失败汇总。

注意事项:
- 数据目录 `/data` 下是各 operator 的工作区、状态和已下载的引擎版本，换卷等于清空用户数据。
- `/root/.claude` 的挂载必须保持读写且指向物理机同一目录，否则订阅凭证会在升级后失联。启用了 Codex 的 Node，`/codex-login` 的挂载同理。
- 宿主 AppArmor 开关是宿主级的，升级容器镜像不影响；但**宿主包升级可能重新启用 `bwrap-userns-restrict`**，升级宿主后回查一次 1.1 的验证命令。
- 旧版 Node 不支持新版 schema。确需恢复时，保持访问关闭、停掉 CP 与全部 Node，按恢复方案同时恢复第 3 步的全部数据库、各角色 `/data`、外部凭据挂载和对应旧镜像；不要让旧镜像直接连接已升级的库。

### 3.2 管理端一键升级 Node

前提：CP 主机已按 [CP 篇第 3 节](部署手册-生产-CP.md#3-node-升级执行器)部署执行器，要升级的 Node 都写进了它的 inventory。**[总览 3.2](部署手册-生产总览.md#32-每版改表结构) 列出本版有 Node 库 ALTER 时，由 DBA 在备份之后、发起之前执行 ALTER（Node 库的 ALTER 不要求 Node 先停服，在跑的旧版 Node 只在启动时检查库版本，该脚本只新建表），再从下面第 3 步发起；执行器只换镜像，不动库。**

1. 按 CP 篇第 2 节先把 CP（和执行器）升到新版本。CP 必须先于 Node。
2. 暂停全平台用户访问和自动任务，由 DBA 备份全部 Node 库。要同时备份各 Node 的 `/data`，在 inventory 里给这台 Node 写 `node_backup_dir=<宿主目录>`，执行器会在停服后、起新版前打包到那里（`/data` 有多大就要留多大的空间）。
3. 管理端「引擎与升级」页的「节点镜像」页签点「上传节点镜像」，**同时选中**发布包 `images/` 下的 `beatrice-execution-node-<版本>.tar` 和 `beatrice-execution-node-<版本>.tar.sig`。签名不对的包会被拒。
4. 点「升级节点…」，按三步走：选版本 → 选节点（默认全选）→ 核对并确认，勾选确认后点「开始升级」。镜像列表里这个版本那一行的「升级到此版本」会进同一个向导。
5. 页面上显示各节点结果和 Ansible 日志。执行器的顺序是：先把镜像分发到全部选中的宿主并核对哈希、导入；任何一台在这一步出错就整批中止，谁都不停。然后**全部停服**，再全部起新版、等 `/ready`。哪台按 `node_ready_retries × node_ready_delay`（默认 5 分钟）没就绪，就自动换回它**原来的镜像 ID**（不是 tag，tag 可能已被新包覆盖），这台标为失败。升级成功的宿主上只留这一版和上一版的节点镜像，更早的、没有容器在用的旧镜像会被删掉；以后要回到更早的版本，照样选那一行再升级，镜像包会重新分发。
6. 全部显示「已升级」、节点列表里的「当前版本」都是新版本后（1.3.0 及更早的 Node 不上报真实版本，升级前显示为 `0.1.0`），按第 3 节第 6 步验收，再恢复访问和自动任务。

有节点失败时，日志里能看到卡在哪一步。回滚后执行器会再等一次 `/ready`（`node_rollback_ready_retries`，默认 2 分钟）并检查容器状态，两种结果分开报：
- 日志说「已回滚到镜像 …」：旧镜像真的起来了，排查完可以对它单独再发起一次。
- 日志说「旧镜像 … 无法启动（状态 …），节点已停」：旧镜像起不来，节点现在是停的。最常见原因是本版已经 ALTER 过 Node 库、库版本高于旧镜像，旧版本启动即拒绝；这时不要反复重试回滚，按第 3 节末尾的恢复方案处理。

想回到旧版本，就选旧版本那一行再升级一次；如果新版本改过 Node 表结构，库的版本已高于旧镜像，旧版本会拒绝启动，不能靠再升级一次回退，回退按第 3 节末尾的恢复方案处理。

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

带正确 UA 仍 403（例如出口 IP 被拦）时，给 Node 容器加代理环境变量，与宿主机 CLI 同一出口。刷新用的 CLI 子进程、目录/用量接口、Claude 会话子进程和起标题等辅助调用都吃这组变量（Codex 订阅的辅助调用也会吃，见附录 C）：

```dotenv
HTTPS_PROXY=http://<代理地址>:<端口>
NO_PROXY=127.0.0.1,localhost,<CP 内网域名>,<MySQL 私网地址>
```

## 附录 C Codex 订阅与出网

### 刷新机制

Codex 订阅凭据的续期由容器内的 codex 自己完成：节点以 `/codex-login` 目录属主的身份起一个临时 codex 进程，让它续期并写回 `auth.json`，节点只看 access token 有没有换代。所以现场要保证：

- `/codex-login` 整目录读写挂载（见 1.6）。
- 物理机上不同时使用这份登录，多个 Node 不共用同一个登录目录（见 1.2 末尾）。
- 节点能直接访问 `chatgpt.com`（会话、余量、模型目录、起标题等辅助调用）和 `auth.openai.com`（续期）。

### 判定链路是否通

在 Node 宿主机或容器内执行。输出任何非 `000` 的状态码（含 401、403）都说明链路通，这里只判网络能不能到；输出 `000` 是连不上或超时，说明出口被拦：

```bash
curl -s -o /dev/null -w '%{http_code}\n' -m 15 https://chatgpt.com/backend-api/codex
curl -s -o /dev/null -w '%{http_code}\n' -m 15 https://auth.openai.com/
```

**Codex 会话和续期不读 Node 容器的 `HTTPS_PROXY` / `NO_PROXY`**：续期用的临时 codex 进程和用户的 Codex 会话都不经过附录 B 那组代理变量，要求节点能直连上面两个域名，出口被拦时在网络层放行，不要指望加代理变量解决。

例外是起标题、AI 命名这类辅助调用：它们由节点进程自己发到 `chatgpt.com`，**会**跟随容器的 `HTTPS_PROXY`。按附录 B 配了代理、而那个代理到不了 `chatgpt.com` 时，Codex 会话能正常回复但标题生成不出来。这时把 `chatgpt.com` 加进 `NO_PROXY`，让它和 Codex 会话一样直连。
