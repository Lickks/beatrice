# Cindy 上游接入手册

> 桌面代码 `client/` 是 [makecindy/cindy](https://github.com/makecindy/cindy) 的桌面 fork（不含 Android / iOS）。本文说明：**每次要把 Cindy 新版本的功能挑进 Beatrice 时，怎么做**。

## 当前基线（2026-08-16 记录）

| 项 | 值 |
|---|---|
| 上游仓库 | [github.com/makecindy/cindy](https://github.com/makecindy/cindy) |
| 对齐的官方 tag | **[v0.1.44](https://github.com/makecindy/cindy/releases/tag/v0.1.44)**（2026-08-11） |
| fork 点（上游 `main`） | `764d0b942`（2026-08-12，即 `v0.1.45-8`） |
| 上游当前最新 | `v0.1.50`（分叉点之后 701 个提交，v0.1.46/48/49/50） |
| 桌面目录 | `client/`（本仓直接存放，非 submodule） |

> 记录方式：每次接入一批后，把上表「对齐的官方 tag / fork 点 / 上游当前最新」改为当时的最新值，并在下方「接入历史」追加一行。README 的「底座版本」节与本表保持同步。

### 接入历史

| 日期 | 接入内容 | 上游基线 | 合入 commit |
|---|---|---|---|
| 2026-08-16 | （尚未接入任何上游提交） | `764d0b942` | — |

## 为什么是「挑着合」而不是整仓 merge

`client/` 并入本仓时历史被压成一个提交（`6f5c129`），与上游**没有共同祖先**。因此：

- **不能** `git merge upstream/main`（无共同祖先，且两边都在改 `apps/desktop`，一次合 701 个提交会把 AWB 接线打穿）
- **不能** 用普通 cherry-pick（同样依赖共同祖先）
- **能** 用 `git cherry-pick -x -X subtree=client`——`subtree` 策略不需要共同祖先，自动把上游根路径（`apps/desktop/...`）映射到本仓 `client/apps/desktop/...`

## 流程（每次接一个 Cindy 小版本）

### 1. 加上游 remote 并拉取

```bash
git remote add upstream https://github.com/makecindy/cindy.git
git config remote.upstream.promisor true
git config remote.upstream.partialclonefilter blob:none
git fetch upstream main --tags --filter=blob:none
```

- `--filter=blob:none` 必须加：全量 pack 太大，网络不稳会传一半断掉（报 `invalid index-pack output`）。过滤后只拉 commit/tree，blob 按需小包取，断断续续也能拉完。
- 拉完 `git rev-parse upstream/main` 即为上游最新。

### 2. 看这个版本改了什么，挑「要」的

```bash
# 从分叉点看某版本区间的提交
git log --format='%h %s' 764d0b942..v0.1.50
# 看单个提交改了哪些文件（判断冲突面 / 跨包依赖）
git show --stat <commit-sha>
```

按四档筛：

| 档 | 含义 | 例子 |
|---|---|---|
| **要** | 与 AWB 无关的纯稳定性 / 安全 / 小修复 | 内存 fail-closed、用量快照、续跑修复 |
| **改写后要** | 功能有用，但必须接到 AWB 目录 / 账号登录 / cc-mgr 协议 | 模型目录、审批确认卡、图片附件 |
| **以后再说** | 有用但不急，或体积大 / 冲突面大 | 插件批准 receipt、auto-review、侧栏重设计 |
| **不要** | 与产品路线冲突 | IM（飞书/微信）、Cindy 云订阅、SSH remote、移动端 |

「不要」不是永远拉黑，只是默认不进 Beatrice；以后若决定吃某个主题，改档并记录。

### 3. 开分支，cherry-pick 选中项

```bash
git checkout -b sync/cindy-<版本> Beatrice
git cherry-pick -x -X subtree=client <commit-sha>
```

- `-X subtree=client` 是核心：自动做路径偏移，不用手动搬文件。
- 一次只挑 3~5 个同主题的提交，别一次勾 20 条再开干。
- 优先挑带 `(#issue)` 的完整修复；避开 `WIP:`、`fix: address review` 这类半成品提交。

### 4. 冲突处理

- 只解本批要的文件。
- 碰到 AWB 登录 / `awb-remote` / 品牌裁剪相关文件，按我们的语义保留（例如上游改的供应商目录，我们模型走 Server catalog，就保留 catalog 口径）。
- 解完 `git add` 后 `git cherry-pick --continue`。

### 5. 验证 + 并回 + 推送

```bash
# 类型检查（先保证 cross-env 依赖链接正常）
pnpm --filter desktop run typecheck

# 按 AGENTS.md「客户端重启」：杀 electron、清 .vite 缓存、重启桌面
# 看到 "Maker initialized" / "registering maker:* IPC handlers" 才算过

git checkout Beatrice
git merge --no-ff sync/cindy-<版本>
git push origin Beatrice
```

### 6. 更新基线记录

把本文顶部「当前基线」表和 README「底座版本」节改为新基线，并在「接入历史」追加一行。

## 已知的坑

1. **cherry-pick 会漏依赖**：上游一个「小修复」可能连带改了 `maker-core` 的事件形状或包协议，只合桌面层不合协议层会编译过、运行炸。挑之前用 `git show --stat` 看提交涉及哪些包，跨包的组一起合。
2. **`client/` 无共同祖先**：永远不要用普通 cherry-pick 或整仓 merge；只用 `-X subtree=client` 的 cherry-pick。
3. **上游提交未必自包含**：避开 `WIP:` 等半成品；有疑问先看 `git show`。
4. **GitHub 链路不稳**：拉取失败就重试（`git fetch upstream main --filter=blob:none` 可重复执行）；不要改成本地硬编码。
5. **`cross-env` 依赖链**：若桌面 typecheck 报 `'cross-env' 不是内部或外部命令`，说明 node_modules 链接丢了，先 `pnpm install --frozen-lockfile`（需先杀掉 electron 进程再装，否则 EPERM）。
6. **桌面重启**：合完必须按 AGENTS.md 清 Vite 缓存并完整重启，只热更新不够。

## 当前上游各版本概览（2026-08-16 时点）

| 版本 | 分叉点后提交数 | 主题 |
|---|---|---|
| v0.1.46 | 54 | 主题改版、侧栏浏览器桥硬化、memory fail-closed、用量快照、飞书 |
| v0.1.48 | 311 | 插件批准 receipt 迁移、侧栏重设计、飞书群聊、图片附件、Windows lock 硬化 |
| v0.1.49 | 291 | auto-review、SSH remote（路线冲突）、订阅恢复、模型目录、按账号隔离 |
| v0.1.50 | 45 | 移除地区模型过滤、Auto 审批确认卡、providers 路由 |

> 四档筛选的完整清单（701 个提交逐条分档）在接入时按本文档流程生成；本仓不长期保存清单，避免与代码脱节。
