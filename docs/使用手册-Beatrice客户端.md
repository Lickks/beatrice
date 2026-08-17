# Runbook — Beatrice 客户端（AWB 产品路径）

> **Beatrice** = 产品桌面客户端。  
> **Cindy** = 上游开源桌面底座（本仓 `client/`，包名多 `@cindy/*`）。

## Pin

- 桌面目录：`client/` → 基于 [makecindy/cindy](https://github.com/makecindy/cindy) 的桌面 fork  
- 产品名：`Beatrice`（`apps/desktop` `productName`、`BRAND_NAME`）  
- 远程包：`client/packages/awb-remote`（`@cindy/awb-remote`，包作用域仍是上游命名）

## Product remote model (ADR-0003)

| Do | Don't |
|---|---|
| 登录页填写服务器地址 + 账号 + 密码 | 把 SSH host/key 当主路径 |
| `AwbClient` → `/rpc`（fs / catalog / session）；产品聊天走 **cc-mgr**（`/cc-mgr` WebSocket）。`/stream` 只服务 LEGACY `turn_*` | 把 turn 路由到 `maker-remote-ssh` |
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
// 下面 turnStart / waitTurn 是 LEGACY TurnRuntime 契约/demo，不是产品聊天。
const turn = await client.turnStart(sess.id, 'WRITE a.txt <<<\nx\n>>>');
await client.waitTurn(turn.turn_id);
const file = await client.fsRead('demo', 'a.txt');
```

产品登录走 `POST /auth/login`；桌面内部仍用登录换到的 access token 调 `/rpc`。产品聊天不走 `turnStart`。

## Desktop wiring

| ID | Work | Status |
|---|---|---|
| C3 | 产品登录页账号密码 | **done** — 管理端 operator |
| C3 | Main `awb/` store + IPC + preload | **done** |
| C4 | 文件浏览器 → `fs_*`（含上传/文件夹 zip 解压） | **done** |
| C5 | 会话/聊天 → Server（cc-mgr） | **done** — `remoteHostId=awb` |
| C6 | Approval UI | **done** — cc-mgr `canUseTool` reverse-RPC → maker-core InteractionRouter |
| C1/C2/C7 | 产品默认裁剪 | **done** — 见下表 |

### How to use (desktop)

1. 启动 Server；Admin 建号，把弹窗里的服务器地址、账号、密码发给用户。
2. **Beatrice** 登录页填写这三项登录。
3. 登录后会话 `remoteHostId=awb`，`workingDir` 指向 Server workspace。
4. 发消息走 Server/cc-mgr；侧栏文件树 `fs_list`；文件夹上传走 zip + `fs_extract_archive`。
5. 切模型：写本地 sessions，下次 cc-mgr spawn / send 带上，不要当主路径调 `maker.setModel`。切权限：有 live Session 走 `maker.setPermissionMode`；未 spawn 只落库。
6. 登出清本地会话，**不会**自动删会话列表里的 AWB 历史。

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

实现：`client/apps/desktop/src/shared/awbProductMode.ts`。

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
