# Beatrice 生产离线部署

本目录提供三种部署角色：

- `mysql/`：全环境只部署一次的共享 MySQL，按 inventory 为控制面和各执行节点创建独立数据库与账号。
- `control-plane/`：只运行控制面应用，连接共享 MySQL。
- `execution-node/`：每台主机只运行一个执行节点应用，连接共享 MySQL。

生产主机不能访问 Internet。Compose 没有 `build`，所有镜像均由 `.env` 显式指定，服务设置 `pull_policy: never`，安装命令也使用 `docker compose --pull never`。镜像、TLS 证书、公钥和发布包必须通过受控离线介质导入。

## 主机要求

- 受支持的 Linux，Docker Engine 与 Docker Compose v2 已离线安装。
- 至少 20 GiB 可用空间；实际容量应按 MySQL、工作区和日志留存规划。
- 宿主 Nginx 已安装，443 可供内网客户端访问，8788 未被占用。
- 防火墙只开放必要的内网入口。共享 MySQL 只绑定批准的私网地址，并只允许 inventory 中声明的来源主机访问；应用只绑定 `127.0.0.1:8788`。
- 执行节点可访问控制面和批准的内网模型网关，但应在主机防火墙或上游网络设备上明确拒绝 Internet 路由。

## 生成离线发布制品

在可访问 npm、pnpm、Docker Hub 和镜像构建依赖的联网 Linux 构建机上，从干净的仓库根目录运行：

```bash
deploy/production/offline/export-release.sh 1.0.0
```

导出脚本先检查 Git 工作树并记录当前 commit。默认拒绝 dirty 工作树；确需保留本地改动时显式传 `--allow-dirty`，manifest 中会记录 `dirty: true`。随后脚本构建 Admin UI 和 cc-mgr bundle，使用正式 `deploy/docker/Dockerfile` 构建 Control Plane 与 Execution Node 镜像，并取得固定的 `mysql:8.0.40`。

标准输出目录是 `beatrice-release-<version>/`，包含 production 部署目录、指定生产文档、三份镜像归档、`VERSION`、`manifest.json`、schema 和 `SHA256SUMS`。发布包不包含 `.env`、`data/`、`keys/`、真实凭据或 `migration-export/`。可用 `--output <目录>` 指定输出父目录，使用 `--tar` 同时生成同名 `.tar.gz`；校验清单不包含自身或外层压缩包，避免 checksum 自引用。

## 内网导入

内网主机需预先离线安装 Linux、Bash、`sha256sum`、Python 3、Docker Engine 和 Docker Compose v2。解压或复制完整发布目录后运行：

```bash
./beatrice-release-1.0.0/import-release.sh ./beatrice-release-1.0.0
```

导入脚本先执行 `sha256sum -c SHA256SUMS`，再用 Python 3 解析 manifest，依次 `docker load` 三份归档，并逐一核对 manifest 中的镜像 tag 和 image ID。它不会执行 pull、build、npm、pnpm 或安装命令。完成后进入发布目录中的 `deploy/production` 配置对应角色；不要把手工 `docker save/load` 作为正式发版流程。

## 配置共享 MySQL

只在数据库主机部署一次 `mysql/compose.yml`。从示例复制 `.env` 和 inventory，使用离线生成的真实密码设置 inventory 中的 `password_env` 环境变量，再运行 `provision.sh` 和 `verify-privileges.sh`。inventory 中每套控制面和执行节点必须使用独立数据库、账号及精确来源 host；禁止 `%` 通配来源。真实密码不得写入 inventory 或发布包。

## 配置控制面

```bash
cd deploy/production/control-plane
cp .env.example .env
chmod 0600 .env
```

编辑 `.env`，替换全部示例域名和 `REPLACE_WITH` 值。MySQL 密码和管理 token 至少 24 个字符，建议使用离线密码生成器生成 32 至 64 字符随机值。不要把 `.env` 写入日志或提交版本库。

将 `nginx.conf` 安装到宿主 Nginx 配置目录，替换 `server_name` 和证书路径，离线放置证书及私钥，执行 `nginx -t` 后 reload。Nginx 反代到 `127.0.0.1:8788`，不直接加入 Compose 网络。

首次启动控制面后，签名密钥会保存在 `control-plane/data/control-plane/signing/`。将其中公钥通过受控介质分发给执行节点，不得分发私钥。

## 配置执行节点

```bash
cd deploy/production/execution-node
cp .env.example .env
mkdir -p keys
chmod 0700 keys
install -m 0444 /secure-media/node-token.pub keys/node-token.pub
chmod 0600 .env
```

替换全部示例值。`AWB_NODE_ID` 必须与控制面登记的节点一致，`AWB_NODE_CREDENTIAL` 必须与控制面为该节点签发或登记的凭据一致。`ANTHROPIC_BASE_URL` 必须是批准的内网模型网关，不得指向公网服务。

安装并调整执行节点的宿主 `nginx.conf`，然后校验并 reload Nginx。

## 安装与验证

从 `deploy/production` 执行：

```bash
scripts/preflight.sh control-plane
scripts/install.sh control-plane
scripts/verify.sh control-plane
```

执行节点使用：

```bash
scripts/preflight.sh execution-node
scripts/install.sh execution-node
scripts/verify.sh execution-node
```

