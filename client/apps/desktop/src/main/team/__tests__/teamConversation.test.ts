import { describe, expect, it, vi } from 'vitest';
import { createTeamEngineAdapter } from '@cindy/maker-core';
import type { AgentEvent, TeamEngineAdapter } from '@cindy/maker-core';
import { parseTeamConversationReplayInput, TeamConversationReplayService, type TeamRawConversationEvent, type TeamRawConversationPage } from '../teamConversation';

const at = '2026-10-30T12:00:00.000Z';
function raw(seq: number, event: Record<string, unknown> = { type: 'sdk' }, overrides: Partial<TeamRawConversationEvent> = {}): TeamRawConversationEvent {
  return { chat_id: 'chat', run_id: 'run', engine: 'claude', seq, run_seq: seq, generation: 'g1', direction: 'inbound', event, created_at: at, ...overrides };
}
function page(events: TeamRawConversationEvent[], high = events.at(-1)?.seq ?? 0, generation = 'g1'): TeamRawConversationPage {
  return { events, next_cursor: events.at(-1)?.seq ?? 0, high_watermark: high, generation, revision: 1 };
}
function harness(pages: TeamRawConversationPage[], translate: (event: Record<string, unknown>) => AgentEvent[] = () => []) {
  const adapter: TeamEngineAdapter = {
    start: vi.fn(() => []), accept: vi.fn(input => translate(input.event as Record<string, unknown>)),
    finish: vi.fn(() => [{ type: 'done', data: {} }]), reset: vi.fn(), dispose: vi.fn(),
  };
  let scope = 'account';
  const fetchPage = vi.fn(async (_chatId: string, _afterSeq: number) => { const next = pages.shift(); if (!next) throw new Error('No page'); return next; });
  const service = new TeamConversationReplayService({ createAdapter: () => adapter, fetchPage, getScope: () => scope });
  return { service, adapter, fetchPage, setScope: (value: string) => { scope = value; } };
}

