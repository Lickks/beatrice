# task/cindy-abc 接入状态（进行中，未合回 Beatrice）

分支：`task/cindy-abc`（worktree `.task-worktrees/cindy-abc`），163 个提交，工作区干净。
来源：Cindy 上游 `9e244c9ad..4f9027921d` 的 A+B+C 三档 211 条（清单见 `docs/plans/Cindy上游接入清单-2026-11-06.md`）。

## 已完成

- 4 条并行线全部收口：落地 88 条，判 skip 59 条（缺前置 / 结构分叉，原因在各自 `resolve.log`）
- 落点闸门 `scripts/upstream_gate.py diff Beatrice..task/cindy-abc`：干净（只剩预期 WARN）
- maker-core typecheck：与 Beatrice 基线零新增错误
- maker-shared 单测：1298 全绿
- maker-scheduler 单测：258/261（3 条对应未接前置：resume approved 守卫、rename 并发调度）
- sessionsStoreAccountBoundary：26 全绿
- 24 个 CRLF 文件归一为 LF

## 未完成（下一轮）

1. `agent-input-coordinator.test.ts` 7 条失败（Beatrice 版测试 + 新源码行为不一致）：
   - scheduler 准备阶段被拒后的 rewind 3 条（cancel-result / cancel-throw / mode-throw）
   - 人工 retryLastError 不打 autoResume、续跑失败后 Retry 清隐藏标记 2 条
   - 外部会话链接降级、队列头恢复顺序 2 条
   下一步：按 `active.persisted` / `persistedFailure` 的写入点定位，属某条 pick 解冲突时改坏了流程
2. maker-scheduler 3 条（同上，需补齐 approved resume 的 CAS 守卫）
3. 之后：并入 `origin/Beatrice`（比本地多 2 个提交）→ 全量验证 → ff-only 合回 → 更新手册基线与清单

## 注意

- 4 个并行 worktree `cindy-abc-p1..p4` 保留未删
- 上游 `shared/forwardedRequest` 等模块本仓没有，相关上游测试不能整份取
