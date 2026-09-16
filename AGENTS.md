# Agent Workbench (Beatrice + AWB) — 工作区约定

> 产品名：**Beatrice**。桌面客户端目录：**`client/`**（Cindy 开源桌面 fork，不含 Android / iOS）。
> 对用户口头一律称 Beatrice；路径/包名里的 Cindy 是上游与工程标识。

协作方式、提交规范、这台机器的形态见全局约定 `~/.claude/CLAUDE.md`，本文件只写 Beatrice 特有的。

## Beatrice 已上线，有真实用户在用

开发工作本身就跑在 Beatrice 上，平台已经有不少人在用。下列几类一律按「线上有人」判，不能只看代码是否干净：

- 数据库 schema 变更、本地 SQLite migration —— 必须自带从旧版数据的迁移
- 插件、凭证、登录态、已保存偏好 —— 升级后用户什么都不做就应该照旧可用，不得要求重装 / 重新授权
- 跨端 wire protocol、device-link —— 新旧客户端会共存
- 发版前的验证得实打实，不能拿「本地能跑」代替

有疑虑的破坏性改动先停下来问，不要自己拍板。

## 仓库地图（先认路）

| 路径 | 职责 |
|---|---|
| `client/` | Beatrice 桌面（Electron monorepo，上游 Cindy fork），包名多 `@cindy/*` |
| `client/apps/desktop/` | 桌面主工程：AWB 接线、产品模式、账号登录 UI |
| `server/control-plane/` | 控制面：`frontend/` Admin Web（React，`npm run build` 产物写进 `awb_cp/static/admin`）+ `awb_cp/` 后端包（登录、节点归属、控制面库、模型目录、客户端发版） |
| `server/execution-node/` | 执行节点：`awb_node/` 后端包（RPC、工作区、会话、git、MCP 工具、节点运维）+ `cli/` awbctl 应急 CLI |
| `server/shared/awb_common/` | 两个角色都加载：config auth store isolation ownership roles cli node_tokens node_ops，以及 `admin/` `engine/` `quota/` |
| `server/tests/` | Server 全部 Python 用例，`cd server && python -m pytest` |
| `deploy/` | lab Compose、生产 Dockerfile / 发版脚本 / SQL、systemd（lab ≠ 生产 env） |
| `docs/guides/` | 给 AI 读的：规范（隔离不变量、隐藏清单、测试规范、术语）+ 现状（多节点架构、RPC）+ 内部手册（本地启动、远程测试机、排查、上游接入） |
| `docs/ops/` | 部署手册（总览 / CP / Node）。**唯一有仓库外读者的文档**，随发布包发给运维，落笔按运维视角 |
| `docs/plans/` | 在办方案与建设清单，**做完即删**，不留历史叙事 |
| `docs/release/` | 发版说明、各版本公告 JSON 与模板 |
| `CHANGELOG.md` | 每版发了什么、截止 commit、产物与 SHA256，只给开发对账，不进发布包 |
| `docs/adr/` | 架构决策记录。行为以代码为准，文档随后对齐 |
| `scripts/smoke/` | 仓库级 smoke / e2e，`smoke_mvp_all` 是总闸 |
| `scripts/migrate/` | 一次性数据迁移脚本，默认 dry-run |
| `data/` | 本地运行数据（gitignore），勿把真实 token 提交进 git |
| `交付物/` | 给业务负责人的对外材料。**产出目录，不是工作输入**——查现状、找设计依据时跳过它，事实源是 `docs/` 和代码。只有用户点名要改里面某份文件时才动 |

## 按需必读（改到对应领域前先读）

