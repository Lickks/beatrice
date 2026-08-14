# 真 Electron 双人点验

## 状态（2026-08-12）

| 项 | 状态 |
|---|---|
| pnpm | 已启用（corepack → pnpm 10.33.2，满足 monorepo `>=10.7 <11`） |
| `beatrice` 依赖 | `pnpm install --no-frozen-lockfile` 完成 |
| Electron binary | 有（v41.10.3，`node_modules/electron/dist/electron.exe`） |
| better-sqlite3 Electron ABI | `node scripts/ensure-deps.mjs` 已生成 cache；`dev-local-env` 注入 `XDT_BETTER_SQLITE3_NATIVE_BINDING` |
| 桌面启动 | **已进 local 模式**；`localDb.ensureReady.ok` / DbClient smoke OK |
| 协议双人 | `node scripts/e2e_desktop_dual_http.mjs` → **E2E_DESKTOP_DUAL_HTTP_OK** |
| GUI 点击双人 | 仍需人工在已启动的 **Beatrice** 窗口按 [`runbook-dual-acceptance.md`](runbook-dual-acceptance.md) 点 |

### 曾出现的 ABI 报错

```text
better_sqlite3.node was compiled against NODE_MODULE_VERSION 137
This version of Node.js requires NODE_MODULE_VERSION 145
```

修复：

```bash
cd beatrice
node scripts/ensure-deps.mjs
# dev 启动时 dev-local-env.mjs 会打印：
# [dev-local-env] better-sqlite3 native binding → .../.xdt-electron-native/.../better_sqlite3.node
```

若仍弹窗：先杀进程再清半残库后重启：

```bash
taskkill /F /IM Beatrice.exe /IM electron.exe
# userData：global 区常见 BeatriceGlobal；legacy 兼容仍可能有 CindyGlobal
del %APPDATA%\BeatriceGlobal\*-local-v1.db*
cd beatrice && set AWB_PRODUCT_MODE=1 && pnpm --filter desktop run dev
```

## 一键准备

```bash
# 1) pnpm
corepack enable
corepack prepare pnpm@10.33.2 --activate   # 与 monorepo packageManager 对齐

# 2) 装 monorepo（awb-remote 包会改 lockfile）
cd beatrice
pnpm install --no-frozen-lockfile
node scripts/ensure-deps.mjs

# 3) Server + tokens
cd ..
python control/awbctl.py --data-dir ./data operator create alice --display-name Alice
python control/awbctl.py --data-dir ./data operator create bob --display-name Bob
python control/awbctl.py --data-dir ./data token issue --operator alice --profile --server-url http://127.0.0.1:8788 > data/alice-profile.json
python control/awbctl.py --data-dir ./data token issue --operator bob --profile --server-url http://127.0.0.1:8788 > data/bob-profile.json
cd server && set AWB_ENGINE=demo && python -m awb_server --data-dir ../data --port 8788

# 4) Beatrice 桌面
cd ../beatrice
set AWB_PRODUCT_MODE=1
pnpm --filter desktop run dev

# 5) 协议层双人（可不依赖 GUI）
cd ..
node scripts/e2e_desktop_dual_http.mjs   # E2E_DESKTOP_DUAL_HTTP_OK
```

## GUI 点验

见 [`runbook-dual-acceptance.md`](runbook-dual-acceptance.md)。  
连接包：`data/alice-profile.json` / `data/bob-profile.json` 的 `client_profile` 字段。

```text
ELECTRON_DESKTOP_BOOT_OK  2026-08-12  localDb.ensureReady.ok + AWB product local bootstrap
E2E_DESKTOP_DUAL_HTTP_OK  2026-08-12  alice/bob isolation + approval against live server
# ELECTRON_DUAL_UI_OK     <date>  <operator>   # 人工点完后再写
```
