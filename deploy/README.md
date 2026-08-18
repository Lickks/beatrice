# deploy/

Beatrice 生产形态由一个 Control Plane 和一个或多个 Execution Node 组成。

```text
Beatrice ── 登录/刷新票/更新 ──► Control Plane
    └──── RPC/SSE/WS/文件 ────► 归属 Execution Node
```

客户端内置 CP 地址，只输入账号和密码。CP 返回管理员指定的节点地址和短期节点票，后续业务流量直连节点。

## 目录

| 路径 | 用途 |
|---|---|
| `config.example.toml` | CP 与 Execution Node 配置样例 |
| `systemd/awb-server.service` | Linux systemd unit 样例 |
| `docker/` | CP、Execution Node 镜像和多节点联调 Compose |

## 角色边界

| Control Plane | Execution Node |
|---|---|
| 账号、节点、归属和短期票 | Claude、cc-mgr、终端和工作区 |
| 唯一的 Admin Web | 无 Web 管理 UI |
| 客户端版本与公告 | 节点本地应急 CLI |
| 汇总资源和用量 | 上报注册、心跳和用量 |

管理员手工指定用户节点，不自动分配，也不限制单节点人数。客户端版本只在 CP 发布。

## 文档

| 场景 | 文档 |
|---|---|
| 正式上线 | [`docs/部署手册-生产上线.md`](../docs/部署手册-生产上线.md) |
| CP 与节点运维 | [`docs/运维手册-Server.md`](../docs/运维手册-Server.md) |
| Admin Web | [`docs/运维手册-Admin后台.md`](../docs/运维手册-Admin后台.md) |
| Beatrice 客户端 | [`docs/使用手册-Beatrice客户端.md`](../docs/使用手册-Beatrice客户端.md) |
| Docker 多节点联调 | [`docker/README.md`](docker/README.md) |
