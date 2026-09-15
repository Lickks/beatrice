/**
 * Codex 侧边对话首启的「从宿主分叉」决策。
 *
 * 对标 Claude 的 `side-chat-fork.ts`，但两条引擎的分叉原语不同：
 *   - Claude：SDK forkSession + resumeSessionAt（按 message uuid 截断）；
 *   - Codex：协议无 message uuid，等价做法是 thread/fork 宿主线程后按
 *     「丢弃尾部 N 个完整 turn」rollback（tailTurnsToDrop）。
 *
 * 与 Claude 共享同一条不变量：**要么真分叉、要么不动**。侧边对话若 resume 了宿主
 * 线程却没成功 fork，它的消息会直接写进主任务转录 —— 不可逆。所以这里只产出
 * 「要不要分叉、分叉哪一个、裁多少个 turn」，真正的执行由调用方在失败时直接抛错，
 * 绝不退回「resume 宿主」。
 */

export interface CodexSideChatForkInput {
  /** 本会话自己的 thread id。有值 = 首轮已跑过，分叉早已完成。 */
  ownSdkSessionId?: string | null;
  /** 宿主任务的 thread id（vendorOptions.forkFromSdkSessionId）。 */
  vendorForkFrom?: unknown;
  /** 要丢弃的尾部完整 turn 数（vendorOptions.forkTailTurnsToDrop）。 */
  vendorForkTailTurnsToDrop?: unknown;
}

export interface CodexSideChatForkDecision {
  /** 非空 = 本次要从这个宿主线程分叉出新的 thread。 */
  forkFrom?: string;
  /** forkFrom 非空时有效：新 thread 要 rollback 掉的尾部 turn 数。 */
  tailTurnsToDrop: number;
}

function normalizeTurns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function resolveCodexSideChatFork(input: CodexSideChatForkInput): CodexSideChatForkDecision {
  if (input.ownSdkSessionId) return { tailTurnsToDrop: 0 };
  const forkFrom =
    typeof input.vendorForkFrom === 'string' && input.vendorForkFrom.length > 0
      ? input.vendorForkFrom
      : undefined;
  if (!forkFrom) return { tailTurnsToDrop: 0 };
  return { forkFrom, tailTurnsToDrop: normalizeTurns(input.vendorForkTailTurnsToDrop) };
}
