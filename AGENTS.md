# Agent Workbench (Cindy) — 工作区约定

## 完成即提交（强制）

**做完一块可验收的改动后，及时 `git commit`，不要攒一堆未提交 diff 继续往下改。**

- 触发时机：功能闭环可用、bug 修完并验证、或用户明确说「提交」时
- 粒度：一个逻辑单元一次 commit（例如「文件上传」「dotfile 路径修复」「连接包解析」分开）
- 未要求 push 就只 commit；不要顺手 force-push / 改历史
- 提交前快速自检：相关 smoke/手测过、无关文件别塞进 commit
- **Commit 正文语言（强制）**：`git commit` 的标题与正文默认用**中文**写清改了什么、为什么改；subject 可用 `fix(scope): 中文说明` 这种前缀，但说明部分必须是中文。不要再用纯英文正文交差（专有名词 / 路径 / 符号可保留英文）

## Token / 连接包（强制）

**不要随意反复 `token issue` / 改写 `data/*-profile.json` / 让用户重新导入连接包。**

- 默认：已有可用 token 就继续用；重启 Server **不等于**要重签 token
- 禁止：为「顺手方便」批量 reissue alice/bob，导致客户端旧连接全 401
- 仅在以下情况才签发新 token，并**明确告诉用户**为什么、贴哪份 JSON：
  1. token 已 revoke / 库被清空 / 换了 data-dir 且旧 token 确实无效
  2. 用户明确要求重新签发
  3. 安全需要轮换
- 给用户粘贴时优先 **扁平** `client_profile`（`server_url` + `access_token` + `operator` + `display_name`）；完整 `token issue --profile` 信封也要能导（解析器须支持 `client_profile`）
- Docker 与本机 Server 不要抢同一 `8788` 还共用本地 token；端口冲突先停错的一方，**不要**靠狂签 token 掩盖

## 客户端重启（强制）

**每次改完 desktop / main / renderer / preload / AWB 相关代码后，必须主动重启 Cindy 客户端，不要等用户再说「重启」。**

- 范围：`client/apps/desktop/**`、`client/packages/**`（被 desktop 引用）、以及会影响 Electron 主进程/preload 的改动
- 步骤：
  1. `taskkill //F //IM electron.exe //T`（必要时再清 `electron-forge start` 相关 node 进程）
  2. 在 `client` 目录：`AWB_PRODUCT_MODE=1 pnpm --filter desktop run dev`
  3. 等日志出现 `Maker initialized` / `registering maker:* IPC handlers` 后再让用户验收
- 原因：HMR 对 main/preload/IPC 注册不可靠；用户多次因未重启踩到「No handler registered」和模型选择器假状态
- Server（Docker 8788）仅在 server 代码变更时 rebuild；纯桌面 UI 改动不必动 Docker
- 若出现 `Cannot find module './chatTransport-xxxx.js'`：先杀 Electron，清 `client/apps/desktop/.vite`，再完整 `pnpm dev`，不要半热更硬撑

## AWB 会话注意

- AWB 会话 `remoteHostId === 'awb'`，模型/来源来自 Server catalog（`awb-server` 合成 ProviderView），不要用本机供应商空目录挡发送/选模型
- 切模型/权限：只落本地 sessions 表 + 下一次 `turn_start` 透传，不要走 `maker.setModel` / `setPermissionMode`
- 「清除连接」只清本地 profile，**不会**自动删会话列表里的 AWB 历史会话；需要删会话时手动删或另做产品能力
