import { describe, expect, it, vi } from 'vitest';

import {
  applySideChatForkOrigin,
  resolveForkAnchorUuid,
  shouldForkFromHostSession,
  withSideChatForkOrigin,
} from '../sideChatForkOrigin';

describe('shouldForkFromHostSession', () => {
  it('辅助对话首启：认', () => {
    expect(
      shouldForkFromHostSession({ source: 'side-chat', parentSessionId: 'host-1', sdkSessionId: null }),
    ).toBe(true);
  });

  it('已经有自己的转录：不再分叉', () => {
    // 这条是关键：首轮之后再分叉一次，等于把辅助对话自己聊出来的内容整段丢掉。
    expect(
      shouldForkFromHostSession({
        source: 'side-chat',
        parentSessionId: 'host-1',
        sdkSessionId: 'sdk-of-its-own',
      }),
    ).toBe(false);
  });

  it('AWB 绑定串 awb:<id> 不算「已有转录」，仍要分叉', () => {
    // AWB 会话打开/attach 时会把 sdk_session_id 写成绑定串 awb:<serverSessionId>,
    // 它不是真转录。用裸 !sdkSessionId 判会把每个 AWB 辅助对话当成「已分叉过」,
    // 分叉永不发生 —— 实测表现就是辅助对话拿不到宿主上下文(2026-09-15 实报)。
    expect(
      shouldForkFromHostSession({
        source: 'side-chat',
        parentSessionId: 'host-1',
        sdkSessionId: 'awb:sess_5e438bf911d5465d',
      }),
    ).toBe(true);
  });

  it('其它占位串也不当转录（resume_/usage:/sess:/pending/new）', () => {
    for (const placeholder of [
      'resume_pending',
      'usage:tokens',
      'sess_deadbeef',
      '<pending>',
      'pending',
      'new',
    ]) {
      expect(
        shouldForkFromHostSession({
          source: 'side-chat',
          parentSessionId: 'host-1',
          sdkSessionId: placeholder,
        }),
        `placeholder ${placeholder} must not count as a real transcript`,
      ).toBe(true);
    }
  });

  it('普通任务不继承别人的上下文', () => {
    expect(
      shouldForkFromHostSession({ source: 'desktop', parentSessionId: 'host-1', sdkSessionId: null }),
    ).toBe(false);
  });

  it('普通任务显式带分叉点（消息旁分叉按钮建出的新任务）：认', () => {
    expect(
      shouldForkFromHostSession({
        parentSessionId: 'host-1',
        sdkSessionId: null,
        forkedAtMessageId: 'm3',
      }),
    ).toBe(true);
  });

  it('带分叉点的普通任务已有自己的转录：不再分叉', () => {
    expect(
      shouldForkFromHostSession({
        parentSessionId: 'host-1',
        sdkSessionId: 'sdk-of-its-own',
        forkedAtMessageId: 'm3',
      }),
    ).toBe(false);
  });

  it('没有宿主可挂：不分叉', () => {
    expect(
      shouldForkFromHostSession({ source: 'side-chat', parentSessionId: null, sdkSessionId: null }),
    ).toBe(false);
    expect(
      shouldForkFromHostSession({ source: 'side-chat', parentSessionId: '', sdkSessionId: null }),
    ).toBe(false);
  });
});

describe('withSideChatForkOrigin', () => {
  it('保留原有条目', () => {
    expect(withSideChatForkOrigin({ orcaRole: 'lead' }, 'host-sdk')).toEqual({
      orcaRole: 'lead',
      forkFromSdkSessionId: 'host-sdk',
    });
  });
});