| 要改什么 | 先读 |
|---|---|
| 藏 / 露出任何原版 Cindy 功能入口 | [`docs/guides/AWB-隐藏清单.md`](docs/guides/AWB-隐藏清单.md)，**改完必须同步该清单** |
| 隔离、供给、env 注入、resume、审批、凭证 | [`docs/guides/隔离不变量.md`](docs/guides/隔离不变量.md)，16 条不变量破坏任一条按 P0 处理 |
| 客户端 / 服务端发版 | [`docs/release/发版说明.md`](docs/release/发版说明.md)，打包前先写 [`CHANGELOG.md`](CHANGELOG.md) 并 commit |
| 接入上游 Cindy 改动 | [`docs/guides/Cindy上游接入手册.md`](docs/guides/Cindy上游接入手册.md)，门禁在 `scripts/upstream_gate.py`，成规模的接入交给 `sync-intake` 子 agent |
| 本地 lab 起停 / Server / 服务端测试 | [`docs/guides/开发手册-远程测试机.md`](docs/guides/开发手册-远程测试机.md)（本机只跑桌面客户端） |
| 桌面客户端起停 | [`docs/guides/开发手册-本地启动.md`](docs/guides/开发手册-本地启动.md) |
| 判断一次改动该跑哪几层、每层判据 | [`docs/guides/测试规范.md`](docs/guides/测试规范.md)，**任何改动动手前先按它选层** |
| 找不到测试账号 / 要登 lab 走查 | [`docs/guides/测试环境数据.md`](docs/guides/测试环境数据.md)，**别去管理端重置密码** |
| 频道、数字员工（多人多 agent 协作） | [`CONTEXT.md`](CONTEXT.md)，**行为以 `.buzz-upstream/` 的 Buzz 为准**，偏离要记 ADR。回答任何这类设计问题前，先起 Explore 子 agent 去 `.buzz-upstream/` 查证，要**文件路径 + 行号 + 关键代码**，不接受泛泛描述；能照抄 Buzz 的直接照抄，只有我们和 Buzz 不一样的地方才值得拿去问用户 |

## 两条发版硬约束

- 客户端安装包只走 `client/` 的 `pnpm release:package`（产出 `out/Beatrice-win32-x64`）。产物不对就修 Forge 配置，不要手搓 NSIS。
- 改了 `awb_cp/control_store.py` / `awb_common/store.py` 的表结构，必须同步改 `deploy/production/sql/init-schema-*.sql` 和对应 ALTER，不要只改 Python 建表。

## 动 `server/**` 目录结构时，`client/` 也要 grep 一遍

`client/` 是上游 fork，内容审计默认不做——但它**引用服务端路径的地方不在豁免之列**：文档表格、注释里的协议出处、集成测试里 spawn 的模块名和 `awbctl` 路径。这些跟着服务端一起烂，靠跑客户端测试也发现不了（集成测试没有 Server 就跳过）。

改完服务端目录结构，至少 grep 一遍：`awb_server`、`awb_cp`、`awb_node`、`awb_common`、`admin-ui`、`server/cli`、`python -m awb`。

## 工作区隔离：任务一律走 worktree（强制）

**主检出 `D:\Document\项目管理系统\beatrice` 只当集成与运行环境，不当编码现场。** 新功能、bug 修复、重构、改配置 / 文档等**任何会产生 diff 的操作**，先开 worktree 再动手；只读操作（查代码、读日志、跑只读检查、在现有 lab 上验证）不开。多会话并行时各占一个 worktree，主检出保持干净、随时可 `git pull`。

```bash
git worktree add -b task/<name> .cindy-worktrees/<name> Beatrice
```