`preflight.sh` 检查 Linux、Docker/Compose、磁盘、必填和非占位配置、秘密长度、本地镜像、执行节点公钥及角色目录中的发布包 SHA-256。默认的 `install` 模式还检查 8788 端口；`upgrade.sh` 使用 `running` 模式，不会把当前服务占用端口误判为故障。它不会拉取镜像，也不会打印秘密。`/health` 只表示应用进程存活，不检查外部依赖；Compose 和 `verify.sh` 使用 `/ready` 检查数据库、密钥或验签器、节点身份及执行运行时依赖。执行节点会报告 agent 启动和注册状态，但控制面短暂不可达不会单独导致 readiness 失败。`verify.sh` 还核对正确的 `role`，执行节点同时核对 `node_id`。

常用离线运维命令：

```bash
docker compose --env-file control-plane/.env -f control-plane/compose.yml ps
docker compose --env-file control-plane/.env -f control-plane/compose.yml logs --tail 200 app
docker compose --env-file control-plane/.env -f control-plane/compose.yml down
```

日志可能包含请求元数据，导出前应按生产数据规范审查。不要使用 `docker compose pull`。

## 持久化与备份

控制面持久化 `control-plane/data/control-plane/`；执行节点持久化 `execution-node/data/node/`。共享数据库持久化在 `mysql/data/mysql/`，必须由数据库主机统一备份。

现有 `scripts/backup.sh`、`restore.sh`、`upgrade.sh` 和 `rollback.sh` 仍按旧的角色内置 MySQL 拓扑实现，暂不可用于共享 MySQL 部署；后续需单独改造并验证后再启用。

## 备份与恢复

从 `deploy/production` 执行：

```bash
scripts/backup.sh control-plane [/secure/backups]
scripts/backup.sh execution-node [/secure/backups]
scripts/restore.sh control-plane /secure/backups/control-plane-20260819T120000Z --confirm
scripts/restore.sh execution-node /secure/backups/execution-node-20260819T120000Z --confirm
```

备份会短暂停止 `app`，保持 MySQL 运行，通过 `compose exec -T mysql mysqldump --single-transaction --quick --routines --events --triggers` 导出数据库，再归档静止的 `data/control-plane` 或 `data/node`。执行节点还备份配置的签名公钥。每个备份的 `manifest` 记录角色、镜像版本、UTC 日期、文件及 SHA-256；`manifest.sha256` 保护清单本身。

备份不包含 `.env`、密码、token 或外部密钥系统中的秘密。秘密必须由批准的密钥管理系统独立保管并在恢复前配置。`restore.sh` 是破坏性动作，只有显式传入 `--confirm` 才会执行；它先校验 manifest、角色和全部文件哈希，再停止服务、清理并恢复应用数据和空的 MySQL datadir，启动 MySQL 导入 SQL，最后启动应用并运行 `verify.sh`。

## 离线升级与回滚

升级接收已解包的离线 release 目录：

```bash
scripts/upgrade.sh control-plane /secure/releases/1.1.0
scripts/rollback.sh control-plane /secure/backups/control-plane-20260819T120000Z --confirm
```

release 目录沿用 `offline/export-release.sh` 生成的格式，必须包含 `manifest.json`、`VERSION`、`SHA256SUMS` 和 `images/*.tar`。`upgrade.sh` 调用现有 `offline/import-release.sh` 校验全部 SHA-256、manifest 结构、镜像 ID 和安全路径，再从 JSON manifest 中精确选择当前角色镜像与唯一的 MySQL 镜像。执行节点选择 `beatrice-execution-node:<version>`，控制面选择 `beatrice-control-plane:<version>`。脚本只用 `docker load` 导入本地 tar，不联网。升级先运行当前部署检查并导入镜像，再创建完整升级前备份，将前版本镜像和备份路径记录到 `previous-release.json`。镜像覆盖写入独立的 `.release.env`，Compose 在 `.env` 后加载它；脚本不会 source 或重写 `.env`，因此原有注释和秘密不受影响。

`rollback.sh` 必须显式传入 `--confirm` 和 `previous-release.json` 记录的升级前备份。数据库 schema 不保证可降级，所以回滚会恢复前版本镜像后执行完整 `restore.sh`，同时回退数据库与应用数据；禁止只切镜像作为回滚。

## 脚本检查

```bash
bash -n scripts/*.sh tests/*.sh
tests/lifecycle_test.sh
```


## 执行节点安全边界

当前 execution-node 镜像由 root 入口进程动态创建 `awb_*` Unix 用户，并通过 sudo 切换用户、使用 bubblewrap 建立每操作员文件系统隔离。为兼容当前已验证的 lab 运行方式，Compose 明确授予：

- `CAP_SYS_ADMIN`
- `seccomp=unconfined`
- `apparmor=unconfined`

这些权限显著扩大容器对宿主内核的攻击面，不能把该容器视为普通非特权工作负载。生产部署必须把执行节点放在专用、受管、最小化的 Linux 主机或虚拟机上；不得与控制面、数据库或其他敏感业务共享宿主；限制管理员访问；及时安装离线安全更新；用主机防火墙限制仅可访问控制面、内网 DNS/NTP 和批准的模型网关。bwrap 提供操作员之间的文件系统隔离，但不替代 VM/主机边界，也不抵消容器获得的主机级 capability。

MySQL 位于 `internal` Compose 网络。执行应用同时连接内部数据库网络和 `egress` 网络，以访问控制面及内网模型网关；`egress` 不是 Internet 防火墙，禁止公网访问必须由宿主或网络设施强制实施。
