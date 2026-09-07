# Agent Workbench (Beatrice + AWB) — 工作区约定

> 产品名：**Beatrice**。桌面客户端目录：**`client/`**（Cindy 开源桌面 fork，不含 Android / iOS）。
> 对用户口头一律称 Beatrice；路径/包名里的 Cindy 是上游与工程标识。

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
| `docs/guides/` | 一直有效的规范与手册：隔离不变量、部署、本地开发、上游接入、术语 |
| `docs/release/` | 发版说明、发版记录、各版本公告 JSON 与模板 |
| `docs/incidents/` | 一次性事故存档（排查 / 热补手册），不是现行规范 |
| `docs/adr/` `docs/protocol/` | 架构决策记录、RPC 协议。行为以代码为准，文档随后对齐 |
| `scripts/smoke/` | 仓库级 smoke / e2e，`smoke_mvp_all` 是总闸 |
| `scripts/migrate/` | 一次性数据迁移脚本，默认 dry-run |
| `data/` | 本地运行数据（gitignore），勿把真实 token 提交进 git |

## 按需必读（改到对应领域前先读）

| 要改什么 | 先读 |
|---|---|
| 藏 / 露出任何原版 Cindy 功能入口 | [`docs/guides/AWB-隐藏清单.md`](docs/guides/AWB-隐藏清单.md)，**改完必须同步该清单** |
| 隔离、供给、env 注入、resume、审批、凭证 | [`docs/guides/隔离不变量.md`](docs/guides/隔离不变量.md)，14 条不变量破坏任一条按 P0 处理 |
| 客户端 / 服务端发版 | [`docs/release/发版说明.md`](docs/release/发版说明.md)，打包前先写 [`docs/release/发版记录.md`](docs/release/发版记录.md) 并 commit |
| 接入上游 Cindy 改动 | [`docs/guides/Cindy上游接入手册.md`](docs/guides/Cindy上游接入手册.md)，门禁在 `scripts/upstream_gate.py`，成规模的接入交给 `sync-intake` 子 agent |
| 本地 lab 起停 | [`docs/guides/开发手册-本地启动.md`](docs/guides/开发手册-本地启动.md) |
| 频道、数字员工（多人多 agent 协作） | [`CONTEXT.md`](CONTEXT.md)，**行为以 `.buzz-upstream/` 的 Buzz 为准**，偏离要记 ADR |

## 两条发版硬约束

- 客户端安装包只走 `client/` 的 `pnpm release:package`（产出 `out/Beatrice-win32-x64`）。产物不对就修 Forge 配置，不要手搓 NSIS。
- 改了 `awb_cp/control_store.py` / `awb_common/store.py` 的表结构，必须同步改 `deploy/production/sql/init-schema-*.sql` 和对应 ALTER，不要只改 Python 建表。

## 动 `server/**` 目录结构时，`client/` 也要 grep 一遍

`client/` 是上游 fork，内容审计默认不做——但它**引用服务端路径的地方不在豁免之列**：文档表格、注释里的协议出处、集成测试里 spawn 的模块名和 `awbctl` 路径。这些跟着服务端一起烂，靠跑客户端测试也发现不了（集成测试没有 Server 就跳过）。

改完服务端目录结构，至少 grep 一遍：`awb_server`、`awb_cp`、`awb_node`、`awb_common`、`admin-ui`、`server/cli`、`python -m awb`。

**测试「跳过」不等于「通过」。** 判活条件写错会让整套用例静默 skip，里面烂掉多久都没人知道——重构后如果某套集成测试从头到尾没报错也没跑过，先确认它是真的不满足条件，还是判活的路径本身算错了。

## 先方案，后动手（强制）

**只有用户明确要求动手时，才开始写代码 / 改仓库。否则先给方案，等拍板。** 这是硬闸门，优先级高于「需求已经够清楚」「改起来很快」。

命中下列才允许改文件、跑改状态的命令、提交：

- 直接下令：`做` / `改` / `修` / `实现` / `落地` / `写代码` / `动手` / `开干` / `按这个做`
- 对已给方案拍板：`按方案做` / `用 A` / `就这个` / `可以，动手` / `批准`
- 范围锁死的修补令：`把 X 改成 Y` / `修这个 bug`

没有动手令时只输出方案，**不要** `Edit` / `Write`、不要「顺手先改一版」。需求讨论、选型、架构、复盘，以及 `怎么做` / `帮我看看` / `评估一下` / `能不能` / `要不要`，都属于要先给方案。给方案前可以读代码、搜仓库、跑只读检查；禁止把「先探路」做成「先落地」。

