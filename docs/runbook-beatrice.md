# Runbook — Beatrice 客户端（AWB 产品路径）

> **Beatrice** = 产品桌面客户端。  
> **Cindy** = 上游开源 monorepo / fork 底座（`beatrice/`，包名多 `@cindy/*`）。

## Pin

- 嵌套仓：`beatrice/` → 基于 [makecindy/cindy](https://github.com/makecindy/cindy) 的 fork  
- 产品名：`Beatrice`（`apps/desktop` `productName`、`BRAND_NAME`）  
- 工作分支习惯：`awb/primary`（以 submodule 实际指针为准）  
- 远程包：`beatrice/packages/awb-remote`（`@cindy/awb-remote`，包作用域仍是上游命名）

## Product remote model (ADR-0003)

| Do | Don't |
|---|---|
| 导入连接包（`server_url` + `access_token` + …） | 把 SSH host/key 当主路径 |
| `AwbClient` → `/rpc` + `/stream`；产品聊天走 **cc-mgr** | 把 turn 路由到 `maker-remote-ssh` |
| 文件树走 `fs_*` / 上传下载 HTTP | 默认 remote-file-service over SSH |
| AWB 会话 `remoteHostId === 'awb'` | 用本机空供应商目录挡发送/选模型 |

SSH 仅运维用，不是产品路径。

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

导入解析须同时支持：

1. **扁平** `client_profile`（Admin 弹层默认）  
2. `token issue --profile` 完整信封（内含 `client_profile`）

## Desktop wiring

| ID | Work | Status |
|---|---|---|
| C3 | Settings 导入连接包 | **done** — 远程控制 / AWB 区 |
| C3 | Main `awb/` store + IPC + preload | **done** |
| C4 | 文件浏览器 → `fs_*`（含上传/文件夹 zip 解压） | **done** |
| C5 | 会话/聊天 → Server（cc-mgr） | **done** — `remoteHostId=awb` |
| C6 | Approval UI | **done** — SSE → permission → `approval_resolve` |
| C1/C2/C7 | 产品默认裁剪 | **done** — 见下表 |

### How to use (desktop)

1. 启动 Server；Admin 建号拿连接包（或 `awbctl token issue --profile`）。
2. **Beatrice**：导入连接包 → 测试连接。
3. **打开 AWB 工作区会话** → `remoteHostId=awb`，`workingDir` 指向 Server workspace。
4. 发消息走 Server/cc-mgr；侧栏文件树 `fs_list`；文件夹上传走 zip + `fs_extract_archive`。
5. 切模型/权限：写本地 sessions + 下次 turn 透传；**不要**走 `maker.setModel` / `setPermissionMode` 当 AWB 主路径。
6. 「清除连接」只清本地 profile，**不会**自动删会话列表里的 AWB 历史。

### 启动与重启

```bash
cd beatrice
AWB_PRODUCT_MODE=1 pnpm --filter desktop run dev
```

改完 main / preload / IPC / AWB 相关代码后 **必须重启 Electron**（HMR 不可靠）：

```bash
# Windows 示例
taskkill //F //IM electron.exe //T
# 若已打安装包/产物名：
# taskkill //F //IM Beatrice.exe //T
cd beatrice
AWB_PRODUCT_MODE=1 pnpm --filter desktop run dev
# 等到 Maker initialized / registering maker:* IPC handlers
```

userData 目录（global 区常见）：`%APPDATA%\BeatriceGlobal\`（历史兼容仍可能识别 `CindyGlobal` 等 legacy 路径）。

## Product mode（默认 ON）

实现：`beatrice/apps/desktop/src/shared/awbProductMode.ts`。

| Flag | Effect |
|---|---|
| C1 | 应用 session 为 `signed-out` 时自动 `enterLocalMode`（**不**依赖 Cindy/Beatrice 云登录硬门） |
| C2 | 新会话 agent 切换隐藏 `codex` / `pi`（Claude 为主） |
| C7 | Settings 隐藏 `im-bot` / `billing`；相关可见性函数返回 false |

关闭：

```bash
AWB_PRODUCT_MODE=0
# aliases: CINDY_AWB_PRODUCT=0|false|off
```

Smoke：`node scripts/smoke_awb_product_mode.mjs`

## Smoke（无需点 UI）

```bash
python server/smoke_fs.py
python server/smoke_turn.py
node scripts/smoke_awb_profile_http.mjs      # SMOKE_AWB_PROFILE_OK
node scripts/smoke_awb_chat_fs_contract.mjs  # SMOKE_AWB_CHAT_FS_OK
node scripts/smoke_awb_approval_contract.mjs # SMOKE_AWB_APPROVAL_OK
node scripts/e2e_desktop_dual_http.mjs       # E2E_DESKTOP_DUAL_HTTP_OK（对 live Server）
```

GUI 清单：[`runbook-dual-acceptance.md`](runbook-dual-acceptance.md)、[`runbook-electron-dual.md`](runbook-electron-dual.md)。

## Test package

```bash
cd beatrice
pnpm --filter @cindy/awb-remote test
```

## Connection pack

Admin 一键建号最省事。CLI：

```bash
python control/awbctl.py --data-dir ./data token issue --operator alice --profile \
  --server-url http://127.0.0.1:8788
```

**不要**为方便反复 reissue；重启 Server 通常仍可用旧包。仅在 token 吊销/库清空/安全轮换时重签，并明确告知用户导入哪份 JSON。