describe('applySideChatForkOrigin', () => {
  const row = { source: 'side-chat', parentSessionId: 'host-1', sdkSessionId: null };

  it('普通分叉任务（无 source、带分叉点）：同样写进 createOpts', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(
      { parentSessionId: 'host-1', sdkSessionId: null, forkedAtMessageId: 'm3' },
      co,
      {
        resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
        loadHostMessages: async () => [
          { clientId: 'm1', role: 'user' },
          { clientId: 'm2', role: 'assistant', uuid: 'u2' },
          { clientId: 'm3', role: 'user' },
        ],
      },
    );

    expect(co.vendorOptions).toEqual({
      forkFromSdkSessionId: 'host-sdk-id',
      resumeSessionAt: 'u2',
    });
  });

  it('宿主有转录：写进 createOpts', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, { resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }) });

    expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'host-sdk-id' });
  });

  it('宿主从没跑过：什么都不做，辅助对话以空白会话起', async () => {
    // 拿一个不存在的 resume id 去 spawn 只会让 SDK 报 "No conversation found"。
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, { resolveHostResumeId: async () => undefined });

    expect(co.vendorOptions).toBeUndefined();
  });

  it('不该分叉时连宿主都不去查', async () => {
    const resolveHostResumeId = vi.fn(async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }));
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin({ ...row, sdkSessionId: 'own-sdk' }, co, {
      resolveHostResumeId,
    });

    expect(resolveHostResumeId).not.toHaveBeenCalled();
    expect(co.vendorOptions).toBeUndefined();
  });

  it('指定了分叉点：连锚点一起写进去', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin({ ...row, forkedAtMessageId: 'm3' }, co, {
      resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
      loadHostMessages: async () => [
        { clientId: 'm1', role: 'user' },
        { clientId: 'm2', role: 'assistant', uuid: 'u2' },
        { clientId: 'm3', role: 'user' },
      ],
    });

    expect(co.vendorOptions).toEqual({
      forkFromSdkSessionId: 'host-sdk-id',
      resumeSessionAt: 'u2',
    });
  });

  it('锚点定不出来：退回从最新处分叉，上下文本身不丢', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin({ ...row, forkedAtMessageId: 'm1' }, co, {
      resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
      loadHostMessages: async () => [{ clientId: 'm1', role: 'user' }],
    });

    expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'host-sdk-id' });
  });

  it('没有分叉点时不去读宿主消息', async () => {
    const loadHostMessages = vi.fn(async () => []);
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, {
      resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
      loadHostMessages,
    });

    expect(loadHostMessages).not.toHaveBeenCalled();
  });

  describe('Codex 宿主：走 tail-turn 锚点，不是 uuid 锚点', () => {
    const codexRow = { ...row, agentKind: 'codex' };

    it('写 forkFromSdkSessionId + forkTailTurnsToDrop，不写 resumeSessionAt', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      await applySideChatForkOrigin({ ...codexRow, forkedAtMessageId: 'm3' }, co, {
        resolveHostResumeId: async () => ({ resumeId: 'host-thread-id', agentKind: 'codex' }),
        // Codex 不该走 uuid 锚点这条路。
        loadHostMessages: async () => {
          throw new Error('codex 分支不应读宿主消息算 uuid 锚点');
        },
        resolveCodexForkTailTurns: async (hostSessionId, clientId) => {
          expect(hostSessionId).toBe('host-1');
          expect(clientId).toBe('m3');
          return 2;
        },
      });

      expect(co.vendorOptions).toEqual({
        forkFromSdkSessionId: 'host-thread-id',
        forkTailTurnsToDrop: 2,
      });
    });

    it('没指定分叉点（从最新处）：只带 forkFrom，不带 turn 数', async () => {
      const resolveCodexForkTailTurns = vi.fn(async () => 5);
      const co: { vendorOptions?: Record<string, unknown> } = {};
      await applySideChatForkOrigin(codexRow, co, {
        resolveHostResumeId: async () => ({ resumeId: 'host-thread-id', agentKind: 'codex' }),
        resolveCodexForkTailTurns,
      });

      expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'host-thread-id' });
      expect(resolveCodexForkTailTurns).not.toHaveBeenCalled();
    });

    it('宿主没跑过：什么都不做', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      await applySideChatForkOrigin({ ...codexRow, forkedAtMessageId: 'm3' }, co, {
        resolveHostResumeId: async () => undefined,
        resolveCodexForkTailTurns: async () => 1,
      });

      expect(co.vendorOptions).toBeUndefined();
    });
  });

  describe('辅助对话换过引擎：不分叉', () => {
    // 2026-11-02 实报：辅助对话从 Claude 切到 Codex 后发第一条消息，宿主的 Claude
    // uuid 被当成 threadId 交给 `thread/fork`，节点上没这条 rollout →
    // LAZY_CREATE_FAILED: codex app-server thread/fork error -32600: no rollout found。
    // 切换事务已经生成交接文本，此时再分叉还会把同一段上下文叠一遍。
    it('Claude 宿主 + Codex 辅助对话：不写 vendorOptions，也不去算 tail-turn', async () => {
      const resolveCodexForkTailTurns = vi.fn(async () => 2);
      const loadHostMessages = vi.fn(async () => []);
      const co: { vendorOptions?: Record<string, unknown> } = {};
      const outcome = await applySideChatForkOrigin(
        { ...row, agentKind: 'codex', forkedAtMessageId: 'm3' },
        co,
        {
          resolveHostResumeId: async () => ({ resumeId: 'claude-uuid', agentKind: 'cc' }),
          loadHostMessages,
          resolveCodexForkTailTurns,
        },
      );

      expect(co.vendorOptions).toBeUndefined();
      expect(resolveCodexForkTailTurns).not.toHaveBeenCalled();
      expect(loadHostMessages).not.toHaveBeenCalled();
      expect(outcome).toEqual({ skipped: 'engine-mismatch', hostAgentKind: 'cc' });
    });

    it('Codex 宿主 + Claude 辅助对话：同理不分叉（反向同一个病）', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      const outcome = await applySideChatForkOrigin(row, co, {
        resolveHostResumeId: async () => ({ resumeId: 'codex-thread-id', agentKind: 'codex' }),
        loadHostMessages: async () => [{ clientId: 'm3', role: 'user' }],
      });

      expect(co.vendorOptions).toBeUndefined();
      expect(outcome).toEqual({ skipped: 'engine-mismatch', hostAgentKind: 'codex' });
    });

    it('引擎一致时照常分叉', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      const outcome = await applySideChatForkOrigin(row, co, {
        resolveHostResumeId: async () => ({ resumeId: 'claude-uuid', agentKind: 'cc' }),
      });

      expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'claude-uuid' });
      expect(outcome).toEqual({ forkFrom: 'claude-uuid' });
    });
  });
});

