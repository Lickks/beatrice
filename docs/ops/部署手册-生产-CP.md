# Beatrice 生产部署：Control Plane

CP 是控制面，管账号、节点归属、模型目录和客户端发版。共用前提（拓扑、MySQL、Nginx、验收总表）见 [生产部署总览](部署手册-生产总览.md)。

| 你的情况 | 跳到 |
|---|---|
| 全新机器第一次装 CP | 第 1 节 |
| 已有 CP，升级到新版本 | 第 2 节 |
| 想在管理端一键升级 Node | 第 3 节，部署一次 Node 升级执行器 |

## 1. 全新机器部署

### 1.1 前置

- 共享 MySQL 上已建好 CP 库和账号，并执行过 `sql/init-schema-control.sql`（见[总览 3.1](部署手册-生产总览.md)）。
- 宿主 Nginx 已按[总览第 4 节](部署手册-生产总览.md)配好，反代到 `127.0.0.1:8788`。
- 镜像已 `docker load`。
- MySQL CA 已放到宿主，待挂进容器。
- MinIO 由现场配好，本手册不提供取值（见 1.2）。

### 1.2 环境变量

```dotenv
AWB_ROLE=control-plane
AWB_MYSQL_HOST=<共享MySQL私网地址>
AWB_MYSQL_PORT=3306
AWB_MYSQL_USER=beatrice_cp
AWB_MYSQL_PASSWORD=<CP数据库密码>
AWB_MYSQL_DATABASE=beatrice_control
AWB_CONTROL_MYSQL_DATABASE=beatrice_control
AWB_MYSQL_SSL_CA=/run/secrets/mysql-ca.pem
AWB_DATA_DIR=/data
AWB_ADMIN_TOKEN=<CP Admin token>
AWB_PUBLIC_BASE_URL=http://beatrice.bgintech.local
AWB_TOKEN_SIGNING_PRIVATE_KEY=/data/signing/node-token.key
AWB_TOKEN_SIGNING_PUBLIC_KEY=/data/signing/node-token.pub
AWB_OBJECT_STORE_ENDPOINT=
AWB_OBJECT_STORE_ACCESS_KEY=
AWB_OBJECT_STORE_SECRET_KEY=
AWB_OBJECT_STORE_BUCKET=
AWB_OBJECT_STORE_SECURE=
```

`AWB_MYSQL_DATABASE` 与 `AWB_CONTROL_MYSQL_DATABASE` 都填 CP 库名，两个填同一个值。

`AWB_ADMIN_TOKEN` 是管理端登录口令，**自己生成、必须填**：

```bash
openssl rand -hex 32
```

生成后记下来——登录管理端、后面建节点调 `/rpc` 都要用它。**漏填的后果是它静默用镜像里的开发默认值 `admin-dev-token-change-me`**，等于管理端没有口令。填错或想换就改这个变量再重启容器。

`AWB_OBJECT_STORE_*` 五项是 MinIO 的连接信息，只有 CP 需要，Node 不用配。**生产 MinIO 已由现场配好，本手册留空、不提供取值**：沿用 CP 现有的配置，不要改动；拿不准时找配置 MinIO 的负责人确认。团队空间的附件、上传的项目压缩包、客户端安装包、Node 镜像包和头像图片都存在这个桶里，不放在 CP 的数据目录。

CP 每次启动都会先自检 MinIO：配置缺项、连不上或密钥不对、桶不存在又建不了、账号缺读写删权限，任何一项不满足 CP 都会直接退出，容器日志第一行写明是哪一项。看到容器起来就退出时，先 `docker logs` 看这一行。

### 1.3 容器要求

- 镜像 `beatrice-control-plane:<版本>`。
- 数据目录挂到容器 `/data`（持久化，含签名密钥）。
- 容器能访问 MinIO 的地址和端口。
- MySQL CA 只读挂到 `/run/secrets/mysql-ca.pem`。
- 容器端口 `8788` **只绑宿主 `127.0.0.1:8788`**。
- 重启策略由运维按现场规范配置。

