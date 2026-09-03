# server/

Beatrice Server — FastAPI application protocol（HTTP/WS + Bearer token）。

元数据：**MySQL**。文件树：`data_dir/operators/<name>/`。

## Quick start

```bash
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb
pip install -r requirements.txt
python -m awb_server --data-dir ../data --port 8788
# Admin SPA: http://127.0.0.1:8788/admin/
```

## Smoke

```bash
python tests/smoke_fs.py                    # SMOKE_FS_OK
python -m pytest tests/test_isolation.py       # OS isolation unit
python -m pytest tests/test_fs_isolation.py
python -m pytest tests/test_admin_isolation.py
# 仓库根总闸：
# bash scripts/smoke/smoke_mvp_all.sh
```

## Product chat

- 产品聊天走 cc-mgr（Beatrice 桌面 `remoteCcQueryFactory` + Server 托管 daemon）。

## Layout

```text
awb_server/
  app/         入口三件：main(CP 应用) execution_node(Node 应用) rpc(RPC 路由表)
  core/        地基：config auth store control_store isolation secret_filter resume_id
  nodes/       多节点管理：登录、节点归属、短期 Node token、节点运维与资源快照
  admin/       管理端服务：建号 + OS provision、平台设置、客户端发版与日志上报
  workspace/   Personal Root / workspace 沙箱、文件监听、命令执行、worktree
  session/     cc-mgr host、终端、进程登记与回收、workflow 进度
  engine/      订阅/网关认证、模型 catalog、网关本地代理、一次性补全
  git/         审查面板的 git 执行、状态、探针与证据
  quota/       disk.py 磁盘配额 / token.py 订阅 token 预算
  tools/       MCP 工具服务端（beatrice_ssh、beatrice_issue）
  libexec/     以 operator 身份跑的辅助脚本（按包根定位，别挪）
  static/admin/  Admin SPA 构建产物（只有 CP 镜像有，Node 镜像会删掉）
```

`python -m awb_server` 是唯一启动入口（systemd 与容器 entrypoint 都用它），
角色由 `AWB_ROLE` 决定：control-plane 起 `app/main.py` 的应用，execution-node
起 `app/execution_node.py` 的应用。

## 谁跑在哪

| | Control Plane | Execution Node |
|---|---|---|
| 应用 | `app/main.py` | `app/execution_node.py` |
| 独有代码 | `nodes/control_plane.py`、`core/control_store.py` | 绝大部分功能子包 |
| `admin-ui/` | 有（挂 `/admin/`） | 无（镜像构建时删掉） |
| `cli/`（awbctl） | 无 | 有（`/opt/awb/control`，本地应急） |

其余代码两个角色都会加载——CP 和 Node 是**部署角色**，不是两套代码。

## 运维注意

- 建号默认：目录树 +（Linux）OS 用户 + 一次性初始密码
- 工作区写入/导入 chown 为 operator，避免 Claude 写到错误 HOME
- 审计子系统已移除；限流 / 吊销 / 孤儿回收仍在
- 架构与数据归属：[`../docs/guides/多节点统一管理架构.md`](../docs/guides/多节点统一管理架构.md)
- 生产部署：[`../docs/guides/部署手册-生产上线.md`](../docs/guides/部署手册-生产上线.md)
- 节点应急 CLI：[`../server/cli/README.md`](../server/cli/README.md)
