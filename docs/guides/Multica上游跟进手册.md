# Multica 上游跟进手册

> Team 模式的上游是 [multica-ai/multica](https://github.com/multica-ai/multica)。本文说明：**怎么从 Multica 的提交记录里发现值得我们参考的功能点**。
>
> 和 [Cindy 上游接入手册](Cindy上游接入手册.md) 的区别：Cindy 是同栈 fork，挑提交直接合代码；Multica 是 Go + TS，我们的 Team 是 Python Server + Electron，**不引入它的代码，只读它的提交，发现功能点，自己实现**（ADR-0023）。所以本手册只到「出清单、交用户拍板」为止，没有 cherry-pick、闸门脚本和基线对比。

## 当前基线

| 项 | 值 |
|---|---|
| 上游仓库 | [github.com/multica-ai/multica](https://github.com/multica-ai/multica) |
| 只读参照 | `.multica-upstream/`（独立克隆，已 gitignore），检出在 `cb190810a`（2026-11-18，`main`） |
| 已跟进到 | `cb190810a`（2026-11-18），A、B 档已拍板接入 |
| 本轮拉取时的上游最新 | `cb190810a`（`main`），最新 tag 是 `v0.11.0` |

> 记录方式：每轮出完清单后，把「已跟进到」改为这一轮的终点提交，并在「跟进历史」追加一行。

### 跟进历史

| 日期 | 范围 | 清单 | 结果 |
|---|---|---|---|
| 2026-11-04 | `a790bc8c0..8a7f58330`（312 个提交，预筛 28 条直接记 D，读 diff 284 条） | [`Multica上游跟进清单-2026-11-04`](../plans/Multica上游跟进清单-2026-11-04.md) | A 16 条、B 4 条和决定记录里除 #9719 外的各项已接入；#9719 记已知风险（ADR-0024 第 46 条）；C 档其余以后再说 |
| 2026-11-18 | `8a7f58330..cb190810a`（536 个提交） | [`Multica上游跟进清单-2026-11-18`](../plans/Multica上游跟进清单-2026-11-18.md) | A 29 条、B 33 条接入。C 保留候选，D 与已包含按清单记录 |

## 流程

### 1. 更新参照并确定范围

```bash
cd .multica-upstream && git fetch origin --tags && git checkout <目标提交或 tag>
git log -1 --format='%h %cs %s'
```

范围是「已跟进到..目标」。远端 fetch 较慢时加 `--filter=blob:none` 只取提交和树，超时就重跑。
经镜像拉取时，对照 GitHub 官方仓库的 `main` 和 tag。镜像落后时从官方仓库拉取。

### 2. 枚举功能单元

**单元是 PR，不是 first-parent 提交。** 标题以 `(#N)` 结尾的 squash 提交就是一个 PR；有 `Merge pull request #N` 的 merge 提交也算。**枚举时不加路径过滤**，`git log -- <路径>` 会做历史简化，把一部分 merge PR 整条省掉。

```bash
git log --format='%h|%cs|%s' <已跟进到>..HEAD | grep -E '\(#[0-9]+\)$|\|Merge pull request #'
# 每个 PR 改了哪些文件
git show --stat --format='%h %s' <sha>
```

### 3. 先按落点预筛

下表是 Multica 仓库里本来就对不上 Beatrice 的部分，命中的 PR **不用读 diff**，直接记 D 档：

| 路径 | 对不上的原因 |
|---|---|
| `server/cmd/` 里的 daemon / CLI、`CLI_AND_DAEMON.md`、`CLI_INSTALL.md` | 我们没有运行时和 CLI，执行走 AWB 执行节点，工具走 MCP（ADR-0023） |
| `apps/desktop/`、`apps/mobile/`、`apps/web/` 的壳层（路由、打包、安装） | 我们的客户端是 Beatrice 桌面；只有 `packages/views`、`packages/core` 里的业务界面与逻辑才可能有参考价值 |
| 云端计费、SaaS 注册登录、邮件邀请、OAuth 登录 | 登录与成员走 Beatrice 现有用户体系 |
| 运行时注册、心跳、版本升级 | 同第一行 |
| `deploy/`、`docker*`、`SELF_HOSTING*`、`.github/`、`docs/`、`e2e/` | 部署与文档，和功能无关 |

只改这些路径的 PR 才算命中；同一个 PR 里还改了业务逻辑的，按下一步读。预筛清单有误就改上表，不绕过。

### 4. 读剩下的 PR，分档

读 PR 描述与 diff，对照我们现状回答三件事：Multica 这个 PR 解决什么、我们 Team 里对应哪一块（任务 / 评论 / 项目 / 小队 / 自动化 / Skills / 数字员工 / 通知 / 其他）、我们现在有没有同样的问题或缺口。

| 档 | 含义 |
|---|---|
| **A 要** | Multica 修的 bug 或边界，我们对应处也有 |
| **B 改写后要** | 功能有用，要接到 AWB 的用户体系、MCP 工具、执行节点 |
| **C 以后再说** | 有用但不急，或体量大 |
| **D 不要** | 与我们的形态冲突（运行时、云端、CLI、已有 ADR 明确不采用的） |

- **默认落 C。** 要升 A / B，必须写出「落在我们哪个模块、现在哪里缺」，写不出的留 C。
- **判「我们已有」前先查代码**：在本仓 `git grep` 它的关键行为，已有的记「已包含」，别当缺口。
- 已被 ADR-0024 / 0025 / 0026 明确偏离的点，直接引用那条 ADR，不重复评估。
- 行为以 Multica 为准，偏离要记 ADR（见 [`CONTEXT.md`](../../CONTEXT.md)）。读不清行为时按 CONTEXT.md 里的流程去 `.multica-upstream/` 源码查证，要文件路径 + 行号 + 关键代码。

子 agent 读 PR 时：默认 Sonnet，同时最多 4 个，prompt 写明不许再派子 agent；每个 agent 分一段 PR 区间，统一输出下面的行格式；提醒它 `grep` 是 ugrep、`rg` 在非交互 shell 里静默返回空，「搜不到」要换方式再验。

### 5. 出清单，交用户拍板

清单写进 `docs/plans/Multica上游跟进清单-<日期>.md`（在办方案，做完即删），每条一行：

```text
#PR号 | 日期 | 档 | 一句话：Multica 改了什么 | 我们对应哪块 | 用户能感知到什么 | 建议
```

清单顶部写范围（起止提交、PR 总数、各档条数）。写完停下，交用户逐档拍板，**A 档也一样**；「开始」「走起」只授权到出清单为止。

### 6. 拍板之后

拍板后的实现不在本手册范围，按 Team 新功能的常规流程走：先在 `acceptance/用例清单.md` 加行，再写用例，再改代码。提交说明写「参考 Multica #N」。和 Multica 不一致的地方追加到 ADR-0024（实现差异）/ 0025（界面）/ 0026（追加能力）。

最后回到本手册，更新「已跟进到」和「跟进历史」。

## 已知的坑

1. **不要拿 Multica 的行为当文档读。** 它的文档和代码有出入（ADR-0024 第 6 条就是一例），以代码为准。
2. **不引入 Multica 的代码和界面。** 要借的是行为与边界，不是实现。
3. **PR 标题会骗人。** 一个 PR 可能夹带多个功能，分档以 diff 为准。
4. **别和 Cindy 清单混。** 两个上游各自一份基线、一份清单；Multica 只对应 Team，不对应 Solo。
