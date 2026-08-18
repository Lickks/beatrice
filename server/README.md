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
python smoke_fs.py           # SMOKE_FS_OK
python smoke_turn.py         # SMOKE_TURN_OK  (AWB_ENGINE=demo)
python test_stream_parse.py  # STREAM_PARSE_OK
python smoke_stream.py       # fake claude stream-json → multi text SSE
python test_isolation.py     # OS isolation unit
python test_fs_isolation.py
python test_admin_isolation.py
# 仓库根：
# python scripts/smoke_awb_os_isolation.py
# python scripts/smoke_mvp_all.sh
```

## Streaming / product path

- 默认 CLI 输出：`AWB_CLAUDE_OUTPUT_FORMAT=stream-json`（可改 `text`）
- **产品聊天**：cc-mgr（Beatrice 桌面 `remoteCcQueryFactory` + Server 托管 daemon），不是 TurnRuntime
- TurnRuntime 保留给 `demo` / 直连 claude 辅助（`session_compact` 是 LEGACY，不是桌面圆环）

## Layout

```text
awb_server/
  main.py            FastAPI: /health /auth /rpc /events /stream /cc-mgr /admin /fs/*
  control_plane.py   登录、Control session、节点归属与短期 Node token
  auth.py            Admin token 与 Node token 校验
  store.py           MySQL：账号、工作区、会话、turn 等
  admin_service.py   建号 + OS provision + 一次性初始密码
  fs.py              Personal Root / workspace 沙箱；zip 解压防 zip-slip
  rpc.py             whoami / workspace_* / fs_* / session_* / turn_* / approval_* / admin_*
  isolation.py       per-operator uid、ensure_os_tree、spawn、doctor
  ccmgr.py           cc-mgr host（产品 Claude 路径）
  runtime_claude.py  demo + direct claude (stream-json)
  stream_parse.py    stream-json NDJSON → text/tool pieces
  events.py          in-process SSE bus
  gateway_proxy.py   引擎网关本地代理（凭证不落 operator 环境）
  engine_auth.py     订阅/网关认证模式
  process_registry.py 进程登记与回收
  rate_limit.py      每 operator 限流
  config.py          TOML + env
  models.py          model_list / agent_capabilities catalog
  static/admin/      Admin SPA 构建产物
```

## 运维注意

- 建号默认：目录树 +（Linux）OS 用户 + 一次性初始密码
- 工作区写入/导入 chown 为 operator，避免 Claude 写到错误 HOME
- 审计子系统已移除；限流 / 吊销 / 孤儿回收仍在
- 细节 runbook：[`../docs/运维手册-Server.md`](../docs/运维手册-Server.md)