- **目录跟仓库既有约定，手工任务分支用 `task/*`**：托管目录仍是 `.cindy-worktrees/<name>`（Server 端 `awb_node/workspace/worktree.py` 的 `MANAGED_WORKTREE_DIR_NAME` 常量，不要自造）；手工任务 worktree 的分支一律 `task/<name>`。**产品运行时那套分支是 `beatrice/<name>`**（代码事实源：Server `awb_node/workspace/worktree.py` 的 `BRANCH_PREFIX`、客户端 `client/apps/desktop/src/shared/managedWorktreeBranches.ts`），跑在 Server（Linux）上，`refs/heads/Beatrice` 与 `refs/heads/beatrice/<name>` 在大小写敏感的文件系统上不冲突。**手工任务在本机 Windows 检出上不要用 `beatrice/*`**：本机 NTFS 大小写不敏感，集成分支 `Beatrice` 会挡住 `beatrice/<name>`（`fatal: cannot lock ref … 'refs/heads/beatrice' exists`），建不出来，所以手工任务另起 `task/*`
- **一个任务一个 worktree 一个分支**。全局约定「完成即提交 → 提在当前主分支」在这里换成：先提到 `task/<name>`，验证通过再合回 `Beatrice`。**合的方式是先把分支 rebase 到最新 `Beatrice`，再 `--ff-only` 快进**，任务在图上留一条直线、不出 `merge:` 泡泡：

  ```bash
  git fetch origin
  git rebase origin/Beatrice        # 或本地 Beatrice，取最新
  # 跑验证
  git checkout Beatrice && git merge --ff-only task/<name>
  ```

  - **顺序是 rebase → 验证 → 合并**：rebase 生成的是新提交，先验完再 rebase 等于把没验过的代码合进主线
  - **推过远端的任务分支不要 rebase**，改走 `git merge`——rebase 会重写别人可能已拉过的提交，只能 force-push。哪个任务必须推远端才能验，那个就留 merge 泡泡
  - 上游 Cindy 接入的 `git merge --no-ff sync/cindy-<版本>` 是「上游一大坨 vs 我们的改动」的真实边界，照旧保留
  - 每处检出一份：`git config pull.rebase true`（消掉 `pull` 产生的 `Merge branch 'Beatrice' of gitlab...` 噪声，本机与远程测试机都要设）、`git config rerere.enabled true`（rebase 反复调到同一处冲突时自动复用解法）
- **收尾**：相关单测 + 改动涉及的每个 package 的 `pnpm --filter <包名> run --if-present typecheck` 通过 → rebase 到最新 `Beatrice` → `--ff-only` 合回 → `git worktree remove`
- **删 worktree 必须连它用过的分支一起删**：`git worktree remove` 之后补一条 `git branch -d task/<name>`（未 merge 的分支 git 会拒绝删除，正好当防线）。只删目录、不清分支，就会在 `git branch` 里堆一地没人认领的残枝。**用 rebase + ff 而不是 `merge --squash` 就是为了保住这条**：squash 落的是新 sha，任务分支在 git 眼里永远「未 merge」，`-d` 每次都拒绝、`--merged` 也列不出，最后只剩 `-D`，防线等于没有
- **worktree 不共享 `node_modules`**：client 是 monorepo（`.npmrc` hoisted），新 worktree 首次要 `pnpm install`，几分钟起步。**不要软链回主检出**——[`Cindy上游接入手册`](docs/guides/Cindy上游接入手册.md) 记过，软链会让 vitest 因路径解析不一致把整个文件报成 collect 失败、误判成「基线没这个问题」
- **运行验证仍回主检出 + 唯一那套 lab**：worktree 里的改动对运行中的 dev 无效（Vite 只 watch 启动 dev 的那个 checkout）；lab 只有一套，容器名和端口全写死（见下节），两个 worktree 各起一次 compose 会撞容器名 / 端口，`--build` 还会用后来的源码覆盖同名镜像、共用同一份 MySQL volume，即「验不清是谁的代码」。代码在 worktree 写，验证走主检出 pull 后重启客户端 + 远程那套 lab
- **并行 dev 同向**：每个实例一个 worktree + `--isolated=<名字>` 命名沙箱（见下节「起开发版」与 [`desktop-development.md`](client/docs/dev-rules/desktop-development.md)「并行多开 dev」）。内存有限，别同时开太多
- 上游只读 worktree（`.cindy-upstream/*`）不属这条规则，照旧只读

## 在哪跑：桌面在本机，Server / lab 在远程测试机

远程 / 本机的分工、内存约束、`git stash` 禁令见全局约定，这里只记 Beatrice 特有的。

