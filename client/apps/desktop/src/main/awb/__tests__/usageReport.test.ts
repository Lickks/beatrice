/**
 * 用量上报 —— 锁的是「一轮里每个模型各报一条」和「被限流打回要补报」。
 *
 * 这条链路一旦丢东西，用户是从统计页面反推出来的：子 agent 的模型在
 * 「按模型用量」里整个消失，或者总量比本地账少一截。两者都不会报错。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc }),
}));
vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ token: 't', baseUrl: 'http://node' }),
}));

const { reportAwbTurnUsage } = await import('../usageReport.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('reportAwbTurnUsage', () => {
  beforeEach(() => {
    rpc.mockReset();
    rpc.mockResolvedValue({});
  });

  it('每条模型行各带自己的 token 和同一个 turn_group', async () => {
    const turnGroup = 'turn-1';
    reportAwbTurnUsage({
      desktopSessionId: 's1',
      inputTokens: 10,
      outputTokens: 1,
      model: 'claude-opus-5',
      turnGroup,
      totalCostUsd: 0.5,
    });
    reportAwbTurnUsage({
      desktopSessionId: 's1',
      inputTokens: 200,
      outputTokens: 20,
      model: 'claude-opus-4-6',
      turnGroup,
      totalCostUsd: null,
    });
    await flush();

    expect(rpc).toHaveBeenCalledTimes(2);
    const [first, second] = rpc.mock.calls.map((c) => c[1]);
    expect(first.model).toBe('claude-opus-5');
    expect(second.model).toBe('claude-opus-4-6');
    expect(second.usage.input_tokens).toBe(200);
    // 同轮共用一个标记，Server 才能把这两条算作一轮。
    expect(first.turn_group).toBe(turnGroup);
    expect(second.turn_group).toBe(turnGroup);
    // 费用只挂第一条，避免整轮费用被重复计。
    expect(first.total_cost_usd).toBe(0.5);
    expect(second.total_cost_usd).toBeUndefined();
  });

  it('被限流打回后补报一次', async () => {
    vi.useFakeTimers();
    rpc.mockRejectedValueOnce(new Error('rate limit exceeded')).mockResolvedValue({});
    reportAwbTurnUsage({ desktopSessionId: 's1', inputTokens: 5, model: 'claude-opus-5' });
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();

    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('全零且没有费用的轮次不上报', async () => {
    reportAwbTurnUsage({ desktopSessionId: 's1', model: 'claude-opus-5' });
    await flush();
    expect(rpc).not.toHaveBeenCalled();
  });
});
