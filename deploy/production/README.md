# Beatrice 生产离线部署

本文只说明发布包目录和脚本实现。运维操作唯一以 [`../../docs/部署手册-生产上线.md`](../../docs/部署手册-生产上线.md) 为准。

本目录提供三个生产角色：

- `mysql/`：全环境只部署一次的共享 MySQL，负责首次创建数据库和最小权限账号。
- `control-plane/`：控制面应用，连接共享 MySQL。
- `execution-node/`：执行节点应用，每台主机一个实例，连接共享 MySQL。

生产主机不能访问 Internet。Compose 不包含 `build`，应用镜像由 `.env` 显式指定，并使用 `pull_policy: never`。镜像、MySQL CA、签名公钥和证书必须通过受控离线介质导入。

## 主机要求

- Linux、Docker Engine、Docker Compose v2、宿主 Nginx、Bash、Python 3、`curl`、`sha256sum` 和 `ss`。
- 应用主机至少 20 GiB 可用空间，8788 端口未被占用。
- 宿主 Nginx 反向代理到 `127.0.0.1:8788`。正式 CP 使用 `http://beatrice.bgintech.local` 和 80 端口；Node 模板默认使用 HTTPS 443。
- 共享 MySQL 只绑定批准的私网地址，防火墙仅允许 inventory 中声明的来源主机访问。
- 执行节点只能访问控制面、内网 DNS/NTP 和批准的内网模型网关。

## 生成和导入发布制品

在联网 Linux 构建机的干净仓库中运行：

```bash
deploy/production/offline/export-release.sh 0.1.0
```

在各主机解包完整发布目录后，只导入本机角色对应的镜像：

```bash
./beatrice-release-0.1.0/import-release.sh --role mysql ./beatrice-release-0.1.0
./beatrice-release-0.1.0/import-release.sh --role control-plane ./beatrice-release-0.1.0
./beatrice-release-0.1.0/import-release.sh --role execution-node ./beatrice-release-0.1.0
```

接口为 `import-release.sh --role mysql|control-plane|execution-node RELEASE_DIR`。发布包包含三类镜像，但导入脚本只校验并加载所选角色的镜像：CP 镜像只导入 CP，Node 镜像只导入每台 Node，MySQL 镜像只在共享数据库主机导入并启动一次。脚本不会执行 pull、build 或安装命令。

## 初始化共享 MySQL

只在数据库主机部署一次 `mysql/compose.yml`：

```bash
cd deploy/production/mysql
cp .env.example .env
cp inventory.example.tsv inventory.tsv
chmod 0600 .env inventory.tsv
docker compose --env-file .env up -d
until [ "$(docker inspect --format '{{.State.Health.Status}}' "$(docker compose --env-file .env ps -q mysql)")" = healthy ]; do sleep 2; done
export BEATRICE_CP_DB_PASSWORD='<至少24字符>'
export BEATRICE_NODE_01_DB_PASSWORD='<至少24字符>'
./provision.sh inventory.tsv
./verify-privileges.sh inventory.tsv
unset BEATRICE_CP_DB_PASSWORD BEATRICE_NODE_01_DB_PASSWORD
cd ..
install -m 0444 mysql/data/mysql/ca.pem /secure-media/mysql-ca.pem
```

`.env` 设置数据库容器镜像、root 密码和私网监听地址。inventory 为每个控制面和执行节点声明独立数据库、账号、精确来源 host 及密码环境变量名；禁止 `%` 和 `_` 通配来源。真实业务账号密码通过环境变量提供，不写入 inventory 或发布包。

执行 `provision.sh` 前必须导出 inventory `password_env` 列声明的全部变量，且每个密码至少 24 个字符；执行后必须 `unset`。脚本创建或更新数据库账号密码和权限：创建不存在的数据库与账号、更新已有账号密码、撤销旧权限，再授予对应数据库的最小权限。`verify-privileges.sh` 验收账号不存在全局权限、`GRANT OPTION` 或跨库授权。root 密码由数据库容器内部读取，不出现在宿主 mysql 命令参数中。MySQL 健康后，从 `mysql/data/mysql/ca.pem` 复制 CA 到受控介质，再分发给 CP 和 Node。

## 配置控制面

```bash
cd deploy/production/control-plane
cp .env.example .env
mkdir -p keys
install -m 0444 /secure-media/mysql-ca.pem keys/mysql-ca.pem
chmod 0600 .env
```

编辑 `.env`，替换全部示例域名和 `REPLACE_WITH` 值。`AWB_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE`、MySQL CA 的宿主和容器路径、应用镜像、管理 token 与公开地址均为必填。MySQL 密码和管理 token 至少 24 个字符。正式 `AWB_PUBLIC_BASE_URL` 为 `http://beatrice.bgintech.local`。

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

替换全部示例值。`AWB_NODE_ID` 和 `AWB_NODE_CREDENTIAL` 必须与控制面登记信息一致，`AWB_CONTROL_PLANE_URL` 使用 `http://beatrice.bgintech.local`，`ANTHROPIC_BASE_URL` 必须指向批准的内网模型网关。

两个应用角色都由宿主 Nginx 代理。`control-plane/nginx.conf` 已配置为 `http://beatrice.bgintech.local` 和 80 端口；Node 的 HTTPS 模板替换域名和证书路径后使用。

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
