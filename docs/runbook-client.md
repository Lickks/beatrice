# Runbook — Cindy client (Phase 3)

## Pin

- Submodule / nested: `client/` → makecindy/cindy  
- Branch: `awb/primary`  
- New package: `client/packages/awb-remote` (`@cindy/awb-remote`)

## Product remote model (ADR-0003)

| Do | Don't |
|---|---|
| Import connection pack (server_url + access_token) | Ask Operator for SSH host/key as main path |
| `AwbClient` → `/rpc` + `/stream` | Route turns through `maker-remote-ssh` |
| File tree via `fs_*` | Default remote-file-service over SSH |

SSH remains ops-only.

## Package API

```ts
import { AwbClient } from '@cindy/awb-remote';

const client = AwbClient.fromProfile({
  server_url: 'http://127.0.0.1:8788',
  access_token: 'awb_...',
  operator: 'alice',
  display_name: 'Alice',
});

await client.health();
const me = await client.whoami();
await client.workspaceCreate('demo');
const sess = await client.sessionCreate('demo', 'hi');
const turn = await client.turnStart(sess.id, 'WRITE a.txt <<<\nx\n>>>');
await client.waitTurn(turn.turn_id);
const file = await client.fsRead('demo', 'a.txt');
```

## Desktop wiring status

| ID | Work | Status |
|---|---|---|
| C3 | Settings import client-profile | **done** — `AwbServerSection` on remote-control tab |
| C3 | Main `awb/` store + IPC + preload | **done** — `main/awb/*`, `electronAPI.awb` |
| C4 | File browser → `fs_*` when AWB active | **done** — `remoteHostId==='awb'` → `awbListDir/Read/Write/Stat` |
| C5 | Session/turn → Server | **done** — `maker:send` → `sendViaAwb` + SSE → `maker:event` |
| C6 | Approval UI | **done** — SSE → `approvalBridge` → permission 面板 → `approval_resolve` |

### How to use (desktop)

1. Start server + issue profile (`awbctl token issue --profile`).
2. Settings → 远程控制 → 导入连接包 → 测试连接。
3. **打开 AWB 工作区会话** → creates session with `remoteHostId=awb`, `workingDir=awb://default`.
4. Chat send routes to Server turn; sidebar file tree lists Server workspace via `fs_list`.

### Smoke

```bash
node scripts/smoke_awb_chat_fs_contract.mjs   # SMOKE_AWB_CHAT_FS_OK
```
| C1/C7 | Skip cloud / hide IM | remaining |

SSH (`maker-remote-ssh`) is **not** the product path; leave it unused for Workbench.

## Product mode (Phase 4 C1/C2/C7)

Default **ON** for this fork (`client/apps/desktop/src/shared/awbProductMode.ts`).

| Flag | Effect |
|---|---|
| C1 | Main bootstrap: if app session is `signed-out`, auto `enterLocalMode` (cloud login not hard gate) |
| C2 | New-chat agent switcher hides `codex` / `pi` (Claude-only primary) |
| C7 | Settings hides `im-bot` / `billing`; IM + billing visibility functions return false |

Disable:

```bash
# env when launching desktop / main
AWB_PRODUCT_MODE=0
# aliases: CINDY_AWB_PRODUCT=0|false|off
```

Smoke: `node scripts/smoke_awb_product_mode.mjs`

### Smoke (no Electron)

```bash
python server/smoke_fs.py
python server/smoke_turn.py
node scripts/smoke_awb_profile_http.mjs   # SMOKE_AWB_PROFILE_OK
```

## Test package

```bash
cd client/packages/awb-remote
# from monorepo root after pnpm install:
pnpm --filter @cindy/awb-remote test
```

Without full monorepo install, unit tests only need vitest + typescript.

## Connection pack

```bash
python control/awbctl.py --data-dir ./data token issue --operator alice --profile \
  --server-url http://127.0.0.1:8788
```

Import JSON in settings (C8) when UI lands.
