# Beatrice Server 运维手册

## 1. 运行角色

同一代码库只支持两个角色：

```text
AWB_ROLE=control-plane
AWB_ROLE=execution-node
```

Control Plane 部署 Admin Web、账号、节点、登录和客户端发版。Execution Node 运行 Claude、工作区、会话、文件和终端，不部署任何 Web 管理页面。

## 2. Control Plane

必需配置：

```bash
export AWB_ROLE=control-plane
export AWB_ADMIN_TOKEN='replace-me'
export AWB_DATA_DIR=/data
export AWB_MYSQL_HOST=mysql
export AWB_MYSQL_USER=awb
export AWB_MYSQL_PASSWORD='replace-me'
export AWB_CONTROL_MYSQL_DATABASE=beatrice_control
export AWB_TOKEN_SIGNING_PRIVATE_KEY=/data/signing/node-token.key
export AWB_TOKEN_SIGNING_PUBLIC_KEY=/data/signing/node-token.pub
```

启动：

```bash
PYTHONPATH=server python -m awb_server --host 0.0.0.0 --port 8788
```

Control Plane 首次启动生成 Ed25519 私钥，并将公钥写到 `AWB_TOKEN_SIGNING_PUBLIC_KEY`。私钥必须持久化和备份，不能复制到节点。

管理端：`https://control.example.com/admin/`

客户端更新：`https://control.example.com/client-updates/`

## 3. Execution Node

必需配置：

```bash
export AWB_ROLE=execution-node
export AWB_NODE_ID=node_a
export AWB_NODE_NAME='节点 A'
export AWB_NODE_PUBLIC_URL=https://node-a.example.com
export AWB_CONTROL_PLANE_URL=https://control.example.com
export AWB_NODE_CREDENTIAL='从管理端创建节点时取得的一次性凭证'
export AWB_TOKEN_SIGNING_PUBLIC_KEY=/keys/node-token.pub
export AWB_MYSQL_DATABASE=beatrice_node_a
export AWB_DATA_DIR=/data
export AWB_CC_MGR_BUNDLE=/opt/awb/cc-mgr/cc-mgr.mjs
```

节点使用独立数据库和数据目录。启动后先探测宿主机 `bwrap + setpriv` 沙箱，再根据节点 MySQL 恢复缺失的 Linux 用户、补建缺失的 `default` 工作区并修复 `/data/operators/<username>/` 属主，然后注册 Control Plane；随后默认每 15 秒上报资源、Claude 订阅状态、活动会话、用量和用户投影 revision。账号名创建后不可修改。新用户投影到节点时同样会自动创建 `default` 工作区。Control Plane 在建号和改派时会立即调用节点 `user_projection_upsert`；节点离线则记 `node_projection_pending`，后续心跳继续补。供给失败会在下次心跳重试，不会因为单个归档用户中断整批投影。改派时原节点会停止该账号运行时。

生产节点在物理机执行 `claude auth login`，把整个 `~/.claude` 目录挂到容器 `/root/.claude`，再在 Admin Web 同步并切换到 `claude_subscription`。宿主机必须禁用 `bwrap-userns-restrict` 并置 `kernel.apparmor_restrict_unprivileged_userns=0`，见部署手册 6.1 / 6.2。启动日志出现 `isolation_host_apparmor_bwrap` 时不要改容器 cap，先处理宿主机 AppArmor。

节点不提供：

```text
/admin
/auth/login
/client-updates/*
admin_* RPC
```

## 4. 节点注册

在 Control Plane 管理端“节点”页面创建节点，填写名称和客户端可达的 HTTPS 地址。创建后凭证只显示一次，写入该节点的 `AWB_NODE_CREDENTIAL`。

开发环境可使用 `AWB_BOOTSTRAP_NODES_JSON` 幂等预登记固定 node_id 和 credential。生产环境优先从管理端创建，不在配置仓库保存明文凭证。

节点 credential 只用于 `/node/register` 和 `/node/heartbeat`。用户请求使用短期 node access token；Control Plane 管理请求使用短期 node admin token。

## 5. 用户管理

账号只在 Control Plane 创建。管理员必须显式选择节点，不存在自动分配和节点人数限制。

改派节点只改变路由和 assignment revision，不迁移旧节点工作区或会话。旧 node token 到期或 revision 校验失败后失效。

## 6. 节点本地应急 CLI

```bash
export AWB_ROLE=execution-node
export AWB_NODE_CREDENTIAL='node credential'

python control/awbctl.py node status
python control/awbctl.py claude status
python control/awbctl.py session list
python control/awbctl.py session stop <session-id>
python control/awbctl.py orphan reap
python control/awbctl.py credential status
```

CLI 通过本机 `/internal/admin` 调用正在运行的节点。它不能替代 Control Plane 创建用户、改归属或发布客户端。

## 7. 数据与备份

Control Plane：

- Control MySQL 数据库
- `/data/signing/node-token.key`
- `/data/client-releases/`

每个 Execution Node：

- 节点独立 MySQL 数据库
- `/data/operators/`
- `/data/ccmgr/` 和日志
- Claude OAuth 凭据

不要把多个节点指向同一个节点数据库或数据目录。

## 8. 验证

```bash
curl https://control.example.com/health
curl https://node-a.example.com/health
```

Control Plane health 的 `role` 应为 `control-plane`；节点应为 `execution-node`。节点的 `/admin` 和 `/client-updates/*` 必须返回 404。

自动测试：

```bash
python -m pytest server/test_control_plane.py server/test_multi_node_roles.py server/test_server_download.py
python -m unittest discover -s control -p 'test_*.py' -v
```
