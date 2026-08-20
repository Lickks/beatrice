# Beatrice Windows 客户端打包

给本仓库 agent 打内网 Win x64 安装包用。用户要的是 NSIS `*-Setup.exe`，不是绿色目录。

当前目标：`0.1.0`、unsigned、AWB 产品味、Control Plane `http://beatrice.bgintech.local`。安装身份必须是 Beatrice（`com.xd.beatrice`），不要装进 Cindy 目录。

## 先试官方入口

在 `client/`：

```bash
BEATRICE_BUILD_FLAVOR=awb \
AWB_CONTROL_PLANE_URL=http://beatrice.bgintech.local \
CINDY_AUTH_REGION=cn \
APP_VERSION=0.1.0 \
XDT_MIGRATION_BASE_REF=HEAD \
pnpm release:package -- --no-sign
```

成功时产物在：

`client/apps/desktop/release/artifacts/cn/0.1.0/win32-x64/`

本机若停在 Electron Packager `Finalizing package`、`out/` 没有 `Beatrice-win32-x64`，官方 NSIS Maker 没有输入，改走下面兜底。Vite 产物仍然有用，不要把这次构建丢掉。

## 兜底：Vite 产物 + 安装树 + NSIS

1. 生成 `.vite`（即使 Packager 不出目录）：

```bash
cd client/apps/desktop
AWB_CONTROL_PLANE_URL=http://beatrice.bgintech.local \
BEATRICE_BUILD_FLAVOR=awb \
CINDY_AUTH_REGION=cn \
VITE_CINDY_AUTH_REGION=cn \
pnpm exec electron-forge package --platform win32 --arch x64
```

确认 `client/apps/desktop/.vite/build/index.js` 和 `.vite/renderer/main_window/index.html` 已更新。`index.html` 里的 script 必须是 `./assets/...`，不能是 `/assets/...`。

2. 准备应用目录。有本机安装就覆盖它，没有就先从 `client/node_modules/electron/dist` 拷一份，把 `electron.exe` 改名为 `Beatrice.exe`。目录约定：

```text
<APP>/Beatrice.exe
<APP>/resources/app/package.json          main = .vite/build/index.js
<APP>/resources/app/.vite/                上一步产物
<APP>/resources/app/node_modules/         见下方原生依赖
<APP>/resources/app/native/agent-island/sounds/
<APP>/resources/app.asar.unpacked/native/sqlite-vec/win32-x64/vec0.dll
<APP>/resources/{icon.png,icon.ico,chibi,tools,drizzle,cc-manager,
                 anthropic-compat-proxy,remote-file-service,
                 ghost-trust.json,cindy-updater.exe,
                 THIRD-PARTY-NOTICES.txt,THIRD-PARTY-RESTRICTED.txt}
```

`resources/` 下那批来自 `forge.config.ts` 的 `extraResourcesForTarget('win32')`。从 `client/apps/desktop/resources/` 和 `client/apps/desktop/drizzle/` 拷。`tools/` 只要 `ripgrep` 和 `android-platform-tools`。

3. 覆盖代码后再处理原生模块。`better-sqlite3` 必须按 Electron 41 重编，开发机 Node ABI 137 不能直接拿来用：

```bash
# APP 指 resources/app
electron-rebuild -v 41.10.3 -a x64 -m "$APP" -o better-sqlite3
```

可执行文件：`client/node_modules/.bin/electron-rebuild.CMD`。`node-pty` 在缺 Spectre 库的机器上会编失败，可先只编 `better-sqlite3`。

4. 拷运行时文件：

- `client/apps/desktop/native/sqlite-vec/` → `<APP>/resources/app.asar.unpacked/native/sqlite-vec/`（代码按这个路径 `loadExtension`，缺了登录后会报 `no such module: vec0`）
- `client/apps/desktop/native/agent-island/sounds/*.mp3` → `<APP>/resources/app/native/agent-island/sounds/`（缺了任务完成没有提示音）

`NATIVE_RUNTIME_DEPS` 至少要在 `resources/app/node_modules/` 里实物存在，不要拷 pnpm symlink：`better-sqlite3`、`ws`、`playwright-core`、`undici`、`node-pty`、`sharp`、`@img/sharp-win32-x64`、`@parcel/watcher`、`@parcel/watcher-win32-x64`、`loudness`。

5. 用 NSIS 打安装包。`makensis` 在：

`%LOCALAPPDATA%\electron-builder\Cache\nsis\nsis-3.0.4.1\Bin\makensis.exe`

`OutFile` 先写到 `%TEMP%` 再拷进仓库，避免 NSIS 3.0 打不开中文路径。不要用 `rcedit` / `resedit` 改打好的 Setup.exe，会把 NSIS CRC 改坏，安装时报 `Installer integrity check has failed`。

安装脚本要点：

- `InstallDir $LOCALAPPDATA\Programs\Beatrice`
- `File /r` 整个应用目录
- 桌面和开始菜单快捷方式指向 `Beatrice.exe`
- 卸载键写 Beatrice，不要用 Cindy 的 `appId`

打完把 exe 拷到：

`client/apps/desktop/release/artifacts/cn/0.1.0/win32-x64/`

同内容再留一份带时间戳的文件名，方便和资源管理器图标缓存里的旧文件区分。

## 包进包里的 Windows 清单

正式包只加载本地 `file://` renderer。`MAIN_WINDOW_VITE_DEV_SERVER_URL` 即使被烘成 `http://localhost:5173/`，运行时也必须被 `!app.isPackaged` 挡住，否则黑屏。

| 缺了会怎样 | 路径 |
|---|---|
| 黑屏 | `.vite/renderer/main_window/`，且 HTML 用相对 `./assets` |
| `Cannot find module 'ws'` | `node_modules/ws` 实物拷贝 |
| 本地库 NODE_MODULE_VERSION 对不上 | `better-sqlite3` 按 Electron 41.10.3 / ABI 145 重编 |
| `no such module: vec0` | `resources/app.asar.unpacked/native/sqlite-vec/win32-x64/vec0.dll` |
| 任务完成没提示音 | `resources/app/native/agent-island/sounds/gem-collect.mp3` |
| 升级覆盖 Cindy | 安装身份不是 `com.xd.beatrice` |
| 首次启动去下本机 Claude | AWB 产品味没开，或旧包 |

Windows 不需要进包：macOS helper / mascot gif、`resources/cli`、`ios-simulator`、`dmg`。`builtin-ghosts` 仓库 `resources/` 里没有，AWB 也不露出 Ghost。

## 不要做

- 事后改 Setup.exe 的 PE 图标或版本资源
- 把 Cindy 的 `appId` 写进 NSIS
- 用孤立 `vite build --config vite.renderer.config.ts` 打 renderer（Forge 插件才会设 `base: './'`）
- 宣称官方 `electron-forge make` 已通，除非 `out/` 里真有应用目录和 NSIS 产物

## 验收

装完看 `%LOCALAPPDATA%\Programs\Beatrice\`，不要看 Cindy 目录。

- 主窗口 URL 是 `file://.../renderer/main_window/index.html`，不是 `http://localhost:5173/`
- 日志有 `AUMID runtime=com.xd.beatrice`
- 登录后能过本地库迁移：`localDb.sqliteVec.loaded`、`localDb.ensureReady.ok`
- `resources/app/native/agent-island/sounds/gem-collect.mp3` 存在
- 任务完成后有提示音

安装包外壳在资源管理器里可能仍是通用 EXE 图标，这是 NSIS 3.0 对当前 `icon.ico` 写不进 stub。看装完的 `Beatrice.exe`、桌面和开始菜单快捷方式。