describe('resolveForkAnchorUuid', () => {
  const transcript = [
    { clientId: 'u1', role: 'user' },
    { clientId: 'a1', role: 'assistant', uuid: 'uuid-a1' },
    { clientId: 'u2', role: 'user' },
    { clientId: 'a2', role: 'assistant', uuid: 'uuid-a2' },
    { clientId: 'u3', role: 'user' },
  ];

  it('在提问上分叉：锚点是它之前那条回复（上下文不含该提问）', () => {
    expect(resolveForkAnchorUuid(transcript, 'u3')).toBe('uuid-a2');
    expect(resolveForkAnchorUuid(transcript, 'u2')).toBe('uuid-a1');
  });

  it('在回复上分叉：锚点就是它自己（上下文含这一轮）', () => {
    expect(resolveForkAnchorUuid(transcript, 'a1')).toBe('uuid-a1');
  });

  it('第一条提问之前没有回复：没有锚点', () => {
    expect(resolveForkAnchorUuid(transcript, 'u1')).toBeUndefined();
  });

  it('中间的回复没进转录时继续往前找', () => {
    const withGap = [
      { clientId: 'a0', role: 'assistant', uuid: 'uuid-a0' },
      { clientId: 'a1', role: 'assistant', uuid: null },
      { clientId: 'u2', role: 'user' },
    ];
    expect(resolveForkAnchorUuid(withGap, 'u2')).toBe('uuid-a0');
  });

  it('找不到那条消息：没有锚点', () => {
    expect(resolveForkAnchorUuid(transcript, 'nope')).toBeUndefined();
  });
});
