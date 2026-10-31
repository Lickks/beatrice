// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamConversationEvent, TeamConversationReplayResult } from '../../../../../shared/teamConversation';
const bus = vi.hoisted(() => ({ emit: (_event: unknown) => {} }));
vi.mock('../../events', () => ({ useTeamEvents: (handler: typeof bus.emit) => { bus.emit = handler; } }));
import { createInitialState, reduceConversationEvent } from '@/lib/makerChatStore';
import { conversationMessages, conversationTurnChangeSets, useTeamConversation } from '../useTeamConversation';

const entry = (seq: number, event: TeamConversationEvent['event'], overrides: Partial<TeamConversationEvent> = {}): TeamConversationEvent => ({ event, persistId: `m${seq}`, createdAt: 1700000000000 + seq, runId: 'r1', seq, eventIndex: 0, generation: 'g1', engine: 'codex', ...overrides });
const page = (events: TeamConversationEvent[], overrides: Partial<TeamConversationReplayResult> = {}): TeamConversationReplayResult => ({ events, anchors: [], media: [], turnChangeSets: [], visibleRunIds: ['r1'], next_cursor: Math.max(0, ...events.map((event) => event.seq)), high_watermark: Math.max(0, ...events.map((event) => event.seq)), generation: 'g1', revision: 1, ...overrides });
const replay = vi.fn();
beforeEach(() => { replay.mockReset(); window.electronAPI = { team: { replayConversation: replay } } as never; });

