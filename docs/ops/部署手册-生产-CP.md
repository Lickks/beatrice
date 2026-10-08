# Beatrice 生产部署：Control Plane

CP 是控制面，管账号、节点归属、模型目录和客户端发版。共用前提（拓扑、MySQL、Nginx、验收总表）见 [生产部署总览](部署手册-生产总览.md)。

| 你的情况 | 跳到 |
|---|---|
| 全新机器第一次装 CP | 第 1 节 |
| 已有 CP，升级到新版本 | 第 2 节 |

## 1. 全新机器部署

### 1.1 前置

- 共享 MySQL 上已建好 CP 库和账号，并执行过 `sql/init-schema-control.sql`（见[总览 3.1](部署手册-生产总览.md)）。
- 宿主 Nginx 已按[总览第 4 节](部署手册-生产总览.md)配好，反代到 `127.0.0.1:8788`。
- 镜像已 `docker load`。
- MySQL CA 已放到宿主，待挂进容器。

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
```

`AWB_MYSQL_DATABASE` 与 `AWB_CONTROL_MYSQL_DATABASE` 都填 CP 库名，两个填同一个值。

`AWB_ADMIN_TOKEN` 是管理端登录口令，**自己生成、必须填**：

```bash
openssl rand -hex 32
```

生成后记下来——登录管理端、后面建节点调 `/rpc` 都要用它。**漏填的后果是它静默用镜像里的开发默认值 `admin-dev-token-change-me`**，等于管理端没有口令。填错或想换就改这个变量再重启容器。

### 1.3 容器要求

- 镜像 `beatrice-control-plane:<版本>`。
- 数据目录挂到容器 `/data`（持久化，含签名密钥和客户端发版产物）。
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

就绪后登录管理端，在「资源」页确认节点列表可用，再按 [Node 篇](部署手册-生产-Node.md) 登记并接入第一台 Node。

## 2. 已有机器升级

本包仅支持 1.1.0 / 1.1.1 升到 1.2.0。升级必须遵守[总览 3.2 的全平台顺序](部署手册-生产总览.md#32-每版改表结构)，由 CP、全部 Node 主机与 DBA 共同确认停写及一致备份。

CP 主机的操作：

1. `docker load -i images/beatrice-control-plane-1.2.0.tar`，记录旧镜像 tag 和当前环境、挂载配置。
2. 暂停全平台用户访问和自动任务，停旧 CP；等待**全部 Node 同时停服**，逐台确认容器及 agent 子进程退出，DBA 确认所有应用库停止写入。
3. 在全平台持续停写期间，与全部 Node 一起备份：CP 的 `beatrice_control` 与持久化 `/data` 必须来自同一停写时间点，并记录对应旧镜像 tag。没有可恢复的一致备份不要继续。
4. DBA 对 `beatrice_control` 执行 `sql/alter-control-1.1.0-to-1.2.0.sql`，核对 CP schema 为 v12；等待全部 Node 库执行当前 Node ALTER 并核对为 v6。
5. 用 `beatrice-control-plane:1.2.0` 起容器，**环境变量、挂载、端口保持不变**，仍保持用户访问关闭。
6. 等 `/ready` 返回 `ready`，强刷管理端确认界面更新；核对模型分组、模型显示名、上下文窗口、辅助模型与手工模型仍在。全部新版 Node 启动、全平台验收通过后再恢复访问和自动任务。

注意事项：

- 数据目录 `/data` 必须沿用同一个卷。签名密钥在里面，换卷等于换了签发方，所有 Node 会验签失败。
- ALTER 会搬迁模型属性、分组、手工模型标记和最近登录时间；新版 CP 启动时还会检查并续完中断的迁移。`/ready` 就绪且管理端核对通过后再恢复访问。
- 客户端发版产物也在 `/data` 下，同样不能丢。

卸载或回退旧版本不在交付范围。旧版 CP 会拒绝新版 schema，**不能只把容器换回旧镜像**。确需恢复时，保持用户访问关闭、停掉 CP 与全部 Node，由运维按恢复方案同时恢复第 3 步的全部数据库、各角色 `/data` 和对应旧镜像；这些必须来自同一个升级前停写时间点。
