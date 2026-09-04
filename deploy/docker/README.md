# Docker 多节点联调

本目录用于启动一个 Control Plane 和两个 Execution Node。正式上线见 [`../../docs/guides/部署手册-生产上线.md`](../../docs/guides/部署手册-生产上线.md)。

## 拓扑

```text
Beatrice ──► Control Plane :8788
   ├────────► Execution Node A :8789
   └────────► Execution Node B :8790

Control Plane：账号、节点、归属、Admin Web、客户端发版
Execution Node：Claude、cc-mgr、终端、工作区、节点应急 API
```

CP 和每个节点在同一 MySQL 实例中使用独立数据库。该目录是本机联调环境，不代表生产共享 MySQL 主机拓扑。Admin Web 只在 CP：`http://127.0.0.1:8788/admin/`。

## 准备

```bash
cp deploy/docker/.env.lab.example deploy/docker/.env.lab
```

配置至少包括：

- CP `AWB_ADMIN_TOKEN` 和 Ed25519 签名密钥路径
- 每个节点的 `AWB_NODE_ID`、`AWB_NODE_PUBLIC_URL` 和 `AWB_NODE_CREDENTIAL`
- 节点只读的 CP 公钥
- 各角色独立的 MySQL database
- 节点 Claude OAuth 或 Anthropic 网关配置

节点先在 CP 创建。Node credential 只显示一次，用于节点注册和心跳。

## 启动

```bash
docker compose -f deploy/docker/docker-compose.yml \
  --env-file deploy/docker/.env.lab up --build -d

docker compose -f deploy/docker/docker-compose.yml ps
```

## Docker Hub 不可达时重建

本机已有上一版 `awb-server:lab` 时，可从本地基础镜像重新复制当前代码和管理端产物，并从可访问的 pip 源补齐 Python 依赖：

```bash
docker build -f deploy/docker/Dockerfile.offline --target control-plane \
  -t beatrice-control-plane:lab .

docker build -f deploy/docker/Dockerfile.offline --target execution-node \
  -t beatrice-execution-node:lab .

docker compose -f deploy/docker/docker-compose.yml \
  --env-file deploy/docker/.env.lab up --no-build -d
```

`Dockerfile.offline` 只用于内网开发和应急重建。生产发布仍使用正式 `Dockerfile` 的干净基础镜像。

## 验证

```bash
curl -fsS http://127.0.0.1:8788/health
curl -fsS http://127.0.0.1:8789/health
curl -fsS http://127.0.0.1:8790/health
```

预期：

- CP 返回 `role=control-plane`。
- 节点返回 `role=execution-node` 和各自 `node_id`。
- 两个节点出现在 CP Admin Web，心跳和资源状态正常。
- 节点 `/admin/`、`/auth/login`、`/client-updates/*` 返回 404。
- 用户在 CP 创建并手工指定节点后，Beatrice 只输入账号密码即可登录并直连该节点。
- CP 发布的客户端版本可从 `/client-updates/*` 获取。

节点隔离检查：

```bash
docker exec -it awb-execution-node-a \
  bash /opt/awb/deploy/docker/verify_isolation.sh
```

## 注意

- CP 与各节点不得共用数据库或数据目录。
- 节点公开地址必须能被 Beatrice 访问，不能填写 Docker service name。
- 单节点用户数不设产品限制，由管理员按资源情况手工分配。
- 节点不部署 Admin Web；本地故障处理使用 `server/execution-node/cli/awbctl.py`。
- 生产环境不得使用 `.env.lab` 的示例密钥和密码。
