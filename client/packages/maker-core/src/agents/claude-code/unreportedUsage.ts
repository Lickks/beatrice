import type { UnreportedModelUsage } from '../../types/events.js';

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 一个 Query 里「上一个已转发 result 之后」的每次模型调用。
 *
 * 记账只认 result 上的子进程累计用量;Query 在下一个 result 之前被关掉(用户 Stop、
 * 取消续跑、rewind、流崩溃、远端断开),这段调用就再也报不出去。主线和后台子 agent
 * 的 assistant 消息都经 SDK 流到达(子 agent 走 agent_progress 转发,带完整 message),
 * 同一次调用按内容块拆成多条、共用 message.id,usage 以最后一条为准。
 */
export class UnreportedCallLedger {
  private readonly calls = new Map<string, UnreportedModelUsage>();

  note(raw: unknown): void {
    if ((raw as { type?: unknown } | null)?.type !== 'assistant') return;
    const message = (raw as { message?: unknown }).message as
      | { id?: unknown; model?: unknown; usage?: Record<string, unknown> | null }
      | undefined;
    if (typeof message?.id !== 'string' || !message.usage || typeof message.usage !== 'object') return;
    const usage = message.usage;
    this.calls.set(message.id, {
      model: typeof message.model === 'string' && message.model ? message.model : null,
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      cacheReadTokens: count(usage.cache_read_input_tokens),
      cacheCreateTokens: count(usage.cache_creation_input_tokens),
    });
  }

  /** 一个 result 已转发:它的累计值覆盖了此前所有调用。 */
  clear(): void {
    this.calls.clear();
  }

  /** 按模型归并后取走;全 0 的调用不出行。 */
  take(): UnreportedModelUsage[] {
    const byModel = new Map<string | null, UnreportedModelUsage>();
    for (const call of this.calls.values()) {
      const row = byModel.get(call.model) ?? {
        model: call.model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      };
      row.inputTokens += call.inputTokens;
      row.outputTokens += call.outputTokens;
      row.cacheReadTokens += call.cacheReadTokens;
      row.cacheCreateTokens += call.cacheCreateTokens;
      byModel.set(call.model, row);
    }
    this.calls.clear();
    return [...byModel.values()].filter(
      (row) => row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens > 0,
    );
  }
}