### 方案怎么写

**先说人话，再谈代码。** 开头一两句白话讲清「现在会发生什么、为什么、改完变成什么样」，让不看代码也能拍板。代码里的名字只在需要定位时出现，非用不可时后面跟一句人话翻译。简洁但看不懂，等于没给方案。

短、能拍板即可，不写实施清单。只讲四件事：**方案**（有分叉给推荐项）、**改动范围**（粗粒度到客户端/服务端/数据库，不列文件函数）、**对现有功能的影响**、**预期效果**。末尾等拍板。

### 动手之后

按选定方案改。中途发现方案要改，停下来同步，不要默默换方案继续写。做完用能验收的话说清楚：**改了什么**（用户可见结果）、**如何验证**（具体步骤；验证麻烦时直接给可复制的提示词、测试数据或操作路径）。

## 每个任务一个 worktree（强制）

**这个仓库常有多个会话并行。要动文件就先进自己的 worktree，别在主工作区 `/data/operators/marcus/workspaces/beatrice-repo-only` 直接改。** 否则你的 `git add` 会把别人写了一半的文件扫进 commit，你的 checkout 会把别人的树在脚下换掉。

用 `EnterWorktree` 建（落在 `.claude/worktrees/`），合回去之后 `ExitWorktree` 清掉。纯问答、只读排查不用建。

基线取的是**远端** `origin/Beatrice`，不是主工作区的本地 `Beatrice`——主工作区有没 push 的 commit 就带不进新 worktree，你会在一个缺了几个提交的树上开工。建之前先确认 `git rev-list --count origin/Beatrice..Beatrice` 是 0，不是 0 就先把主工作区推上去。

新 worktree 只有 git 跟踪的文件，这三样被 gitignore 的东西不会跟过来：

| 缺什么 | 后果 | 怎么办 |
|---|---|---|
| `.claude/settings.local.json` | 里面是机器相关的 `PATH` / `PNPM_HOME`，缺了 pnpm、node 都找不到 | 进去先 `command -v pnpm`，没有就照主工作区那份 export `env.PATH` |
| `client/node_modules`（2.0G） | client 的 typecheck / vitest 跑不了 | 只动 `server/**` 不用管——python 和 pytest 是系统级的，直接能跑；要动 client 才 `pnpm install`（store 共享，基本走硬链接） |
| `.cindy-upstream/` `.buzz-upstream/` | 查上游、查 Buzz 的目录是空的 | 别在 worktree 里重建，直接读主工作区的绝对路径 |

**`git stash` 依然禁止。** worktree 的 HEAD 和 index 各自独立，但 `refs/stash` 是全仓共享的（`git rev-parse --git-path refs/stash` 在哪个 worktree 里都指向同一个文件），并发会话照样互相弹走。

## 完成即提交（强制）

**做完一块可验收的改动后及时 `git commit`，不要攒一堆未提交 diff 继续往下改。**

- 提在自己 worktree 的分支上。不要 checkout `Beatrice`——主工作区占着它，git 也不允许第二个 worktree 检出同一分支
- 触发：功能闭环可用、bug 修完并验证、或用户说「提交」
- 粒度：一个逻辑单元一次 commit
- 提交前自检：相关 smoke/手测过、无关文件别塞进 commit

### 合回 Beatrice

不用 merge，在自己的 worktree 里直接推：

```bash
git fetch origin && git rebase origin/Beatrice && git push origin HEAD:Beatrice
```

- `origin/Beatrice` 就是并发的排队点：ref 更新是原子的，两个会话同时推，晚的那个被拒 `non-fast-forward`，重新 fetch + rebase 再推即可。**任何情况下不要 `--force`**
- 用户没要求就别推，commit 攒在 worktree 分支上；但没合回去之前不要 `ExitWorktree` 删 worktree
- **要上本机验证就必须先合回 `Beatrice`**——本机只跟 `Beatrice` 这一个分支，而且那边是单例（一个 checkout、一套 lab 容器、一个 dev Electron），验证得排队，并行不了

## Git Commit 语言（强制 · 覆盖英文默认）

**所有 commit 的可读说明必须用中文。** 优先级高于 agent 训练里的英文 conventional commit 习惯。

- subject 说明段必须中文：`type(scope): 中文说明改了什么`
- 有 body 时 body 必须中文，写清改了什么、为什么改
- 允许英文保留：`type`/`scope`、路径、API/类名/符号、模型名、专有名词
- 用户说「提交」时直接按中文写，不要先写英文再翻译