describe('Team raw conversation projection', () => {
  it('replaces replay turn details and anchors each card to the actual CP user id for its run', async () => {
    const detail = { id: 'set-1', anchorRunId: 'r1', anchorClientId: 'native-event-id', isReversible: true, diffs: [{ id: 'diff-1' }] };
    replay.mockResolvedValueOnce(page([], { turnChangeSets: [detail as never] }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const metadata = [
      { id: 'assistant-metadata', role: 'assistant', run_id: 'r1' },
      { id: 'real-cp-user', role: 'user', run_id: 'r1' },
      { id: 'other-user', role: 'user', run_id: 'r2' },
    ];
    expect(conversationTurnChangeSets(hook.result.current, metadata as never)).toEqual([{ ...detail, anchorClientId: 'real-cp-user', isReversible: false }]);
    expect(conversationTurnChangeSets(hook.result.current, [])).toEqual([]);
    replay.mockResolvedValueOnce(page([], { turnChangeSets: [], reset: true, generation: 'g2' }));
    act(() => bus.emit({ type: 'reset' }));
    await waitFor(() => expect(hook.result.current.generation).toBe('g2'));
    expect(hook.result.current.turnChangeSets).toEqual([]);
    hook.unmount();
  });

  it('consumes stable persist ids and server dates, calibrates final text, and replaces tool summary with full content', () => {
    let state = createInitialState('codex');
    state = reduceConversationEvent(state, entry(1, { type: 'text', data: { text: 'hel', isFinal: false } }));
    state = reduceConversationEvent(state, entry(2, { type: 'text', data: { text: 'hello', isFinal: true, isFullText: true } }, { persistId: 'm1' }));
    state = reduceConversationEvent(state, entry(3, { type: 'tool_result', data: { toolUseIds: ['t1'] } }, { persistId: 'result', resolvedContent: 'summary' }));
    state = reduceConversationEvent(state, entry(4, { type: 'tool_result_full', data: { toolUseId: 't1' } }, { persistId: 'result', resolvedContent: 'full' }));
    expect(state.agentKind).toBe('codex');
    expect(state.messages.map((message) => [message.clientId, message.content])).toEqual([['m1', 'hello'], ['result', 'full']]);
    expect(state.messages[0].createdAt).toBe(new Date(1700000000001).toISOString());
    expect(state.messages[1].createdAt).toBe(new Date(1700000000003).toISOString());
  });

  it('uses persisted event time through thinking start, delta and final', () => {
    let state = createInitialState('codex');
    state = reduceConversationEvent(state, entry(1, { type: 'thinking', data: { stage: 'start', blockId: 'think', startedAt: Date.now() } }));
    state = reduceConversationEvent(state, entry(2, { type: 'thinking', data: { stage: 'delta', blockId: 'think', text: 'reason' } }));
    state = reduceConversationEvent(state, entry(3, { type: 'thinking', data: { stage: 'final', blockId: 'think', text: 'reasoned', durationMs: 2 } }));
    expect(state.messages[0]).toMatchObject({ createdAt: new Date(1700000000001).toISOString(), thinkingStartedAt: 1700000000001, thinkingDurationMs: 2, content: 'reasoned' });
  });

  it('materializes a terminal error for the Team failure card instead of relying on the hidden Solo tail banner', () => {
    const state = reduceConversationEvent(createInitialState('claude-code'), entry(1, { type: 'error', data: { message: 'unavailable', reason: 'provider_error', isTerminal: true } }, { engine: 'claude' }));
    expect(state.messages.at(-1)).toMatchObject({ clientId: 'm1', role: 'error', content: 'unavailable' });
  });

  it('repairs dropped SSE notifications by seq, consumes every projection of one raw seq, and replaces history on reset', async () => {
    replay.mockResolvedValueOnce(page([entry(1, { type: 'text', data: { text: 'a', isFinal: false } })], { reset: true }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    replay.mockResolvedValueOnce(page([
      entry(2, { type: 'text', data: { text: 'b', isFinal: false } }, { persistId: 'm1' }),
      entry(2, { type: 'done', data: {} }, { eventIndex: 1 }),
    ]));
    act(() => bus.emit({ type: 'chat:engine_event', payload: { chat_id: 'c1', seq: 2 } }));
    await waitFor(() => expect(hook.result.current.state?.messages[0].content).toBe('ab'));
    expect(hook.result.current.state?.messages[0].isStreaming).toBe(false);
    expect(replay.mock.calls[1][0]).toEqual({ chatId: 'c1', afterSeq: 1 });
    replay.mockResolvedValueOnce(page([entry(3, { type: 'text', data: { text: 'new', isFinal: true } }, { generation: 'g2' })], { reset: true, generation: 'g2' }));
    act(() => bus.emit({ type: 'reset' }));
    await waitFor(() => expect(hook.result.current.state?.messages.map((message) => message.content)).toEqual(['new']));
    hook.unmount();
  });

  it('keeps an empty branch mask authoritative while retaining optimistic and pending inputs', async () => {
    replay.mockResolvedValueOnce(page([], { high_watermark: 9, next_cursor: 9, visibleRunIds: [], reset: true }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const metadata = [{ id: 'old-user', role: 'user', run_id: 'old', content: 'removed', created_at: '2020-01-01' }, { id: 'old-reply', role: 'assistant', run_id: 'old', content: 'removed reply', created_at: '2020-01-02' }, { id: 'optimistic', role: 'user', run_id: null, content: 'draft', created_at: '' }, { id: 'new-user', role: 'user', run_id: 'pending', content: 'new', created_at: '2026-01-01' }];
    expect(conversationMessages(hook.result.current, metadata as never, ['pending']).map((message) => message.content)).toEqual(['draft', 'new']);
    hook.unmount();
  });

  it('keeps first empty-history metadata visible before any raw events exist', async () => {
    replay.mockResolvedValueOnce(page([], { reset: true, visibleRunIds: [] }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    expect(conversationMessages(hook.result.current, [{ id: 'user', role: 'user', run_id: 'new', content: 'first input', created_at: '' }] as never)).toHaveLength(1);
    hook.unmount();
  });

  it('injects user metadata but never duplicates a raw final with the chat final', async () => {
    replay.mockResolvedValueOnce(page([entry(1, { type: 'text', data: { text: 'raw final', isFinal: true } })], { reset: true }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const rows = conversationMessages(hook.result.current, [
      { id: 'user', run_id: 'r1', role: 'user', content: 'question', created_at: '2020-01-01T00:00:00Z', attachments: [] },
      { id: 'final', run_id: 'r1', role: 'assistant', content: 'raw final', created_at: '2024-01-01T00:00:00Z', attachments: [] },
    ] as never);
    expect(rows.map((message) => message.content)).toEqual(['question', 'raw final']);
    hook.unmount();
  });
});