首次启动后，CP 在数据目录生成 `signing/node-token.key`（私钥）和 `signing/node-token.pub`（公钥）。**私钥只留在 CP，永远不要拷出去**；公钥每台 Node 都要用，容器里它是 `/data/signing/node-token.pub`。装 Node 时怎么从 CP 取出来的命令，见 [Node 篇 1.4](部署手册-生产-Node.md)。

### 1.4 验收

访问 `http://127.0.0.1:8788/ready`，应返回：

```json
{"status": "ready", "role": "control-plane", "dependencies": {...}}
```

不 ready 时 `dependencies` 会指出具体缺项：

| 键 | 含义 |
|---|---|
| `database` | 连不上 MySQL——查地址、账号、CA 挂载 |
| `signing_private_key` | `/data/signing/node-token.key` 不存在或不可读——查数据目录挂载与权限 |
| `signing_public_key` | 配了公钥路径但文件不在 |
| `object_store` | 连不上 MinIO——查地址、端口、网络和账号密钥；CP 启动时自检通过，运行中 MinIO 不可达也会变成这一项 |

就绪后登录管理端，在「节点」页确认节点列表可用，再按 [Node 篇](部署手册-生产-Node.md) 登记并接入第一台 Node。

## 2. 已有机器升级

本包仅支持 1.5.0 升到 1.6.0。升级必须遵守[总览 3.2 的全平台顺序](部署手册-生产总览.md#32-每版改表结构)，由 CP、全部 Node 主机与 DBA 共同确认停写及一致备份。

CP 主机的操作：

1. `docker load -i images/beatrice-control-plane-1.6.0.tar`，记录旧镜像 tag 和当前环境、挂载配置。
2. 暂停全平台用户访问和自动任务，停旧 CP；等待**全部 Node 同时停服**，逐台确认容器及 agent 子进程退出，DBA 确认所有应用库停止写入。
3. 在全平台持续停写期间，与全部 Node 一起备份：CP 的 `beatrice_control`、持久化 `/data` 与 MinIO 专用桶必须来自同一停写时间点，并记录对应旧镜像 tag。没有可恢复的一致备份不要继续。
4. DBA 核对 `beatrice_control` 的 schema 为 v14、全部 Node 库为 v8，然后对 `beatrice_control` 执行 `sql/alter-control-1.5.0-to-1.6.0.sql`，确认仍为 v14（只动 `team_*` 各表，见[总览 3.2](部署手册-生产总览.md#32-每版改表结构)）。
5. 用 `beatrice-control-plane:1.6.0` 起容器，**环境变量、挂载、端口沿用原配置**（MinIO 的 `AWB_OBJECT_STORE_*` 五项同样原样保留，不要改），仍保持用户访问关闭。这次要改用管理端一键升级 Node 的，环境变量里按第 3 节加上 `AWB_UPGRADER_TOKEN`，CP 就绪后再起执行器；本版 Node 库有 ALTER，发起一键升级前由 DBA 先执行完 Node 库的 ALTER（不要求 Node 先停服），见 Node 篇 3.2。
6. 等 `/ready` 返回 `ready`，强刷管理端确认界面更新；核对模型分组、模型显示名、上下文窗口、辅助模型与手工模型仍在。全部新版 Node 启动、全平台验收通过后再恢复访问和自动任务。

注意事项：

- 数据目录 `/data` 必须沿用同一个卷。签名密钥在里面，换卷等于换了签发方，所有 Node 会验签失败。
- 客户端安装包、Node 镜像包、团队附件、头像图片和客户端上报的日志都在 MinIO 专用桶里，换桶、清桶等于丢这些数据；桶的备份由 MinIO 的运维负责。
- 搬进 MinIO 之后，`/data` 里原来的 `client-releases/`、`node-images/`、`team-blobs/`，以及各 Node `/data` 里的 `client-logs/` 不再被读取，也不会被自动删除。确认新版本验收通过、桶里数据齐全后再手动清理；要恢复旧版本时它们还要用。

卸载或回退旧版本不在交付范围。旧版 CP 会拒绝新版 schema，**不能只把容器换回旧镜像**。确需恢复时，保持用户访问关闭、停掉 CP 与全部 Node，由运维按恢复方案同时恢复第 3 步的全部数据库、各角色 `/data` 和对应旧镜像；这些必须来自同一个升级前停写时间点。

## 3. Node 升级执行器

部署后，Node 升级可以在管理端「引擎与升级」页的「节点镜像」页签完成：上传发布包里的 Node 镜像，点「升级节点…」，按向导选版本、选节点、核对并确认，执行器自动到各 Node 宿主上分发镜像、停服、换镜像、等就绪，起不来的自动换回原镜像。不部署它，Node 照旧按 [Node 篇第 3 节](部署手册-生产-Node.md#3-已有机器升级)手工升级。

执行器和 CP 用同一个镜像，在 CP 主机上单独起一个容器。它用 SSH 登录各 Node 宿主执行 `docker` 命令，所以能登录 Node 宿主的私钥**只放在执行器里**，不挂进 CP 容器。执行器只升级发版私钥签过名的镜像；每台 Node 用什么参数起容器写在本机的 inventory 里，管理端改不了。

### 3.1 准备（CP 主机，一次性）

以下文件都放在 `/etc/beatrice/ansible/`，属主 root，目录 `chmod 700`。

1. **执行器令牌**：`openssl rand -hex 32` 生成一个，CP 的环境变量文件加一行 `AWB_UPGRADER_TOKEN=<令牌>` 并重启 CP。执行器起容器时填同一个值。
2. **SSH 密钥**：

   ```bash
   ssh-keygen -t ed25519 -N '' -C beatrice-node-upgrader -f /etc/beatrice/ansible/id_ed25519
   ```

   把 `id_ed25519.pub` 加到每台 Node 宿主上执行器登录账号的 `~/.ssh/authorized_keys`。这个账号要能免密 `sudo` 执行 `docker`；只在 docker 组、不能免密 sudo 的账号也行，inventory 里改写 `ansible_become=false`，并加 `node_image_dir=<该账号家目录下的一个目录>`。宿主要有 `python3`（Ubuntu / Debian / Rocky 自带）。
3. **宿主指纹**：对每台 Node 宿主执行 `ssh-keyscan -t ed25519 <宿主地址> >> /etc/beatrice/ansible/known_hosts`，并和宿主上 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 的指纹逐台核对。执行器只连 `known_hosts` 里认得的宿主。SSH 不在 22 端口时，`ssh-keyscan` 加 `-p <端口>`，inventory 里这台加 `ansible_port=<端口>`。
4. **inventory**：从镜像里取模板，按注释给每台 Node 写一行：

   ```bash
   docker run --rm --entrypoint cat beatrice-control-plane:<版本> /opt/awb/ansible/inventory.example.ini \
     > /etc/beatrice/ansible/inventory.ini
   ```

   行首名字必须等于这台节点的 `AWB_NODE_ID`；`node_run_args` 照抄这台 Node 现在 `docker run` 的参数（去掉 `-d --name` 和镜像名）。新增 Node、改了 Node 的启动参数，都要同步改这里。升级会按这行参数重建容器，进容器手改的东西（比如往 `/etc/hosts` 加域名）会丢，要写成 `--add-host <域名>:<IP>` 放进参数里。`--init` 由升级剧本自己加，这里写不写都行。
5. `chmod 600 /etc/beatrice/ansible/*`

### 3.2 起容器

```bash
docker run -d \
  --name beatrice-node-upgrader \
  --restart unless-stopped \
  --network host \
  --log-opt max-size=32m --log-opt max-file=5 \
  -e AWB_ROLE=node-upgrader \
  -e AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788 \
  -e AWB_UPGRADER_TOKEN=<与 CP 相同> \
  -v /etc/beatrice/ansible:/etc/beatrice/ansible:ro \
  -v beatrice-node-upgrader-data:/data \
  beatrice-control-plane:<版本>
```

`--network host` 让它能访问只绑在宿主回环上的 CP，也能直连各 Node 宿主的 SSH。数据卷只用来临时存放升级中的镜像包，要留出一个 Node 镜像（约 2.3 GB）的空间。

验收：在 CP 主机上对每台 Node 执行 `ssh -i /etc/beatrice/ansible/id_ed25519 <账号>@<宿主> docker ps`（需要 sudo 的加 `sudo`），不用输密码就能列出容器；再打开管理端「引擎与升级」页的「节点镜像」页签，顶部不再提示「执行器还没连上控制面」。

### 3.3 升级执行器

随 CP 一起换：CP 换成新版本镜像时，执行器也删掉旧容器、用同一个新版本 tag 按 3.2 重新起。`/etc/beatrice/ansible/` 不用动。

## 4. 聊天工具渠道（可选）

数字员工接钉钉、泛微 E10 都是可选功能，默认关闭。不用就跳过本节，什么都不用配。要用时，先在管理端「平台设置 → 对外访问」填好对外访问地址，再到「平台设置 → 聊天工具渠道」打开对应平台。

### 4.1 钉钉

- CP 容器要能访问外网的 `api.dingtalk.com`（HTTPS 443）和钉钉 Stream 网关（`wss://`，地址由钉钉下发）。CP 主动连钉钉，钉钉不需要访问 CP。
- 需要代理时，给 CP 容器设 `HTTPS_PROXY`，连钉钉的长连接和开放平台接口会走它。成员发来的图片要从钉钉给的下载地址直接取，这一步不走代理，CP 要能直接访问外网（为了拦住指向内网的地址）。
- 应用要开通 `qyapi_chat_manage` 权限：群里 @ 机器人时要查它在群里的名字，好把 @ 去掉；没开也能用，界面上会提示。
- 每名数字员工对应钉钉开放平台上的一个企业内部应用：打开机器人能力，消息接收模式选 **Stream 模式**。员工所有者在客户端填 AppKey 和 AppSecret。

### 4.2 泛微 E10

- E10 要能访问 CP 的对外访问地址。机器人回调和桥接插件都由 E10 主动发起访问，CP 不会去连 E10。
- 在管理端「聊天工具渠道」填一个**泛微桥接令牌**（至少 16 位随机串）后，再打开泛微。
- 在 E10 二开服务里部署桥接插件。插件不在发布包里，源码在 Beatrice 代码仓的 `deploy/weaver-bridge/secondev-beatrice-bridge`，向研发要用 E10 二开 SDK 编译好的 jar，放进 `weaver-secondev-service`。配置项写在 `weaver-secondev-service.properties` 里，单机部署也可以用 JVM `-D` 参数传：

  | 配置项 | 填什么 |
  |---|---|
  | `beatrice.bridge.url` | CP 的对外访问地址，例如 `https://beatrice.example.com` |
  | `beatrice.bridge.token` | 管理端填的泛微桥接令牌 |
  | `beatrice.bridge.tenant-key` | E10 租户 key（上传文件用） |
  | `beatrice.bridge.employee-id` | 可选。上传文件记在哪个 E10 用户名下，不填就记在提问的人名下 |

- 每名数字员工对应一个 E10 组织级机器人。在机器人设置里，「自定义回调」地址填 `<对外访问地址>/team/hooks/weaver/callback`，再设一个回调密钥（至少 8 位，每个机器人各用各的，不能重复）。员工所有者在客户端填机器人 Token 和这个回调密钥。
- 验收：插件启动后，日志里有 `beatrice bridge starting`。客户端里数字员工的泛微连接显示「已连接」。如果显示「连接出错」，悬停能看到原因，一般是插件没有在轮询：查 `beatrice.bridge.url` 能不能访问到，以及令牌是否一致。