```text
# 正确
fix(client): 同步 AWB 1M 上下文圆环子模块

AWB 圆环改用 Server catalog 窗口，修复 deepseek-v4-flash 显示 200K。

# 错误（禁止）
fix(client): bump submodule for AWB 1M context ring
```

`git commit` 前自检：subject 冒号后有中文吗？body 以中文叙述为主吗？整段能被当成英文开源项目默认 message → 重写。

## 移除而非打补丁（强制）

**方案/行为改变后，旧的说法、注释、文档条目必须直接删除，不要保留并标注「改成 xxx / 已修复 / 已废弃」。**

- 改了功能 → 连同相关注释、文档章节、清单条目一起删，不留新旧并存
- 条目一旦完成或不再成立，直接删掉，不标「已修复」占位
- 禁止 `以前是 X，现在是 Y` / `已改为` / `（已废弃，见新方案）` 这类残留
- 文档保持「现状即事实」，不要留历史叙事

## 在哪跑：代码在远程，跑起来的东西都在本机（强制）

- **代码改在远程**（Linux，你的 `Bash` 工具在这里）
- **要跑起来的东西都在用户本机 Windows**（`D:\Document\项目管理系统\beatrice`，`host_exec` 通到这里）：Beatrice 桌面客户端，以及 lab 的四个 Docker 容器——CP `8788`、执行节点 `8789`/`8790`、MySQL `3306`。**远程没装 docker**
- **两台机器文件系统不互通**，远程改完必须 push，本机 pull 之后才验得了

远程只能验单文件/单包 typecheck、Python 单测、纯逻辑推演。**其余一律 push + 本机拉取后验**：桌面 UI、渲染进程、打包产物、Windows 路径/进程，Server 行为和 admin-ui 也一样——lab 在本机，不在远程。

**禁止在 Server 上起 Electron。** 不要在远程工作区跑 `pnpm --filter desktop run dev`、`electron-forge start`、`npx electron .` 或任何拉起桌面客户端的命令。客户端是 Windows 应用，远程是无显示器的 Linux：起不来，起来了也不是用户要验的那个环境，只会白白吃掉内存并留下垃圾。

**禁止全量 typecheck**（`pnpm -r typecheck`、整仓 `tsc --noEmit` 等）：本机内存不够，只针对改动文件 / 单个包跑。`pnpm --filter desktop typecheck` 单跑也不轻（实测峰值 5.5 GB，堆上限 8 GB），多个会话撞在一起会 OOM，V8 `abort()` 会往当前目录（也就是仓库里）写 4.7 GB core dump。所以：非必要不跑 desktop 全包 typecheck，跑之前先 `ps aux | grep tsc` 看有没有别人在跑；仓库里发现 `core.<数字>` 直接删（没装 gdb，留着也读不了）。

**同理，别为一个小改动跑全量单测**（`pnpm test:unit`、`test-workspaces.mjs` 全包）：desktop 全包一轮十分钟起，既拖时间，又把该看的失败埋进既有失败里。正确做法是 `grep` 出直接引用改动符号的测试文件，只跑这几个。跨 package、动构建 / schema / 协议，或发版打包前，才跑全量。细则见 `client/docs/dev-rules/development-workflow.md`。

### 改动同步到本机

下面每一件事的前提。远程 `git push origin Beatrice` 后，用 `host_exec` 在本机执行（`cwd` 用 `D:\Document\项目管理系统\beatrice`，**不要**传远程工作区路径）：

```bat
git fetch origin && git checkout Beatrice && git pull --ff-only origin Beatrice
```

- 本机 node / pnpm / python / docker 和依赖都装好了，拉完直接能构建、起 dev、起 lab
- 本机有未提交改动导致 `pull` 失败 → **停下来问用户**，不要 `reset --hard` / `stash` / 强拉
- 本机验完要改 → 回远程改、commit push、本机再 pull；不要直接在用户机器上改代码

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

- 起 dev 前先确认本机 lab 通：`curl http://127.0.0.1:8788/health`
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

**Server / admin-ui**——改了 `server/{shared,control-plane,execution-node}/**`，或改了 `server/control-plane/frontend/` 源码。Server 代码是**打进镜像**的，所以必须重新构建，`restart` 不生效：

```bash
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d
```

- 服务名是 `control-plane` / `execution-node-a` / `execution-node-b` / `mysql`；Admin Web 只在 CP 上
- 只改 `server/**` 时 pip 层命中缓存，约 1–3 分钟；完整命令、健康检查、裸跑 Server 见[开发手册](docs/guides/开发手册-本地启动.md)
- 验证：强刷 `http://127.0.0.1:8788/admin/`，确认静态资源 hash 变化
- 纯桌面 UI 改动不必动 Docker

