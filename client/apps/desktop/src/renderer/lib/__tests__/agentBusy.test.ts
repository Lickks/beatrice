import { describe, expect, it } from 'vitest';

import { computeAgentBusy, type AgentBusyInput } from '../agentBusy';

function input(patch: Partial<AgentBusyInput> = {}): AgentBusyInput {
  return {
    isStreaming: false,
    isRunning: false,
    hasPendingSteer: false,
    hasBackgroundWork: false,
    pendingQueueLength: 0,
    queuePaused: false,
    errorRetryText: null,
    ...patch,
  };
}

describe('computeAgentBusy', () => {
  it('空闲会话不忙', () => {
    expect(computeAgentBusy(input())).toBe(false);
  });

  it.each([
    ['流式输出中', { isStreaming: true }],
    ['供应商侧有一轮在跑', { isRunning: true }],
    ['插话等待 follow-up turn', { hasPendingSteer: true }],
    ['后台 wake 任务在跑', { hasBackgroundWork: true }],
  ])('%s 算忙', (_label, patch) => {
    expect(computeAgentBusy(input(patch))).toBe(true);
  });

  it('队列里有待发消息时算忙', () => {
    expect(computeAgentBusy(input({ pendingQueueLength: 1 }))).toBe(true);
  });

  it('队列被显式暂停时不算忙', () => {
    expect(computeAgentBusy(input({ pendingQueueLength: 1, queuePaused: true }))).toBe(false);
  });

  // 这条是本次修的:额度拒发等派发前失败会把消息放回队首等重试,队列此时冻住不派发。
  // 把它算成忙,输入框会显示停止键、界面像还在跑,而一个 token 都没在烧。
  it('队列停在重试入口后面时不算忙', () => {
    expect(
      computeAgentBusy(input({ pendingQueueLength: 1, errorRetryText: 'retry-token' })),
    ).toBe(false);
  });

  it('停等重试期间另一轮真在跑,仍然算忙', () => {
    expect(
      computeAgentBusy(
        input({ pendingQueueLength: 1, errorRetryText: 'retry-token', isRunning: true }),
      ),
    ).toBe(true);
  });
});
