// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, events } = vi.hoisted(() => ({ get: vi.fn(), events: { handler: null as null | ((e: { type: string; payload?: unknown }) => void) } }));

vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get } }));
vi.mock('../../events', () => ({
  useTeamEvents: (h: (e: { type: string; payload?: unknown }) => void) => {
    events.handler = h;
  },
}));

import { buildTranscript, reuseItems } from '../detail/ExecutionLog';
import { mergeRunMessages, minTruncatedSeq, useRunMessages } from '../detail/runMessages';
import type { TeamRunMessage } from '../types';

const msg = (seq: number, over: Partial<TeamRunMessage> = {}): TeamRunMessage => ({
  run_id: 'r1', seq, type: 'text', tool: null, call_id: null, content: `m${seq}`, input: null, output: null, ...over,
});
const seqs = (l: TeamRunMessage[]) => l.map((m) => m.seq);
const push = (run_id: string, ...messages: TeamRunMessage[]) =>
  act(() => events.handler?.({ type: 'run:messages', payload: { run_id, issue_id: 'i1', chat_id: null, messages } }));

describe('mergeRunMessages', () => {
  it('appends in order, inserts out-of-order seqs at the right place and dedupes by seq', () => {
    const base = [msg(1), msg(2), msg(5)];
    expect(seqs(mergeRunMessages(base, [msg(6), msg(7)]))).toEqual([1, 2, 5, 6, 7]);
    expect(seqs(mergeRunMessages(base, [msg(4), msg(3), msg(0)]))).toEqual([0, 1, 2, 3, 4, 5]);
    expect(seqs(mergeRunMessages(base, [msg(2), msg(5), msg(9), msg(9)]))).toEqual([1, 2, 5, 9]);
    expect(seqs(base)).toEqual([1, 2, 5]); // 传入的列表不被改
  });

  it('returns the same list when nothing is new, and keeps the first copy of a duplicate', () => {
    const base = [msg(1), msg(2)];
    expect(mergeRunMessages(base, [msg(1, { content: 'other' }), msg(2)])).toBe(base);
    expect(mergeRunMessages(base, [])).toBe(base);
    expect(mergeRunMessages([], [msg(1)])).toHaveLength(1);
  });

  it('replaces a truncated entry with its full text, never the other way round', () => {
    const cut = msg(2, { content: 'abc', truncated: true });
    const full = msg(2, { content: 'abcdef' });
    const merged = mergeRunMessages([msg(1), cut], [full]);
    expect(merged[1]).toBe(full);
    const keep = mergeRunMessages([msg(1), full], [cut]);
    expect(keep[1]).toBe(full);
  });

  it('stays linear for a long stream (no per-message re-sort)', () => {
    let list: TeamRunMessage[] = [];
    for (let i = 1; i <= 20000; i += 100) list = mergeRunMessages(list, Array.from({ length: 100 }, (_, k) => msg(i + k)));
    expect(list).toHaveLength(20000);
    expect(list[19999].seq).toBe(20000);
  });

  it('minTruncatedSeq picks the smallest truncated seq', () => {
    expect(minTruncatedSeq([msg(1), msg(7, { truncated: true }), msg(4, { truncated: true })])).toBe(4);
    expect(minTruncatedSeq([msg(1)])).toBeNull();
  });
});

describe('useRunMessages', () => {
  beforeEach(() => {
    get.mockReset();
    events.handler = null;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('loads once, merges batches from run:messages for its own run only', async () => {
    get.mockResolvedValue([msg(1), msg(2)]);
    const { result } = renderHook(() => useRunMessages('r1'));
    await waitFor(() => expect(result.current.load).toBe('done'));
    expect(get).toHaveBeenCalledWith('/team/v1/runs/r1/messages?after=0');
    push('r1', msg(3), msg(4));
    push('other', msg(9, { run_id: 'other' }));
    push('r1', msg(2), msg(5));
    expect(seqs(result.current.messages)).toEqual([1, 2, 3, 4, 5]);
  });

  it('does not fetch while disabled but still keeps events that arrive', () => {
    const { result } = renderHook(() => useRunMessages('r1', false));
    push('r1', msg(1));
    expect(get).not.toHaveBeenCalled();
    expect(seqs(result.current.messages)).toEqual([1]);
  });

  it('refetches from the smallest truncated seq - 1 after a debounce and swaps in the full text', async () => {
    get.mockResolvedValueOnce([msg(1)]);
    const { result } = renderHook(() => useRunMessages('r1'));
    await waitFor(() => expect(result.current.load).toBe('done'));
    vi.useFakeTimers();
    push('r1', msg(2), msg(3, { content: 'x'.repeat(8000), truncated: true }));
    push('r1', msg(4, { content: 'y'.repeat(8000), truncated: true }));
    expect(get).toHaveBeenCalledTimes(1);
    get.mockResolvedValueOnce([msg(3, { content: 'x'.repeat(9000) }), msg(4, { content: 'y'.repeat(9000) })]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(get).toHaveBeenLastCalledWith('/team/v1/runs/r1/messages?after=2');
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.current.messages.map((m) => [m.seq, m.content?.length, m.truncated])).toEqual([
      [1, 2, undefined],
      [2, 2, undefined],
      [3, 9000, undefined],
      [4, 9000, undefined],
    ]);
  });

  it('shows nothing from the previous run after switching', async () => {
    get.mockResolvedValue([msg(1)]);
    const { result, rerender } = renderHook(({ id }) => useRunMessages(id), { initialProps: { id: 'r1' } });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    get.mockResolvedValue([msg(7, { run_id: 'r2' })]);
    rerender({ id: 'r2' });
    expect(result.current.messages).toHaveLength(0);
    await waitFor(() => expect(seqs(result.current.messages)).toEqual([7]));
  });
});

describe('transcript item reuse', () => {
  const t = ((k: string) => k) as never;
  it('keeps untouched items by identity across a rebuild so memoized rows skip rendering', () => {
    const a = [msg(1, { type: 'thinking', content: 'plan' }), msg(2, { type: 'tool_use', tool: 'Bash', call_id: 'c1', input: { command: 'ls' } })];
    const first = buildTranscript(a, null, t);
    const b = mergeRunMessages(a, [msg(3, { type: 'tool_result', call_id: 'c1', output: 'ok' }), msg(4)]);
    const second = reuseItems(first, buildTranscript(b, null, t));
    expect(second[0]).toBe(first[0]); // 没变
    expect(second[1]).not.toBe(first[1]); // 工具结果回来了，输出变了
    expect(second[1].output).toBe('ok');
    expect(second).toHaveLength(3);
  });
});