- 本机仓库路径 `D:\Document\项目管理系统\beatrice`；**桌面客户端（Electron，Windows 应用）在本机跑**
- **Docker / lab / 服务端一律在远程测试机跑，不在本机起**。本机内存不够扛不住四个容器。远程测试机的地址、登录方式、已装环境、已知卡点见 [`docs/guides/开发手册-远程测试机.md`](docs/guides/开发手册-远程测试机.md)
- `deploy/docker/docker-compose.yml` 里的节点地址由 `AWB_LAB_HOST` 参数化：本机 lab 用默认 `127.0.0.1`，远程 lab 在 `.env.lab` 里设成测试机地址（如 `10.0.9.227`）。**客户端直连节点**（cc-mgr / `fs/watch`），这个值填错就是「能登录、一发消息就连不上」
- 远程测试机只能验 Server 侧：Server 行为、admin-ui、Python 单测。**桌面 UI、渲染进程、Windows 路径 / 进程、打包产物必须在本机验**——客户端是 Windows 应用，远程无显示器

**禁止在远程测试机上起 Electron。** 不要跑 `pnpm --filter desktop run dev`、`electron-forge start`、`npx electron .` 或任何拉起桌面客户端的命令：起不来，起来了也不是用户要验的那个环境，只会白白吃掉内存。

`pnpm --filter desktop typecheck` 单跑实测峰值 5.5 GB、堆上限 8 GB，非必要不跑 desktop 全包。全量单测（`pnpm test:unit`、`test-workspaces.mjs` 全包）一轮十分钟起，还会把该看的失败埋进既有失败里；跨 package、动构建 / schema / 协议，或发版打包前才跑全量。细则见 `client/docs/dev-rules/development-workflow.md`。

### Server 测试怎么跑

`server/tests/` 一个入口，`cd server && python -m pytest`。远程没有 MySQL / Docker / 起着的执行节点，但**排除 8 个依赖外部服务的文件后其余可以整跑**，十几秒跑完，够当结构性改动的回归网：

```bash
cd server && python -m pytest -q -p no:cacheprovider \
  --ignore=tests/test_admin_isolation.py --ignore=tests/test_fs_rename.py \
  --ignore=tests/test_control_store_mysql.py --ignore=tests/test_server_download.py \
  --ignore=tests/test_workspace_exec.py --ignore=tests/test_resume_and_compact.py \
  --ignore=tests/test_workspace_delete.py --ignore=tests/test_mysql_config.py
```

小改动只跑 `grep` 出的相关文件；动结构 / 改 import / 拆包先 `--collect-only` 验所有 import，再按上面的排除清单跑全量——这类回归靠 grep 找不全。

### 改动同步到本机

下面每一件事的前提。远程 `git push origin Beatrice` 后，用 `host_exec` 在本机执行（`cwd` 用 `D:\Document\项目管理系统\beatrice`，**不要**传远程工作区路径）：

```bat
git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice
```

本机 node / pnpm / python / docker 和依赖都装好了，拉完直接能构建、起 dev、起 lab。

### 起开发版：必须与发行版完全隔离

**用户本机常驻着 Beatrice 发行版（`Beatrice.exe`，也是 `host_exec` 的通道）。你起的开发版必须与它完全隔离。**

启动命令只有这一条，用 `host_exec` 执行，`cwd` 用 `D:\Document\项目管理系统\beatrice\client`，`shell: 'gitbash'`——默认外壳是 PowerShell，下面这种 `VAR=1 ... pnpm` 前缀写法在 PowerShell 里不成立：

```bash
XDT_ISOLATED=1 XDT_ISOLATED_NAME=dev \
AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788 \
pnpm --filter desktop run dev
```

三个部分缺一不可：

| 部分 | 作用 | 不加会怎样 |
|---|---|---|
| `XDT_ISOLATED=1` + `XDT_ISOLATED_NAME=dev` | 独立 userData、deviceId、钥匙串身份、单例锁 | 与发行版共用 SQLite 和登录态；dev 里切服务器会把发行版一起切走 |
| `AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788` | 指向**本机 Docker lab CP** | 隔离目录首次登录没有兜底地址可填 |
| `AWB_PRODUCT_MODE=1` | AWB 产品模式 | 露出一堆本机 Cindy 功能 |