describe('Team replay boundary', () => {
  it('只接收聊天和非负安全整数游标，拒绝 SDK 注入和非法 id', () => {
    expect(parseTeamConversationReplayInput({ chatId: 'a-b_1', afterSeq: 0, reset: true })).toEqual({ chatId: 'a-b_1', afterSeq: 0, reset: true });
    for (const input of [{ chatId: '../a' }, { chatId: 'a', event: {} }, { chatId: 'a', afterSeq: -1 },
      { chatId: 'a', afterSeq: 1.2 }, { chatId: 'a', reset: 'yes' }, { chatId: 'a', afterSeq: Number.MAX_SAFE_INTEGER + 1 }]) {
      expect(() => parseTeamConversationReplayInput(input)).toThrow();
    }
  });

  it('从0分页重建固定高水位，并拦截真实生命周期', async () => {
    const h = harness([page([raw(1, { type: 'team_run_started', model: 'model', context_window: 200000, fresh_execution: false })], 3),
      page([raw(2), raw(3, { type: 'team_run_finished', status: 'completed' }), raw(4)], 4)]);
    const result = await h.service.replay({ chatId: 'chat', reset: true });
    expect(result).toMatchObject({ reset: true, next_cursor: 3, high_watermark: 3, generation: 'g1', revision: 1 });
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 1]]);
    expect(h.adapter.start).toHaveBeenCalledWith({ run_id: 'run', generation: 'g1', engine: 'claude', model: 'model', contextWindow: 200000, freshExecution: false });
    expect(h.adapter.accept).toHaveBeenCalledTimes(1);
    expect(h.adapter.finish).toHaveBeenCalledWith({ run_id: 'run', generation: 'g1', status: 'completed' });
    expect(result.events[0].createdAt).toBe(Date.parse(at));
  });

  it('多窗口同时reset只转换一次，同seq多个UI事件完整返回', async () => {
    const h = harness([page([raw(1)]), { ...page([]), next_cursor: 1, high_watermark: 1 }],
      () => [{ type: 'text', data: { text: 'hello', isFinal: false } }, { type: 'text', data: { text: 'hello', isFinal: true } }]);
    const [a, b] = await Promise.all([h.service.replay({ chatId: 'chat', reset: true }), h.service.replay({ chatId: 'chat', reset: true })]);
    expect(h.adapter.accept).toHaveBeenCalledTimes(1);
    expect(a.events).toHaveLength(2);
    expect(b.events).toEqual(a.events);
    expect(a.events[0].persistId).toBe(a.events[1].persistId);
    expect(b.reset).toBe(true);
  });

  it('合并summary/full并保留稳定resultId，full后到summary不覆盖完整内容', async () => {
    const full = 'complete '.repeat(2000);
    const h = harness([page([raw(1), raw(2), raw(3)]), page([raw(4)], 4)],
      () => vi.mocked(h.adapter.accept).mock.calls.length === 1 ? [{ type: 'tool_result', data: { toolUseIds: ['tool'], summary: 'summary' } }] :
        vi.mocked(h.adapter.accept).mock.calls.length === 2 ? [{ type: 'tool_result_full', data: { toolUseId: 'tool', fullText: full } }] :
        [{ type: 'tool_result', data: { toolUseIds: ['tool'], summary: 'late summary' } }]);
    const snapshot = await h.service.replay({ chatId: 'chat' });
    expect(new Set(snapshot.events.map(event => event.persistId)).size).toBe(1);
    expect(snapshot.events.map(event => event.resolvedContent)).toEqual(['summary', full, full]);
    const delta = await h.service.replay({ chatId: 'chat', afterSeq: 3 });
    expect(delta.reset).toBeUndefined();
    expect(delta.events).toHaveLength(1);
    expect(delta.events[0].resolvedContent).toBe(full);
    expect(delta.events[0].persistId).toBe(snapshot.events[0].persistId);
  });

  it('raw缺口从0重放并显式reset，不从任意delta重启adapter', async () => {
    const h = harness([page([raw(1)]), page([raw(3)], 3), page([raw(1), raw(2), raw(3)], 3)],
      () => [{ type: 'text', data: { text: 'x', isFinal: false } }]);
    await h.service.replay({ chatId: 'chat' });
    const result = await h.service.replay({ chatId: 'chat', afterSeq: 1 });
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 1], ['chat', 0]]);
    expect(result.reset).toBe(true);
    expect(result.events).toHaveLength(3);
    expect(h.adapter.start).toHaveBeenCalledTimes(2);
  });

  it('generation变化重建，但保留历史各run原始generation', async () => {
    const g2 = raw(2, {}, { run_id: 'run2', run_seq: 1, generation: 'g2' });
    const h = harness([page([raw(1)]), page([g2], 2, 'g2'), page([raw(1), g2], 2, 'g2')]);
    await h.service.replay({ chatId: 'chat' });
    const result = await h.service.replay({ chatId: 'chat', afterSeq: 1 });
    expect(result).toMatchObject({ reset: true, generation: 'g2', next_cursor: 2 });
    expect(h.adapter.start).toHaveBeenLastCalledWith({ run_id: 'run2', generation: 'g2', engine: 'claude' });
  });

  it('坏页不返回半份投影，失败重试从0开始', async () => {
    const h = harness([page([raw(2)], 2), page([raw(1), raw(2)], 2)]);
    await expect(h.service.replay({ chatId: 'chat' })).rejects.toThrow('incomplete run');
    expect((await h.service.replay({ chatId: 'chat' })).next_cursor).toBe(2);
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 0]]);
  });

  it('账号切换期间的在途旧响应不能回到窗口', async () => {
    const h = harness([page([raw(1)])]);
    h.fetchPage.mockImplementationOnce(async () => { h.setScope('other'); return page([raw(1)]); });
    await expect(h.service.replay({ chatId: 'chat' })).rejects.toThrow('account changed');
    await h.service.replay({ chatId: 'chat' });
    expect(h.adapter.dispose).toHaveBeenCalledTimes(1);
  });

  it('显式投影存量历史，不把legacy喂进SDK adapter', async () => {
    const h = harness([page([
      raw(1, { type: 'team_history_message', message: { role: 'user', type: 'text', content: 'user' } }),
      raw(2, { type: 'team_history_message', message: { type: 'text', content: 'answer' } }),
      raw(3, { type: 'team_history_message', message: { type: 'tool_use', call_id: 'call', tool: 'Read', input: { path: 'a' } } }),
      raw(4, { type: 'team_history_message', message: { type: 'tool_result', call_id: 'call', output: 'full historical result' } }),
    ])]);
    const result = await h.service.replay({ chatId: 'chat' });
    expect(result.events.map(row => row.event.type)).toEqual(['text', 'tool_use', 'tool_result_full']);
    expect(result.events[2].resolvedContent).toBe('full historical result');
    expect(h.adapter.start).not.toHaveBeenCalled();
    expect(h.adapter.accept).not.toHaveBeenCalled();
  });

  it('持久分支marker裁掉旧未来和用户run，不造control run状态', async () => {
    const h = harness([page([
      raw(1, { type: 'sdk' }), raw(2, { type: 'sdk' }, { run_id: 'future', run_seq: 1 }),
    ]), page([raw(3, { type: 'team_branch_reset', cutoff_seq: 1, anchor_run_id: 'run', mode: 'after' },
      { run_id: 'tctrl_command', run_seq: 1 })], 3)], () => [{ type: 'text', data: { text: 'x', isFinal: true } }]);
    await h.service.replay({ chatId: 'chat' });
    const reset = await h.service.replay({ chatId: 'chat', afterSeq: 2 });
    expect(reset).toMatchObject({ reset: true, next_cursor: 3, visibleRunIds: ['run'] });
    expect(reset.events.map(row => row.seq)).toEqual([1]);
    expect(h.adapter.start).toHaveBeenCalledTimes(2);
    expect(h.adapter.accept).toHaveBeenCalledTimes(2);
    expect(h.adapter.reset).toHaveBeenCalledTimes(2);
  });

  it('media只生成受控映射并随分支裁剪，旧窗口同样收到reset', async () => {
    const h = harness([page([
      raw(1), raw(2, { type: 'team_media', source_path: '/work/image.png', path: '/tmp/chats/chat/image.png', mime: 'image/png' }),
    ]), page([raw(3, { type: 'team_branch_reset', cutoff_seq: 1, anchor_run_id: 'run', mode: 'after' },
      { run_id: 'tctrl_command', run_seq: 1 })], 3), { ...page([]), next_cursor: 3, high_watermark: 3 }]);
    const first = await h.service.replay({ chatId: 'chat' });
    expect(first.media).toEqual([{ runId: 'run', seq: 2, sourcePath: '/work/image.png', path: '/tmp/chats/chat/image.png', mime: 'image/png' }]);
    expect(h.adapter.accept).toHaveBeenCalledTimes(1);
    const reset = await h.service.replay({ chatId: 'chat', afterSeq: 2 });
    expect(reset.media).toEqual([]);
    const otherWindow = await h.service.replay({ chatId: 'chat', afterSeq: 2 });
    expect(otherWindow.reset).toBe(true);
    expect(otherWindow.media).toEqual([]);
  });

  it.each(['before', 'after'] as const)('分支 %s 对 events/anchors/media/run 可见性使用同一 cutoff 边界', async mode => {
    const events = [
      raw(1, { type: 'user', uuid: 'old-user', session_id: 'session' }, { run_id: 'old', run_seq: 1 }),
      raw(2, { type: 'assistant', uuid: 'cutoff-assistant', session_id: 'session' }, { run_id: 'cutoff', run_seq: 1 }),
      raw(3, { type: 'team_branch_reset', cutoff_seq: 2, anchor_run_id: 'cutoff', mode }, { run_id: 'tctrl_command', run_seq: 1 }),
    ];
    const h = harness([page(events)], event => [{ type: 'text', data: { text: String(event.uuid), isFinal: true } }]);
    const result = await h.service.replay({ chatId: 'chat' });
    expect(result.events.map(event => event.seq)).toEqual(mode === 'before' ? [1] : [1, 2]);
    expect(result.anchors.every(anchor => mode === 'before' ? anchor.seq < 2 : anchor.seq <= 2)).toBe(true);
    expect(result.visibleRunIds).toEqual(mode === 'before' ? ['old'] : ['old', 'cutoff']);
    const media = harness([page([
      raw(1, { type: 'team_media', source_path: '/a', path: '/tmp/a', mime: 'image/png' }),
      raw(2, { type: 'team_branch_reset', cutoff_seq: 1, anchor_run_id: 'run', mode }, { run_id: 'tctrl_command', run_seq: 1 }),
    ])]);
    const projected = await media.service.replay({ chatId: 'chat' });
    expect(projected.media.map(item => item.seq)).toEqual(mode === 'before' ? [] : [1]);
    expect(projected.visibleRunIds).toEqual(mode === 'before' ? [] : ['run']);
  });

  it('同气泡delta锚点由final替换为真实assistant UUID并保留user UUID', async () => {
    const h = harness([page([
      raw(1, { type: 'user', uuid: 'U', session_id: 'session' }, { direction: 'outbound' }),
      raw(2, { type: 'stream_event', event: { type: 'content_block_delta' } }),
      raw(3, { type: 'assistant', uuid: 'A', session_id: 'session' }),
    ])], event => event.type === 'stream_event' || event.type === 'assistant' ? [
      { type: 'text', data: { text: 'answer', isFinal: event.type === 'assistant' } },
    ] : []);
    const result = await h.service.replay({ chatId: 'chat' });
    const id = result.events[0].persistId;
    expect(result.events[1].persistId).toBe(id);
    expect(result.anchors.filter(anchor => anchor.clientId === id)).toHaveLength(1);
    expect(result.anchors.find(anchor => anchor.clientId === id)).toMatchObject({ assistantUuid: 'A', userUuid: 'U', seq: 3, threadStart: false });
  });

  it('Codex child先到也不能覆盖受控root响应，child输出没有root控制锚点', async () => {
    const codex = (seq: number, event: Record<string, unknown>, direction: 'inbound' | 'outbound' = 'inbound') =>
      raw(seq, event, { engine: 'codex', direction });
    const h = harness([page([
      codex(1, { type: 'team_run_started', fresh_execution: true }),
      codex(2, { id: 7, method: 'thread/start', params: {} }, 'outbound'),
      codex(3, { method: 'thread/started', params: { thread: { id: 'child', source: { subAgent: { thread_spawn: { parent_thread_id: 'root' } } } } } }),
      codex(4, { id: 7, result: { thread: { id: 'root' } } }),
      codex(5, { method: 'turn/started', params: { threadId: 'root', turn: { id: 'root-turn' } } }),
      codex(6, { method: 'turn/started', params: { threadId: 'child', turn: { id: 'child-turn' } } }),
      codex(7, { method: 'item/completed', params: { threadId: 'child', turnId: 'child-turn' } }),
      codex(8, { method: 'item/completed', params: { threadId: 'root', turnId: 'root-turn' } }),
      codex(9, { method: 'turn/completed', params: { threadId: 'child', turn: { id: 'child-turn' } } }),
      codex(10, { method: 'item/completed', params: { threadId: 'root', turnId: 'root-turn' } }),
    ])], event => event.method === 'item/completed' ? [{ type: 'text', data: { text: 'message', isFinal: true } }] : []);
    const result = await h.service.replay({ chatId: 'chat' });
    expect(result.anchors.some(anchor => anchor.sessionId === 'child' || anchor.turnId === 'child-turn')).toBe(false);
    const child = result.events.find(event => event.seq === 7)!;
    expect(result.anchors.find(anchor => anchor.clientId === child.persistId)).toBeUndefined();
    for (const event of result.events.filter(event => event.seq === 8 || event.seq === 10)) {
      expect(result.anchors.find(anchor => anchor.clientId === event.persistId)).toMatchObject({ sessionId: 'root', turnId: 'root-turn' });
    }
  });

  it('真实Claude adapter回放带UUID和user/assistant锚点，tool全文完整且序号稳定', async () => {
    const fullText = 'tool result '.repeat(1500);
    const rows = [
      raw(1, { type: 'team_run_started', model: 'claude', fresh_execution: true }),
      raw(2, { type: 'system', subtype: 'init', session_id: 'sdk-session', tools: [], model: 'claude' }),
      raw(3, { type: 'user', uuid: 'user-uuid', session_id: 'sdk-session', message: { role: 'user', content: 'question' } }, { direction: 'outbound' }),
      raw(4, { type: 'assistant', uuid: 'assistant-uuid', session_id: 'sdk-session', message: {
        id: 'message', role: 'assistant', model: 'claude', content: [{ type: 'text', text: 'answer' },
          { type: 'tool_use', id: 'tool', name: 'Read', input: { file_path: 'a' } }],
      } }),
      raw(5, { type: 'user', uuid: 'tool-uuid', session_id: 'sdk-session', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tool', content: fullText },
      ] } }),
      raw(6, { type: 'tool_use_summary', summary: 'short', preceding_tool_use_ids: ['tool'] }),
      raw(7, { type: 'team_run_finished', status: 'completed' }),
    ];
    const service = new TeamConversationReplayService({ createAdapter: createTeamEngineAdapter,
      fetchPage: async () => page(rows), getScope: () => 'fake-account' });
    const result = await service.replay({ chatId: 'chat' });
    expect(result.events.find(row => row.event.type === 'text')?.event.data).toMatchObject({ text: 'answer' });
    const results = result.events.filter(row => ['tool_result', 'tool_result_full'].includes(row.event.type));
    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(new Set(results.map(row => row.persistId)).size).toBe(1);
    expect(results.every(row => row.resolvedContent === fullText)).toBe(true);
    expect(result.anchors).toEqual(expect.arrayContaining([
      expect.objectContaining({ userUuid: 'user-uuid', sessionId: 'sdk-session', threadStart: true }),
      expect.objectContaining({ assistantUuid: 'assistant-uuid', clientId: expect.any(String), sessionId: 'sdk-session' }),
    ]));
    for (const seq of new Set(result.events.map(row => row.seq))) {
      expect(result.events.filter(row => row.seq === seq).map(row => row.eventIndex)).toEqual(
        result.events.filter(row => row.seq === seq).map((_, index) => index));
    }
    service.dispose();
  });

  it('真实Codex adapter提取thread/turn原生锚点', async () => {
    const rows = [raw(1, { type: 'team_run_started' }, { engine: 'codex' }),
      raw(2, { method: 'thread/started', params: { thread: { id: 'thread' } } }, { engine: 'codex' }),
      raw(3, { method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn' } } }, { engine: 'codex' }),
      raw(4, { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: {
        id: 'item', type: 'agentMessage', text: 'codex answer', phase: 'final_answer',
      } } }, { engine: 'codex' }),
      raw(5, { type: 'team_run_finished', status: 'completed' }, { engine: 'codex' })];
    const service = new TeamConversationReplayService({ createAdapter: createTeamEngineAdapter,
      fetchPage: async () => page(rows), getScope: () => 'fake-account' });
    const result = await service.replay({ chatId: 'chat' });
    expect(result.anchors).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'thread', threadStart: true }),
      expect.objectContaining({ sessionId: 'thread', turnId: 'turn', clientId: expect.any(String) }),
    ]));
    expect(result.events.find(row => row.event.type === 'text')?.event.data).toMatchObject({ text: 'codex answer' });
    service.dispose();
  });

  it('过滤账号和SDK会话事件，不截断对话正文', async () => {
    const text = 'x'.repeat(10000);
    const h = harness([page([raw(1)])], () => [
      { type: 'account_usage', data: { secret: true } }, { type: 'session_id', data: { sessionId: 'private' } },
      { type: 'text', data: { text, isFinal: true }, sessionInstanceId: 'internal' },
    ]);
    const result = await h.service.replay({ chatId: 'chat' });
    expect(result.events).toHaveLength(1);
    expect(result.events[0].event.data).toMatchObject({ text });
    expect(result.events[0].event).not.toHaveProperty('sessionInstanceId');
  });
});
