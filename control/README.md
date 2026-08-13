# control/

`awbctl` — control plane for operators / tokens / workspaces.  
Uses the **same MySQL** + `data_dir/operators/` file tree as the server.

```bash
# MySQL env (same as Server)
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb

python control/awbctl.py --data-dir ./data operator create alice
python control/awbctl.py --data-dir ./data operator set-active alice --active 0
python control/awbctl.py --data-dir ./data token issue --operator alice --profile
python control/awbctl.py --data-dir ./data token list --operator alice
python control/awbctl.py --data-dir ./data token revoke --token-id tok_...
python control/awbctl.py --data-dir ./data client-profile --operator alice --token 'awb_...'
python control/awbctl.py --data-dir ./data workspace create --operator alice demo
```

日常管理优先用 **Admin Web**：`http://host:8788/admin/`（见 `docs/runbook-admin-web.md`）。