用 env 不用 `--isolated` / `--passive` 参数：参数要穿过 `dev-local-env.mjs` → forge → app 三层才到得了，env 由 `main/index.ts` 直接读。`AWB_CONTROL_PLANE_URL` 构建期必填，但只是兜底默认值——真实优先级是 **userData 里存的登录 profile > env**（`main/awb/store.ts` 的 `resolveAwbControlPlaneUrl`），所以隔离目录是这条命令成立的前提。

- 起 dev 前先确认远程 lab 通：`curl http://10.0.9.227:8788/health`（地址随 `AWB_LAB_HOST`）
- 要复现只在生产链路才出现的现象（订阅出字节奏、真实计费、生产数据形态）时，允许在登录页把地址改成生产，但必须用专用测试账号 `devtest`（凭据见开发手册 2.1，**不要用日常账号**）、**只开新会话**、不碰用户正在用的会话
- 同一账号同时登发行版和开发版不会互踢：隔离实例派生独立 deviceId，refresh token 按 `(用户, 设备)` 分存

### 改完必须主动重启，不要等用户说「重启」

都在本机、都走 `host_exec`，前提是改动已经 push 并在本机 pull 过。

**客户端**——改了 `client/apps/desktop/**`、被 desktop 引用的 `client/packages/**`、或任何影响 Electron 主进程/preload 的代码。HMR 对 main/preload/IPC 注册不可靠；预打包 hash 过期后 renderer 会白屏：

1. `taskkill /F /IM electron.exe /T`（`shell: 'gitbash'` 时要双斜杠 `//F //IM //T`）。必要时清 `electron-forge start` 相关 node 进程。**绝不能杀 `Beatrice.exe`** —— 那是用户正在用的发行版，也是 `host_exec` 的通道，杀掉就再也够不到用户机器
2. **每次都清 Vite 缓存**，不要等报错才清：`client/apps/desktop/.vite`、`client/apps/desktop/node_modules/.vite`
3. 在 `client` 目录按上一节整条命令启动
4. 等日志刷出 `registering maker:* IPC handlers` 那批行再让用户验收

下列控制台报错都是同一类 Vite 旧缓存，按上面清缓存重跑，不要半热更硬撑：`Failed to fetch dynamically imported module: .../App.tsx`、`chunk-*.js` 404（控制台会把 `chunk-LGZAREDU` 截成 `EDU.js`）、`The file does not exist at ".../node_modules/.vite/deps/chunk-*.js"`、`Cannot find module './chatTransport-xxxx.js'`。

**Server / admin-ui**——改了 `server/{shared,control-plane,execution-node}/**`，或改了 `server/control-plane/frontend/` 源码。Server 代码是**打进镜像**的，所以必须重新构建，`restart` 不生效。**在远程测试机上构建，不在本机**（步骤、同步方式、注意事项见 [`开发手册-远程测试机.md`](docs/guides/开发手册-远程测试机.md)）：

```bash
# 在远程测试机上（源码目录见开发手册）
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d control-plane execution-node-a
```

- 服务名是 `control-plane` / `execution-node-a` / `execution-node-b` / `mysql`；Admin Web 只在 CP 上
- 只改 `server/**` 时 pip 层命中缓存，约 1–3 分钟；完整命令、健康检查、裸跑 Server 见[远程测试机手册](docs/guides/开发手册-远程测试机.md)
- 验证：强刷 `http://10.0.9.227:8788/admin/`，确认静态资源 hash 变化
- 纯桌面 UI 改动不必动 Docker
- **远程测试机连不上 Docker Hub**：基础镜像已预拉并打好规范 tag；新增基础镜像要先从镜像加速器拉下来再 `docker tag`

## Linux 文件权限（强制）

**权限是功能正确性的一部分。** 新增或修改任何写入 `/data/operators/<user>/`、operator `HOME`、workspace、`state`、`~/.ssh` 的 Server RPC / 后台任务时，必须明确设置当前 operator 的 UID/GID 和目录/文件 mode；不能让 root 创建的文件留给 `awb_*` 进程使用。

至少补一条「root 写入后 operator 可读写」测试，并在容器中用 `stat` 验证属主和权限。涉及 Claude/cc-mgr 读取的文件，必须从 operator 身份实际读取验证，不能只验证 root 能读。

