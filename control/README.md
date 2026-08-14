# control/

`awbctl` — 控制面 CLI：operators / tokens / workspaces。  
与 Server 共用 **同一 MySQL** + `data_dir/operators/` 文件树。

日常管理优先用 **Admin Web**：`http://host:8788/admin/`（见 `docs/runbook-admin-web.md`）。

## 环境

```bash
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb
```

## 常用命令

```bash
# 账号
python control/awbctl.py --data-dir ./data operator create alice --display-name Alice
python control/awbctl.py --data-dir ./data operator create bob --os-user --unix-uid 30002
python control/awbctl.py --data-dir ./data operator list
python control/awbctl.py --data-dir ./data operator set-active alice --active 0

# Linux 隔离
python control/awbctl.py --data-dir ./data operator ensure-os alice --unix-uid 30001
python control/awbctl.py --data-dir ./data operator doctor alice
# 另有 provision-os / ensure-root 等子命令，见 -h

# Token / 连接包（勿无故反复 issue）
python control/awbctl.py --data-dir ./data token issue --operator alice --profile \
  --server-url http://127.0.0.1:8788
python control/awbctl.py --data-dir ./data token list --operator alice
python control/awbctl.py --data-dir ./data token revoke --token-id tok_...
python control/awbctl.py --data-dir ./data client-profile --operator alice --token 'awb_...'

# Workspace
python control/awbctl.py --data-dir ./data workspace create --operator alice demo
```

```bash
python control/awbctl.py -h
python control/awbctl.py operator -h
```

给用户粘贴时优先 **扁平** `client_profile` 字段；完整 `--profile` 信封客户端也能解析。
