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

CP 升级是换镜像重启。数据库通常不动，只有[总览 3.2](部署手册-生产总览.md) 里终点版本高于现场当前 schema 版本的脚本需要先跑。

步骤：

1. 按[总览 3.2](部署手册-生产总览.md)查 `beatrice_control` 当前的 schema 版本，把终点版本高于它的脚本按顺序跑完。没有这样的脚本就跳过这步。
2. `docker load -i images/beatrice-control-plane-<版本>.tar`。
3. 停旧容器，用新 tag 起——**环境变量、挂载、端口保持不变**。
4. 等 `/ready` 返回 `ready`，再强刷管理端页面确认界面已更新。

注意事项：

- 数据目录 `/data` 必须沿用同一个卷。签名密钥在里面，换卷等于换了签发方，所有 Node 会验签失败。
- 存量数据搬迁（模型属性、分组）由 CP 启动时自动完成，看到日志跑完再开始用。
- 客户端发版产物也在 `/data` 下，同样不能丢。

卸载或回退旧版本不在交付范围。要回退就用旧镜像重启容器——数据目录里的表结构升级不回滚，回退前先确认旧版能容忍新 schema。