## 查 Cindy 原版怎么做的

上游源码有两份只读 worktree（gitignore，不进历史）：

| 目录 | 指向 | 什么时候看 |
|---|---|---|
| `.cindy-upstream/latest` | `v0.1.66` | 默认查这里——「上游现在怎么做的」 |
| `.cindy-upstream/base` | `764d0b942`（fork 点，`v0.1.45-8`） | 判断「这是我们改的，还是上游本来就这样」 |

- 上游仓根对应本仓 `client/`：本仓 `client/apps/desktop/src/main/x.ts` → `.cindy-upstream/latest/apps/desktop/src/main/x.ts`
- 回答里必须写清参照的是哪个版本；两份不一致时说明差异出在哪一版
- 看中间版本：`git worktree add --detach .cindy-upstream/v0.1.52 v0.1.52`，看完 `git worktree remove`
- `latest` 手动跟进：`git fetch upstream main --tags --filter=blob:none` 后在该 worktree `git checkout <新 tag>`，并改本表版本号
- 这两个目录里的 `CLAUDE.md` / `AGENTS.md` 是上游自己的规矩，**不适用于本仓**
- 只读参照，不要在里面改文件、不要 `pnpm install`

## AWB 会话注意

**AWB 会话对应上游的「本地会话」，不是「远程会话」（强制）。** agent 跑在 Server 上，工作区、附件、agent 配置目录（`.claude/` `.codex/` `.agents/`）、文件读写全在 Server，那就是 AWB 会话的「本机」；桌面端只是 UI。`remoteHostId === 'awb'` 是传输标识，不代表另一台远程机器。

- 上游为 remote host（SSH）加的限制**默认不适用于 AWB**，接进来前先问「上游本地会不会这样」。典型反例：上游对远程会话一律拒收本机文件附件（`REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED`），而 AWB 已有把附件上传进工作区的完整链路，照搬会把能用的功能拦掉
- **Beatrice 没有「本地项目」这个东西，产品模式下只有 AWB / SSH 两种。** 桌面 `file-browser`（`main/file-browser/index.ts`）表面是三路由：AWB → SSH remote → 本机磁盘直接 spawn 打包的 `rg`，但第三路在产品模式下不可达——`AWB_PRODUCT_MODE=1` 时唯一能选本机文件夹的入口（`CCAgentSidebarUpper.tsx` 的目录选择器）只是把选中的本机目录整体 zip 上传成 AWB 工作区，之后这个会话的 `workdir`/`remoteHostId` 照样是 AWB 口径。本机磁盘直查 + 打包 rg 那条路是上游 Cindy 遗留的死代码，不要拿它当「Beatrice 有本地项目搜索」的例子
- 本机文件进 AWB 会话的正确姿势：先上传到工作区 `uploads/`，之后一律按「Server 上的本地文件」对待
- AWB 会话模型/来源来自 Server catalog（`awb-server` 合成 ProviderView），**按引擎分桶**，不要用本机供应商空目录挡发送/选模型
- 切模型：只落本地 sessions 表，不要调 `maker.setModel`；但「下次 spawn 生效」这条**两个引擎不是同一回事**——Claude 走 cc-mgr、会话有空闲回收，下次 send 必然重新 spawn；Codex 的 thread 挂在 per-operator 长命 app-server daemon 上、不回收，干等永远等不到重建。所以 SEND 派发前必须对一次账：活着的 AWB/SSH Codex 会话其 thread 模型与 sessions 表不一致时，软关该会话让它走 lazy-create 重建（`main/awb/codexThreadModelStale.ts` + `main/maker-ipc/makerSendTransaction.ts`）。只按一侧写就是重演「chip 显示新模型、实际发旧模型」
- 切权限：有 live Session 时走 `maker.setPermissionMode`；未 spawn 时只落库，首次发送由 createOpts 生效。**两个引擎的权限档不是一套**：Claude 是 `ask / acceptEdits / auto / bypassPermissions`，Codex 是 approval / sandbox 那套
- 按会话单 attach：同一会话被第二个客户端 attach，第一个立刻收 `client/replaced` 断流
- lab 里 `AWB_ENGINE` 是废弃开关，真正决定引擎认证的是 `AWB_ENGINE_AUTH_MODE`；lab 没配真凭证时验不了真实出字

