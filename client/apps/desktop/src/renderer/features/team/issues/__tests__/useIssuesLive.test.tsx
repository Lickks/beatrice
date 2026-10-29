// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
const get = vi.fn();
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get: (...a: unknown[]) => get(...a) } }));

import { teamQueryClient } from '../../query/client';
import { createRealtimeSync } from '../../query/realtime';
import { useIssues } from '../useIssues';

const issue = (status: string, revision = 1) => ({ id: 'i1', title: 'a', status, position: 1, revision }) as never;
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => teamQueryClient.clear());
afterEach(() => { get.mockReset(); vi.useRealTimers(); });

describe('useIssues.patchLocal（live-05：落下的卡片不闪回旧列）', () => {
  it('乐观改动之后，改动前发出的重取回来也不覆盖', async () => {
    const first = deferred<{ issues: unknown[]; total: number }>();
    get.mockReturnValueOnce(Promise.resolve({ issues: [issue('todo')], total: 1 })).mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => useIssues('s1', {}));
    await waitFor(() => expect(result.current.issues[0]?.status).toBe('todo'));
    act(() => result.current.refresh()); // 写入前发出的重取，还在路上
    act(() => result.current.patchLocal('i1', { status: 'done' }));
    await act(async () => { first.resolve({ issues: [issue('todo')], total: 1 }); });
    await waitFor(() => expect(result.current.issues[0].status).toBe('done'));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(result.current.issues[0].status).toBe('done');
  });

  it('乐观改动时排队中的事件重取被撤掉', async () => {
    get.mockResolvedValue({ issues: [issue('todo')], total: 1 });
    const { result } = renderHook(() => useIssues('s1', {}));
    await waitFor(() => expect(result.current.issues[0]?.status).toBe('todo'));
    const calls = get.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sync = createRealtimeSync(teamQueryClient);
    // 事件带完整任务：就地改，不重取；乐观改动后它的 revision 更高也只是落定
    act(() => result.current.patchLocal('i1', { status: 'done' }));
    act(() => sync.handle({ type: 'issue:updated', space_id: 's1', payload: { issue: { ...issue('done', 2) }, issue_revision: 2, changes: ['status'] } }));
    await act(async () => { vi.advanceTimersByTime(500); });
    sync.dispose();
    expect(get.mock.calls.length).toBe(calls);
    expect(result.current.issues[0]).toMatchObject({ status: 'done', revision: 2 });
  });
});
