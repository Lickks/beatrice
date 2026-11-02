/**
 * 用量上报 —— 锁的是「一轮里每个模型各报一条」「被限流打回要补报」和
 * 「session_id 必报:两引擎上报都必须带上绑定的 sess_*」。
 *
 * 这条链路一旦丢东西，用户是从统计页面反推出来的：子 agent 的模型在
 * 「按模型用量」里整个消失，或者总量比本地账少一截。两者都不会报错。
 * session_id 缺失同样静默:A2 之后服务端以 session_id 为唯一鉴权关联
 * (title 扫描已删),不带 sess_* 的记账整轮被拒。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildAwbCodexUsageReport } from '../../maker-ipc/codexUsageReporting.js';

const rpc = vi.fn();
// usage_bind 单独一个 spy:下面原有断言只关心 usage_report。
const bindRpc = vi.fn();
const logWarn = vi.hoisted(() => vi.fn());
const logInfo = vi.hoisted(() => vi.fn());
const readAwbSessionIdBinding = vi.hoisted(() => vi.fn());

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({
    rpc: (method: string, params: unknown) =>
      method === 'usage_bind' ? bindRpc(method, params) : rpc(method, params),
  }),
}));
vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ token: 't', baseUrl: 'http://node' }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: logInfo, warn: logWarn, error: vi.fn() }),
}));
// 绑定链路在 chatTransport(进程内 sessionMap → 本地 DB `awb:` 标记),mock 掉,
// 由每个用例给定「有没有绑定」。sessionMap 优先读法本身的行为(含 Codex 那一列
// 被 threadId 覆盖时仍能命中缓存)在 chatTransport 自己的
// __tests__/awbSessionBinding.test.ts 里锁,这里只锁上报入口的取值/降级顺序。
vi.mock('../chatTransport.js', () => ({
  readAwbSessionIdBinding: (...args: unknown[]) => readAwbSessionIdBinding(...args),
}));

const { bindAwbUsageSession, reportAwbTurnUsage } = await import('../usageReport.js');

// 上报入口在发 rpc 前有一次动态 import(绑定解析),单个 timer tick 排不干;
// 连排若干个 macrotask,把 fire-and-forget 链路真正冲刷完。
const flush = async () => {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('reportAwbTurnUsage', () => {
  beforeEach(() => {
    rpc.mockReset();
    rpc.mockResolvedValue({});
    bindRpc.mockReset();
    bindRpc.mockResolvedValue({ metered: true });
    logWarn.mockReset();
    logInfo.mockReset();
    readAwbSessionIdBinding.mockReset();
    readAwbSessionIdBinding.mockResolvedValue('sess_default');
  });

  /**
   * Server 的返回必须进日志。`recorded:false / reason:server_metered` 表示这一份不计
   * token、由节点读引擎调用记录入账 —— 线上就是这里在节点没记上时给出「一切正常」的
   * 假象：日志一片 `usage_report ok`，账却两头都没落，用户只能靠额度不动反推。
   */
  it('把 Server 的 recorded/reason 记进日志', async () => {
    rpc.mockResolvedValue({ recorded: false, reason: 'server_metered' });
    reportAwbTurnUsage({ desktopSessionId: 's1', inputTokens: 10, model: 'claude-opus-5' });
    await flush();
    expect(logInfo).toHaveBeenCalledWith(
      'awb usage_report ok',
      expect.objectContaining({ recorded: false, reason: 'server_metered' }),
    );
  });

  it('真记了一笔时日志里 recorded 为 true', async () => {
    rpc.mockResolvedValue({ recorded: true, turn_id: 'turn_1' });
    reportAwbTurnUsage({ desktopSessionId: 's1', inputTokens: 10, model: 'claude-opus-5' });
    await flush();
    expect(logInfo).toHaveBeenCalledWith(
      'awb usage_report ok',
      expect.objectContaining({ recorded: true }),
    );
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

  // A2 冻结决策:两引擎显式上报 sess_*,Server 以 session_id 为唯一鉴权关联。
  // 上报入口从绑定链路解析 desktopSessionId → sess_* 并放进 session_id。
  describe('session_id 必报(绑定链路)', () => {
    it('payload 带了 awbSessionId 就原样放进 session_id', async () => {
      reportAwbTurnUsage({
        desktopSessionId: 's1',
        awbSessionId: 'sess_direct',
        inputTokens: 10,
        outputTokens: 1,
        model: 'claude-opus-5',
      });
      await flush();

      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0][1].session_id).toBe('sess_direct');
    });

    it('payload 缺 awbSessionId 时从绑定链路解析并放进 session_id', async () => {
      readAwbSessionIdBinding.mockResolvedValue('sess_bound');
      reportAwbTurnUsage({
        desktopSessionId: 's1',
        inputTokens: 10,
        outputTokens: 1,
        model: 'claude-opus-5',
      });
      await flush();

      expect(readAwbSessionIdBinding).toHaveBeenCalledWith('s1', { live: null });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0][1].session_id).toBe('sess_bound');
    });

    it('payload 里的非法 awbSessionId(非 sess_ 前缀)不算数,仍走绑定链路', async () => {
      readAwbSessionIdBinding.mockResolvedValue('sess_bound');
      reportAwbTurnUsage({
        desktopSessionId: 's1',
        awbSessionId: 'awb:not-a-server-session',
        inputTokens: 10,
        model: 'claude-opus-5',
      });
      await flush();

      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0][1].session_id).toBe('sess_bound');
    });

    it('拿不到绑定时 warn 指明缺 sess 绑定,但本轮仍上报(session_id 为空)', async () => {
      readAwbSessionIdBinding.mockResolvedValue(null);
      reportAwbTurnUsage({
        desktopSessionId: 's1',
        inputTokens: 10,
        model: 'claude-opus-5',
      });
      await flush();

      // 记账本体不丢 —— Server 对空的 session_id 拒掉并留痕,桌面侧必须可查。
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0][1].session_id).toBeUndefined();
      expect(logWarn).toHaveBeenCalledTimes(1);
      expect(String(logWarn.mock.calls[0][0])).toMatch(/sess/);
      expect(logWarn.mock.calls[0][1]).toMatchObject({ desktopSessionId: 's1' });
    });

    it('Codex 路径同样携带绑定解析出的 session_id(与 Claude 同一入口)', async () => {
      // 与 register.ts 的 codex done 分支同构:buildAwbCodexUsageReport 不带
      // awbSessionId,由 reportAwbTurnUsage 入口统一从绑定链路解析。
      readAwbSessionIdBinding.mockResolvedValue('sess_codex');
      const report = buildAwbCodexUsageReport({
        isContinuationBoundary: false,
        usage: { promptTokens: 100, completionTokens: 40, reasoningTokens: 10, cachedTokens: 5 },
        sessionId: 's1',
        workDir: 'awb://demo',
        remoteHostId: 'awb',
        sdkSessionId: null,
      });
      expect(report).not.toBeNull();
      reportAwbTurnUsage({
        ...report!,
        model: 'gpt-5-codex',
        turnGroup: 'tg-1',
      });
      await flush();

      expect(readAwbSessionIdBinding).toHaveBeenCalledWith('s1', { live: null });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0][1].session_id).toBe('sess_codex');
    });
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
    // 没东西可报的轮次不碰绑定链路,也不制造 warn 噪声。
    expect(readAwbSessionIdBinding).not.toHaveBeenCalled();
    expect(logWarn).not.toHaveBeenCalled();
  });

  describe('usage_bind 登记', () => {
    it('上报前先等登记完成,两个调用按这个顺序发', async () => {
      const order: string[] = [];
      bindRpc.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        order.push('bind');
        return { metered: true };
      });
      rpc.mockImplementation(async () => {
        order.push('report');
        return {};
      });
      reportAwbTurnUsage({
        desktopSessionId: 's-order',
        awbSessionId: 'sess_order',
        sdkSessionId: '11111111-2222-3333-4444-555555555555',
        inputTokens: 5,
        model: 'claude-opus-5',
      });
      await flush();
      expect(order).toEqual(['bind', 'report']);
      expect(bindRpc.mock.calls[0][1]).toEqual({
        session_id: 'sess_order',
        engine_session_id: '11111111-2222-3333-4444-555555555555',
      });
    });

    it('同一对只登记一次;占位号不登记', async () => {
      readAwbSessionIdBinding.mockResolvedValue('sess_once');
      bindAwbUsageSession('s-once', 'thread-abc');
      await flush();
      bindAwbUsageSession('s-once', 'thread-abc');
      bindAwbUsageSession('s-once', '<pending>');
      bindAwbUsageSession('s-once', 'awb:sess_once');
      await flush();
      expect(bindRpc).toHaveBeenCalledTimes(1);
      expect(bindRpc.mock.calls[0][1]).toEqual({ session_id: 'sess_once', engine_session_id: 'thread-abc' });
    });

    it('登记失败不挡上报,上报照旧发出', async () => {
      bindRpc.mockRejectedValue(Object.assign(new Error('boom'), { code: 'internal' }));
      reportAwbTurnUsage({
        desktopSessionId: 's-fail',
        awbSessionId: 'sess_fail',
        sdkSessionId: '99999999-2222-3333-4444-555555555555',
        inputTokens: 5,
        model: 'claude-opus-5',
      });
      await flush();
      expect(rpc).toHaveBeenCalledTimes(1);
    });
  });
});