### 两个引擎，不是一个（强制）

**Beatrice 托管 Claude Code 与 Codex 两个引擎，写任何东西之前先问：另一个引擎走到这里会怎样？**

历史包袱要知道：fork 时 Codex 被摘掉过，此后很长一段时间只给 Claude 做 AWB/SSH 适配，Codex 才装回来。所以本仓里**引擎中立的公共层被写死成 Claude** 是一类反复出现的缺陷，不是偶然。

- **加功能 / 修 bug 必须两个引擎一起改**，不接受「先给 Claude 做，Codex 以后补」。只在 Claude 上做完不算做完；Codex 侧确实不适用，要在方案里写清为什么
- 判据函数、RPC、数据表、配置目录、文案，凡是名字里不带引擎的，就该真的对两个引擎成立。写死 `agent: 'claude-code'`、`engine='claude'`、`agentKind: 'cc'`、只扫 `.claude/`、只 unset `ANTHROPIC_*`，都是同一个形状
- **缺省成 claude 比报错更危险**：`?? 'claude-code'` 这类兜底不会让任何测试变红，只会让下一个漏传参数的调用点静默把 codex 记成 Claude。参数该必填就必填
- 反向也要查：Codex 侧有几处比 Claude 做得更细（出口 proxy per-operator、桥上行工作目录越界校验）。那些是 Claude 侧的老账，同样算「不同形」
- 两个引擎各写一份平行实现是允许的（协议本就不同），但**同一段算法出现两遍就是债** —— 抽引擎中立的第三份，不要写 if-engine 分支

### SSH 项目也是 AWB 项目（强制）

**加功能 / 修 bug 必须两种都覆盖。** `ssh://host/dir` 项目的 agent 同样跑在 Server 建的 scratch 工作区里、烧同一份订阅，只是多用 `beatrice_ssh` 工具去操作那台远程机器——不是「agent 跑在用户另一台机器上」。两个引擎都是这样。唯一区别是 `remoteHostId`：AWB 项目是 `'awb'`，SSH 项目是 ssh host id。

- 做完一个改动自问：**SSH 会话走到这里会怎样？** 只在 AWB 会话上验过不算验完
- 判定写 `isAwbBackedSession`（`client/apps/desktop/src/shared/awbProfile.ts`；`main/maker-host/awb-cc.ts` 侧等价写法 `isAwbRemoteHostId(host) || sshCwd`），**不要写 `remoteHostId === 'awb'`**——那会把 SSH 项目整类漏掉
- 凡是「这台机器归不归 Beatrice 管」的决策（原生记忆抑制、env 注入、凭证边界、工作区解析）一律按 AWB-backed 判
- **写路径前缀判断时 `awb://` 和 `ssh://` 必须同时列上**：只判 `awb://` 是最常见的漏法，失败方式通常不是报错而是**静默走错分支**——`ssh://host/dir` 被当成本机路径解析，在桌面磁盘上建个假目录写进去然后报告成功，用户去 Server 工作区找不到文件也看不到错误。落工作区的东西按 SSH 项目 scratch 工作区口径处理（参照 `awbProfile.ts` 的 `awbAttachmentWorkdir`：`ssh://` → `awb://<sshScratchWorkspaceName(cwd)>`）
- **能力接不了 SSH 项目时要在入口拒绝**：典型是自动化任务——调度引擎的工作目录解析只认 `awb://`，`ssh://` 放过去会被当成本机会话起、cwd 是不存在的本机路径。这类要在工具层/入口就报错，说清为什么不行 + 用户能怎么办
- 新增任何前缀判断或 SSH 门禁，都要留一条测试同时覆盖 `awb://` 与 `ssh://` 两种工作目录——这类回归靠人肉 review 抓不住
