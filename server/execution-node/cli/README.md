# control/

`awbctl` 是 Execution Node 的本地应急 CLI。日常全局管理统一使用 Control Plane Admin Web。

节点 CLI 通过本机 Server `/internal/admin` API 操作，不直连 CP 数据库，也不创建全局用户、修改节点归属或发布客户端。

## 环境

```bash
export AWB_ROLE=execution-node
export AWB_NODE_CREDENTIAL='node-ops-secret'
```

默认节点 API 为 `http://127.0.0.1:8788/internal/admin`。特殊部署可设置 `AWB_NODE_OPS_URL` 或传 `--node-ops-url`。

凭证优先放在 `AWB_NODE_CREDENTIAL`，也可传 `--node-ops-credential`。Node credential 由 CP 创建和轮换，节点 CLI 不在本地改写。

## 应急命令

```bash
python server/execution-node/cli/awbctl.py node status
python server/execution-node/cli/awbctl.py claude status
python server/execution-node/cli/awbctl.py session list
python server/execution-node/cli/awbctl.py session stop SESSION_ID
python server/execution-node/cli/awbctl.py orphan reap
python server/execution-node/cli/awbctl.py credential status
```

| 命令 | 用途 |
|---|---|
| `node status` | 查看节点身份、注册和运行状态 |
| `claude status` | 检查 Claude 凭证和 runtime |
| `session list` | 列出本节点活动会话 |
| `session stop` | 停止指定会话 |
| `orphan reap` | 回收孤儿进程 |
| `credential status` | 检查节点凭证配置 |

`credential rotate` 只返回 `control_plane_required`。节点凭证轮换必须在 CP 完成。

Linux 本地隔离修复命令保留用于节点应急：

```bash
python server/execution-node/cli/awbctl.py operator doctor USER_ID
python server/execution-node/cli/awbctl.py operator ensure-os USER_ID --unix-uid 30001
python server/execution-node/cli/awbctl.py operator provision-os USER_ID
python server/execution-node/cli/awbctl.py operator ensure-root USER_ID
```

这些命令只修复本节点已有用户投影和目录，不改变 CP 的用户账号或节点归属。

## 输出与退出码

所有节点命令成功和失败都输出 JSON。

| 退出码 | 含义 |
|---:|---|
| `0` | 成功 |
| `1` | 请求被拒绝或其他操作错误 |
| `2` | 命令行参数错误 |
| `3` | 凭证缺失、401 或 403 |
| `4` | 资源或接口不存在 |
| `5` | 节点 Server 内部错误 |
| `6` | 节点 Server 连接失败或超时 |
| `7` | 当前角色禁止执行该命令 |

Execution Node 只开放上述状态检查、会话处置和本地隔离修复命令；用户、节点归属和发版只在 CP Admin Web 管理。
