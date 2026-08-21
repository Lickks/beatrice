# Beatrice Windows 客户端打包

给本仓库 agent 打内网 Win x64 安装包用。用户要的是 NSIS `*-Setup.exe`。

目标：`0.1.0`、unsigned、AWB 产品味、默认 Control Plane `http://beatrice.bgintech.local`（登录页可改）。安装身份必须是 Beatrice（`com.xd.beatrice`），不要装进 Cindy 目录。

## 打之前先记一笔

给开发和自己对账，不进安装包。先打开 [`发版记录.md`](发版记录.md)，在「客户端」最上面补这一版：版本、截止 commit、上一版 commit、产物路径、相对上一版改了什么。写完先 commit，再用下面的命令打包。记录里的截止 commit 就是这次提交。

上一版 commit 对不上、或这一节还没写进 git，不要打。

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

`electron-forge make` 结束后必须有 `out/Beatrice-win32-x64`。没有这个目录就当失败，不要手搓 NSIS。

常见原因：

- Windows 缺 VS Build Tools 的 Spectre 库时，`afterCopy` 源码重编 `node-pty` 会失败。需要安装 `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`。
- Packager 默认向 GitHub 拉 Electron zip，内网会被重置。`forge.config.ts` 会优先用 `%LOCALAPPDATA%\electron\Cache` 里已有的 zip。Windows 上 `@electron/packager` 用 PowerShell `Expand-Archive` 解压，避免 `extract-zip` 解到一半空成功。
- `release:package` 在缺少应用目录时直接抛错。

## 官方包应带上的 Windows 资源

这些由 `forge.config.ts` 的 extraResource / afterCopy 进包。验收时在 `%LOCALAPPDATA%\Programs\Beatrice\` 核对：

| 缺了会怎样 | 路径 |
|---|---|
| 黑屏 | `.vite/renderer/main_window/`，HTML 用相对 `./assets`；正式包不得加载 `localhost:5173` |
| `Cannot find module 'ws'` | `resources/app` 里 `ws` 实物拷贝，不是 pnpm symlink |
| 本地库 NODE_MODULE_VERSION 对不上 | `better-sqlite3` 按 Electron 41.10.3 / ABI 145 重编 |
| `no such module: vec0` | `resources/app.asar.unpacked/native/sqlite-vec/win32-x64/vec0.dll` |
| 任务完成没提示音 | `app.asar` 内 `native/agent-island/sounds/gem-collect.mp3` |
| 升级覆盖 Cindy | 安装身份不是 `com.xd.beatrice` |
| 首次启动去下本机 Claude | AWB 产品味没开，或旧包 |

Windows 不需要：macOS helper、`resources/cli`、`ios-simulator`、`dmg`。

`forge.config.ts` 的 `afterCopy` 会把 `native/agent-island/sounds` 和当前平台的 `sqlite-vec` 拷进 app。缺文件时打包失败。

## 不要做

- 事后用 `rcedit` / `resedit` 改 Setup.exe（NSIS CRC 会坏，安装时报 integrity check failed）
- 把 Cindy 的 `appId` 写进安装器
- 用孤立 `vite build --config vite.renderer.config.ts` 打 renderer（Forge 插件才会设 `base: './'`）
- 官方 Packager 没产出应用目录时，宣称 `electron-forge make` 已成功

## 打完

把 Setup.exe 路径和 SHA256 补进 [`发版记录.md`](发版记录.md) 这一节，再 commit。

## 验收

装完看 `%LOCALAPPDATA%\Programs\Beatrice\`，不要看 Cindy 目录。

- 主窗口 URL 是 `file://.../renderer/main_window/index.html`
- 日志有 `AUMID runtime=com.xd.beatrice`
- 登录后能过本地库：`localDb.sqliteVec.loaded`、`localDb.ensureReady.ok`
- 任务完成后有提示音（`app.asar` 内 `native/agent-island/sounds/gem-collect.mp3`）
