# control/

`awbctl` — local control plane (no network required for provisioning).

```bash
python control/awbctl.py --data-dir ./data operator create alice
python control/awbctl.py --data-dir ./data token issue --operator alice --profile
python control/awbctl.py --data-dir ./data token list --operator alice
python control/awbctl.py --data-dir ./data token revoke --token-id tok_...
python control/awbctl.py --data-dir ./data client-profile --operator alice --token 'awb_...'
python control/awbctl.py --data-dir ./data workspace create --operator alice demo
```

Uses the same SQLite + `operators/` tree as the server (`--data-dir` / config).
