# Beatrice 生产离线部署

本目录提供三个生产角色：

- `mysql/`：全环境只部署一次的共享 MySQL，负责首次创建数据库和最小权限账号。
- `control-plane/`：控制面应用，连接共享 MySQL。
- `execution-node/`：执行节点应用，每台主机一个实例，连接共享 MySQL。

生产主机不能访问 Internet。Compose 不包含 `build`，应用镜像由 `.env` 显式指定，并使用 `pull_policy: never`。镜像、MySQL CA、签名公钥和证书必须通过受控离线介质导入。

## 主机要求

- Linux、Docker Engine、Docker Compose v2、Bash、`curl`、`sha256sum` 和 `ss`。
- 应用主机至少 20 GiB 可用空间，8788 端口未被占用。
- 宿主 Nginx 监听 443，反向代理到 `127.0.0.1:8788`。
- 共享 MySQL 只绑定批准的私网地址，防火墙仅允许 inventory 中声明的来源主机访问。
- 执行节点只能访问控制面、内网 DNS/NTP 和批准的内网模型网关。

## 生成和导入发布制品

在联网 Linux 构建机的干净仓库中运行：

```bash
deploy/production/offline/export-release.sh 1.0.0
```

在内网主机解包完整发布目录后运行：

```bash
./beatrice-release-1.0.0/import-release.sh ./beatrice-release-1.0.0
```

导入脚本校验 `SHA256SUMS`、manifest、镜像 tag 和 image ID，再使用 `docker load` 导入镜像。它不会执行 pull、build 或安装命令。

## 初始化共享 MySQL

只在数据库主机部署一次 `mysql/compose.yml`：

```bash
cd deploy/production/mysql
cp .env.example .env
cp inventory.example.tsv inventory.tsv
chmod 0600 .env inventory.tsv
docker compose --env-file .env up -d
./provision.sh inventory.tsv
./verify-privileges.sh inventory.tsv
```

`.env` 设置数据库容器镜像、root 密码和私网监听地址。inventory 为每个控制面和执行节点声明独立数据库、账号、精确来源 host 及密码环境变量名；禁止 `%` 和 `_` 通配来源。真实业务账号密码通过环境变量提供，不写入 inventory 或发布包。

`provision.sh` 只执行首次建库、建号和授权，`verify-privileges.sh` 只验收账号不存在全局权限、`GRANT OPTION` 或跨库授权。root 密码由数据库容器内部读取，不出现在宿主 mysql 命令参数中。

## 配置控制面

```bash
cd deploy/production/control-plane
cp .env.example .env
mkdir -p keys
install -m 0444 /secure-media/mysql-ca.pem keys/mysql-ca.pem
chmod 0600 .env
```

编辑 `.env`，替换全部示例域名和 `REPLACE_WITH` 值。`AWB_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE`、MySQL CA 的宿主和容器路径、应用镜像、管理 token 与公开地址均为必填。MySQL 密码和管理 token 至少 24 个字符。

首次启动控制面后，签名密钥位于 `control-plane/data/control-plane/signing/`。只将公钥通过受控介质分发给执行节点。

## 配置执行节点

```bash
cd deploy/production/execution-node
cp .env.example .env
mkdir -p keys
install -m 0444 /secure-media/mysql-ca.pem keys/mysql-ca.pem
install -m 0444 /secure-media/node-token.pub keys/node-token.pub
chmod 0600 .env
```

替换全部示例值。`AWB_NODE_ID` 和 `AWB_NODE_CREDENTIAL` 必须与控制面登记信息一致，`ANTHROPIC_BASE_URL` 必须指向批准的内网模型网关。

两个应用角色都应将对应 `nginx.conf` 安装到宿主 Nginx 配置目录，替换域名和证书路径，执行 `nginx -t` 后 reload。

## 安装与验证

从 `deploy/production` 运行：

```bash
scripts/preflight.sh control-plane
scripts/install.sh control-plane
scripts/verify.sh control-plane

scripts/preflight.sh execution-node
scripts/install.sh execution-node
scripts/verify.sh execution-node
```

`preflight.sh` 检查 Linux、Docker Compose、磁盘、8788 端口、必填配置、秘密长度、MySQL host/port/user/database 格式、本地应用镜像、CA 文件、执行节点公钥、发布归档校验和及 `compose config`。随后它使用应用 Compose 服务的相同环境和 TLS 挂载，以 Python 覆盖镜像入口，实际执行 `SELECT 1, DATABASE()` 并核对目标数据库；不会输出数据库密码。

`install.sh` 只创建角色应用数据目录和所需密钥目录，然后执行 `compose --pull never up -d app`。`verify.sh` 只检查 app 容器处于 running/healthy，并核对 `/ready` 返回的 `status`、`role` 和执行节点 `node_id`。

常用命令：

```bash
docker compose --env-file control-plane/.env -f control-plane/compose.yml ps
docker compose --env-file control-plane/.env -f control-plane/compose.yml logs --tail 200 app
docker compose --env-file control-plane/.env -f control-plane/compose.yml down
```

日志可能包含请求元数据，导出前应按生产数据规范审查。不要使用 `docker compose pull`。

## 静态检查

```bash
bash -n scripts/*.sh mysql/*.sh tests/*.sh
tests/lifecycle_test.sh
tests/shared_mysql_test.sh
```

## 执行节点安全边界

execution-node 镜像的 root 入口进程会动态创建 `awb_*` Unix 用户，通过 sudo 切换用户，并使用 bubblewrap 隔离操作员文件系统。当前 Compose 授予 `CAP_SYS_ADMIN`，并设置 `seccomp=unconfined`、`apparmor=unconfined`。执行节点必须部署在专用、受管、最小化的 Linux 主机或虚拟机上，不得与控制面、数据库或其他敏感业务共享宿主。
