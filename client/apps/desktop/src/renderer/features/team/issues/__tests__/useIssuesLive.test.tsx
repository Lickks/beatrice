// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

let emit: (e: { type: string; space_id?: string }) => void = () => {};
vi.mock('../../events', () => ({ useTeamEvents: (fn: typeof emit) => { emit = fn; } }));
const get = vi.fn();
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get: (...a: unknown[]) => get(...a) } }));

import { useIssues } from '../useIssues';

const issue = (status: string) => ({ id: 'i1', title: 'a', status, position: 1 }) as never;
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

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
    expect(result.current.issues[0].status).toBe('done');
  });

  it('乐观改动时排队中的事件重取被撤掉', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    get.mockResolvedValue({ issues: [issue('todo')], total: 1 });
    const { result } = renderHook(() => useIssues('s1', {}));
    await act(async () => { await Promise.resolve(); });
    const calls = get.mock.calls.length;
    act(() => emit({ type: 'issue.updated', space_id: 's1' }));
    act(() => result.current.patchLocal('i1', { status: 'done' }));
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(get.mock.calls.length).toBe(calls);
  });
});