## Linux 文件权限（强制）

**权限是功能正确性的一部分。** 新增或修改任何写入 `/data/operators/<user>/`、operator `HOME`、workspace、`state`、`~/.ssh` 的 Server RPC / 后台任务时，必须明确设置当前 operator 的 UID/GID 和目录/文件 mode；不能让 root 创建的文件留给 `awb_*` 进程使用。

至少补一条「root 写入后 operator 可读写」测试，并在容器中用 `stat` 验证属主和权限。涉及 Claude/cc-mgr 读取的文件，必须从 operator 身份实际读取验证，不能只验证 root 能读。

## 查 Cindy 原版怎么做的

上游源码有两份只读 worktree（gitignore，不进历史），**只存在于主工作区**——在任务 worktree 里下表的路径是空的，加上主工作区前缀 `/data/operators/marcus/workspaces/beatrice-repo-only/` 去读，别就地重建：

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

**AWB 会话对应上游的「本地会话」，不是「远程会话」（强制）。** Claude 跑在 Server 上，工作区、附件、`.claude/`、文件读写全在 Server，那就是 AWB 会话的「本机」；桌面端只是 UI。`remoteHostId === 'awb'` 是传输标识，不代表另一台远程机器。

- 上游为 remote host（SSH）加的限制**默认不适用于 AWB**，接进来前先问「上游本地会不会这样」。典型反例：上游对远程会话一律拒收本机文件附件（`REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED`），而 AWB 已有把附件上传进工作区的完整链路，照搬会把能用的功能拦掉
- 本机文件进 AWB 会话的正确姿势：先上传到工作区 `uploads/`，之后一律按「Server 上的本地文件」对待
- AWB 会话模型/来源来自 Server catalog（`awb-server` 合成 ProviderView），不要用本机供应商空目录挡发送/选模型
- 切模型：只落本地 sessions 表，下次 cc-mgr spawn / send 的 createOpts 带上，不要调 `maker.setModel`
- 切权限：有 live Session 时走 `maker.setPermissionMode`；未 spawn 时只落库，首次发送由 createOpts 生效
- cc-mgr 按会话单 attach：同一会话被第二个客户端 attach，第一个立刻收 `client/replaced` 断流
- lab 里 `AWB_ENGINE` 是废弃开关，真正决定引擎认证的是 `AWB_ENGINE_AUTH_MODE`；lab 没配真凭证时验不了真实出字

### SSH 项目也是 AWB 项目（强制）

**加功能 / 修 bug 必须两种都覆盖。** `ssh://host/dir` 项目的 Claude 同样跑在 Server 建的 scratch 工作区里、烧同一份订阅，只是多用 `beatrice_ssh` 工具去操作那台远程机器——不是「Claude 跑在用户另一台机器上」。唯一区别是 `remoteHostId`：AWB 项目是 `'awb'`，SSH 项目是 ssh host id。

- 做完一个改动自问：**SSH 会话走到这里会怎样？** 只在 AWB 会话上验过不算验完
- 判定写 `isAwbBackedSession`（`client/apps/desktop/src/shared/awbProfile.ts`；`main/maker-host/awb-cc.ts` 侧等价写法 `isAwbRemoteHostId(host) || sshCwd`），**不要写 `remoteHostId === 'awb'`**——那会把 SSH 项目整类漏掉
- 凡是「这台机器归不归 Beatrice 管」的决策（原生记忆抑制、env 注入、凭证边界、工作区解析）一律按 AWB-backed 判
- **写路径前缀判断时 `awb://` 和 `ssh://` 必须同时列上**：只判 `awb://` 是最常见的漏法，失败方式通常不是报错而是**静默走错分支**——`ssh://host/dir` 被当成本机路径解析，在桌面磁盘上建个假目录写进去然后报告成功，用户去 Server 工作区找不到文件也看不到错误。落工作区的东西按 SSH 项目 scratch 工作区口径处理（参照 `awbProfile.ts` 的 `awbAttachmentWorkdir`：`ssh://` → `awb://<sshScratchWorkspaceName(cwd)>`）
- **能力接不了 SSH 项目时要在入口拒绝**：典型是自动化任务——调度引擎的工作目录解析只认 `awb://`，`ssh://` 放过去会被当成本机会话起、cwd 是不存在的本机路径。这类要在工具层/入口就报错，说清为什么不行 + 用户能怎么办
- 新增任何前缀判断或 SSH 门禁，都要留一条测试同时覆盖 `awb://` 与 `ssh://` 两种工作目录——这类回归靠人肉 review 抓不住
