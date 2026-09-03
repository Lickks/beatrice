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
python smoke_fs.py                    # SMOKE_FS_OK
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
  # 入口
  main.py            FastAPI: /health /auth /rpc /cc-mgr /admin /fs/*
  execution_node.py  执行节点角色入口
  rpc.py             用户 whoami / workspace_* / fs_* / session_* / usage_report
  # 地基（谁都要用）
  config.py          TOML + env
  auth.py            Admin token 与 Node token 校验
  store.py           节点 MySQL：账号、工作区、会话、turn 用量等
  control_store.py   控制面 MySQL
  isolation.py       per-operator uid、ensure_os_tree、spawn、doctor
  secret_filter.py   出站内容里的凭证过滤
  # 功能
  nodes/       登录、节点归属、短期 Node token、节点运维与资源快照
  admin/       建号 + OS provision、平台设置、客户端发版与日志上报
  workspace/   Personal Root / workspace 沙箱、文件监听、命令执行、worktree
  session/     cc-mgr host、终端、进程登记与回收、workflow 进度
  engine/      订阅/网关认证、模型 catalog、网关本地代理、一次性补全
  git/         审查面板的 git 执行、状态、探针与证据
  quota/       disk.py 磁盘配额 / token.py 订阅 token 预算
  tools/       MCP 工具服务端（beatrice_ssh、beatrice_issue）
  static/admin/      Admin SPA 构建产物
```

## 运维注意

- 建号默认：目录树 +（Linux）OS 用户 + 一次性初始密码
- 工作区写入/导入 chown 为 operator，避免 Claude 写到错误 HOME
- 审计子系统已移除；限流 / 吊销 / 孤儿回收仍在
- 架构与数据归属：[`../docs/guides/多节点统一管理架构.md`](../docs/guides/多节点统一管理架构.md)
- 生产部署：[`../docs/guides/部署手册-生产上线.md`](../docs/guides/部署手册-生产上线.md)
- 节点应急 CLI：[`../server/cli/README.md`](../server/cli/README.md)
