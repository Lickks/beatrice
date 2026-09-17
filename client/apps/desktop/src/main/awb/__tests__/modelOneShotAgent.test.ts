/**
 * model_oneshot RPC 的 agent 参数映射。
 *
 * Server 按 agent 取该引擎的目录 / 辅助模型标记 / 凭证与 wire 协议。这里锁的是
 * 「什么该发、什么不该发」：平台托管的两个引擎必须原样发；其余（含 pi 与未知值）
 * 一律不发 —— 发一个 Server 不认识的 agent 只会换成参数校验错误，比保持既有行为更差。
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  rpc: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock('../fsBridge.js', () => ({
  getAwbClientOrThrow: () => ({ rpc: h.rpc }),
}));

import { awbModelOneShot, awbOneShotAgent } from '../modelOneShot.js';

beforeEach(() => {
  vi.clearAllMocks();
  h.rpc.mockResolvedValue({ text: '标题' });
});

describe('awbModelOneShot agent mapping', () => {
  it('passes each hosted engine through unchanged', async () => {
    await awbModelOneShot({ prompt: 'p', agentKind: 'codex' });
    expect(h.rpc.mock.calls[0]?.[1]).toMatchObject({ agent: 'codex' });

    h.rpc.mockClear();
    await awbModelOneShot({ prompt: 'p', agentKind: 'claude-code' });
    expect(h.rpc.mock.calls[0]?.[1]).toMatchObject({ agent: 'claude-code' });
  });

  it('omits the agent for engines the platform does not host', async () => {
    // pi 不是平台引擎；让它落到「没这个参数」= Server 按旧的 Claude 行为处理，
    // 而不是发一个必然被拒的值。
    await awbModelOneShot({ prompt: 'p', agentKind: 'pi' });
    const params = h.rpc.mock.calls[0]?.[1] ?? {};
    expect(params).not.toHaveProperty('agent');

    h.rpc.mockClear();
    await awbModelOneShot({ prompt: 'p' });
    expect(h.rpc.mock.calls[0]?.[1]).not.toHaveProperty('agent');
  });

  it('maps only the two hosted engines', () => {
    expect(awbOneShotAgent('codex')).toBe('codex');
    expect(awbOneShotAgent('claude-code')).toBe('claude-code');
    expect(awbOneShotAgent('pi')).toBeUndefined();
    expect(awbOneShotAgent(undefined)).toBeUndefined();
  });

  it('keeps the rest of the request shape intact', async () => {
    await awbModelOneShot({ prompt: 'p', agentKind: 'codex', maxTokens: 400, model: 'gpt-5.6-sol' });
    expect(h.rpc.mock.calls[0]?.[1]).toEqual({
      prompt: 'p',
      max_tokens: 400,
      model: 'gpt-5.6-sol',
      agent: 'codex',
    });
  });
});
