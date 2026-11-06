# task/cindy-abc 接入状态（进行中，未合回 Beatrice）

分支：`task/cindy-abc`（worktree `.task-worktrees/cindy-abc`），165 个提交，工作区干净。
来源：Cindy 上游 `9e244c9ad..4f9027921d` 的 A+B+C 三档 211 条（清单见 `docs/plans/Cindy上游接入清单-2026-11-06.md`）。

## 已完成

- 4 条并行线收口：落地 88 条，判 skip 59 条（缺前置 / 结构分叉，原因见各自 `resolve.log`）
- 落点闸门 `scripts/upstream_gate.py diff Beatrice..task/cindy-abc`：干净（只剩预期 WARN）
- maker-core typecheck：与 Beatrice 基线零新增错误
- maker-shared：1298 全绿
- maker-scheduler：261 全绿（补了 approve 快照守卫 `assertScheduleMutationGuard`）
- 桌面 `agent-input-coordinator`：342 全绿（测试对齐新行为：`{discard:true}`、`resolveSessionReferences` 第二参、继续队列头不写 userSendAt）
- 桌面 `sessionsStoreAccountBoundary`：26 全绿
- 24 个 CRLF 文件归一 LF

## 未完成（下一轮）

maker-core 单测 16 条失败，其中 **7 条是本轮新增**（基线 9 条都是环境/既有）：
- `src/agents/codex/index.test.ts` rewind ×3（codex rewind 行为被改动，测试仍是旧期望）
- `src/agents/shared/auto-review-decision.test.ts` ×4（该测试此前从上游版回退到了 Beatrice 版，和新源码不一致）
基线已有的 9 条：`plan-mode.test.ts` SSH 图片 1 条 + `scope-resolver.git-integration.test.ts` 8 条（Windows 环境相关）。

修法方向：把这两个测试文件按新源码行为对齐（上游版引用了本仓没有的
`AUTO_REVIEW_DELEGATED_CONTINUATION` / `MAIN_OWNED_SEND_CONTEXT` 等导出，不能整份取）。

## 之后

并入 `origin/Beatrice`（比本地多 2 个提交）→ 全量验证 → ff-only 合回 → 更新手册基线与清单。
4 个并行 worktree `cindy-abc-p1..p4` 保留未删。
