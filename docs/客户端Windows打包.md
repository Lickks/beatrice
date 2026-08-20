# Beatrice Windows 客户端打包

给本仓库 agent 打内网 Win x64 安装包用。用户要的是 NSIS `*-Setup.exe`。

目标：`0.1.0`、unsigned、AWB 产品味、Control Plane `http://beatrice.bgintech.local`。安装身份必须是 Beatrice（`com.xd.beatrice`），不要装进 Cindy 目录。

## 入口

在 `client/`：

```bash
BEATRICE_BUILD_FLAVOR=awb \
AWB_CONTROL_PLANE_URL=http://beatrice.bgintech.local \
CINDY_AUTH_REGION=cn \
APP_VERSION=0.1.0 \
XDT_MIGRATION_BASE_REF=HEAD \
pnpm release:package -- --no-sign
```

这是唯一默认路径。脚本会跑 `electron-forge make`，官方 NSIS Maker 从 `out/Beatrice-win32-x64` 打 Setup.exe，再归集到：

`client/apps/desktop/release/artifacts/cn/0.1.0/win32-x64/`

不要改成手搓 NSIS、不要事后改 Setup.exe 的 PE 资源。

## 本机卡住时

Forge Vite 构建能过，但 Packager 停在 `Finalizing package`、`out/` 没有 `Beatrice-win32-x64`，是 **Windows 宿主问题**，不是官方入口废弃。`@electron/packager` 在临时目录做 symlink 探测失败时会跳过当前平台并返回成功，Forge 当成空产物继续走。常见原因是未开「开发人员模式」或没有创建符号链接权限。

处理顺序：

1. 打开 Windows 开发人员模式，或用有 symlink 权限的终端重跑官方命令。
2. 确认 `out/Beatrice-win32-x64` 存在后再看 `out/make/` 里的 Setup.exe。
3. 官方命令失败就修这条链路。不要把手动拷安装树 + `makensis` 写成常规步骤。

## 官方包应带上的 Windows 资源

这些由 `forge.config.ts` 的 extraResource / afterCopy 进包。验收时在 `%LOCALAPPDATA%\Programs\Beatrice\` 核对：

| 缺了会怎样 | 路径 |
|---|---|
| 黑屏 | `.vite/renderer/main_window/`，HTML 用相对 `./assets`；正式包不得加载 `localhost:5173` |
| `Cannot find module 'ws'` | `resources/app` 里 `ws` 实物拷贝，不是 pnpm symlink |
| 本地库 NODE_MODULE_VERSION 对不上 | `better-sqlite3` 按 Electron 41.10.3 / ABI 145 重编 |
| `no such module: vec0` | `resources/app.asar.unpacked/native/sqlite-vec/win32-x64/vec0.dll` |
| 任务完成没提示音 | `resources/app/native/agent-island/sounds/gem-collect.mp3` |
| 升级覆盖 Cindy | 安装身份不是 `com.xd.beatrice` |
| 首次启动去下本机 Claude | AWB 产品味没开，或旧包 |

Windows 不需要：macOS helper、`resources/cli`、`ios-simulator`、`dmg`。

`native/agent-island/sounds` 目前不在 Forge extraResource / afterCopy 里。官方链路若打出的包没有完成提示音，应改 `forge.config.ts` 把该目录打进 `resources/app/native/`，不要靠安装后再手工拷。

## 不要做

- 事后用 `rcedit` / `resedit` 改 Setup.exe（NSIS CRC 会坏，安装时报 integrity check failed）
- 把 Cindy 的 `appId` 写进安装器
- 用孤立 `vite build --config vite.renderer.config.ts` 打 renderer（Forge 插件才会设 `base: './'`）
- 官方 Packager 没产出应用目录时，宣称 `electron-forge make` 已成功

## 验收

装完看 `%LOCALAPPDATA%\Programs\Beatrice\`，不要看 Cindy 目录。

- 主窗口 URL 是 `file://.../renderer/main_window/index.html`
- 日志有 `AUMID runtime=com.xd.beatrice`
- 登录后能过本地库：`localDb.sqliteVec.loaded`、`localDb.ensureReady.ok`
- `resources/app/native/agent-island/sounds/gem-collect.mp3` 存在，任务完成后有提示音
