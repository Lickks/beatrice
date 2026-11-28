// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
const get = vi.fn();
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get: (...a: unknown[]) => get(...a) } }));

import { refreshTeamQueries, teamQueryClient } from '../../query/client';
import { applyIssueEvent } from '../../query/issueUpdaters';
import { issueListKeys } from '../../query/queries';
import { createRealtimeSync } from '../../query/realtime';
import { GROUP_PAGE, useIssues } from '../useIssues';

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
    act(() => sync.handle({ type: 'issue:updated', space_id: 's1', payload: { issue: issue('done', 2), issue_revision: 2, changes: ['status'] } }));
    await act(async () => { vi.advanceTimersByTime(500); });
    sync.dispose();
    expect(get.mock.calls.length).toBe(calls);
    expect(result.current.issues[0]).toMatchObject({ status: 'done', revision: 2 });
  });
});

it('任务列表刷新后，迟到的旧分页不会把行加回来或修改组内计数', async () => {
  const first = Array.from({ length: GROUP_PAGE }, (_, i) => ({ id: `i-${i}`, status: 'todo' }));
  const page = deferred<{ issues: unknown[]; total: number }>();
  const list = { issues: first, total: GROUP_PAGE + 1, groups: [{ key: 'todo', total: GROUP_PAGE + 1 }] };
  get
    .mockResolvedValueOnce(list)
    .mockReturnValueOnce(page.promise)
    .mockResolvedValueOnce(list)
    .mockResolvedValueOnce({ issues: [{ id: 'new', status: 'todo' }], total: GROUP_PAGE + 1 });
  const { result } = renderHook(() => useIssues('s1', {}, { groupBy: 'status' }));
  await waitFor(() => expect(result.current.issues).toHaveLength(GROUP_PAGE));
  act(() => result.current.paging?.loadMore('todo'));
  await act(async () => refreshTeamQueries({ queryKey: issueListKeys.all('s1') }));
  await act(async () => page.resolve({ issues: [{ id: 'deleted', status: 'todo' }], total: GROUP_PAGE + 2 }));
  expect(result.current.issues).toHaveLength(GROUP_PAGE);
  expect(result.current.paging?.total('todo')).toBe(GROUP_PAGE + 1);
  act(() => result.current.paging?.loadMore('todo'));
  await waitFor(() => expect(result.current.issues.at(-1)?.id).toBe('new'));
});

it('关闭含已归档时，等待默认列表期间不显示上一档数据', async () => {
  const archived = { ...(issue('done') as object), archived_at: '2026-11-28' };
  const next = deferred<{ issues: unknown[]; total: number }>();
  get.mockResolvedValueOnce({ issues: [archived], total: 1 }).mockReturnValueOnce(next.promise);
  const { result, rerender } = renderHook(
    ({ archived }: { archived?: 'include' }) => useIssues('s1', { archived }),
    { initialProps: { archived: 'include' } as { archived?: 'include' } },
  );
  await waitFor(() => expect(result.current.issues).toHaveLength(1));
  rerender({});
  expect(result.current.issues).toEqual([]);
  expect(result.current.total).toBe(0);
  expect(result.current.loading).toBe(true);
  await act(async () => next.resolve({ issues: [], total: 0 }));
  await waitFor(() => expect(result.current.loading).toBe(false));
});

it('归档确认后，旧整表请求不覆盖已移除的行', async () => {
  const row = { ...(issue('done') as object), archived_at: null };
  const old = deferred<{ issues: unknown[]; total: number }>();
  const list = { issues: [row], total: 1 };
  get.mockResolvedValueOnce(list).mockReturnValueOnce(old.promise);
  const { result } = renderHook(() => useIssues('s1', {}));
  await waitFor(() => expect(result.current.issues).toHaveLength(1));
  act(() => result.current.refresh());
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  act(() => {
    applyIssueEvent(teamQueryClient, 's1', { type: 'issue:updated', payload: {
      issue: { ...row, archived_at: '2026-11-28', revision: 2 }, changes: ['archived_at'],
    } });
  });
  await act(async () => old.resolve(list));
  await waitFor(() => expect(result.current.issues).toEqual([]));
  expect(result.current.total).toBe(0);
});

it('首次列表尚未返回时，实时归档立即作废旧响应', async () => {
  const row = { ...(issue('done') as object), archived_at: null };
  const old = deferred<{ issues: unknown[]; total: number }>();
  get.mockReturnValueOnce(old.promise).mockResolvedValue({ issues: [], total: 0 });
  const sync = createRealtimeSync(teamQueryClient);
  try {
    const { result } = renderHook(() => useIssues('s1', {}));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => sync.handle({ type: 'issue:updated', space_id: 's1', payload: {
      issue: { ...row, archived_at: '2026-11-28', revision: 2 }, changes: ['archived_at'],
    } }));
    await act(async () => old.resolve({ issues: [row], total: 1 }));
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.current.issues).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.current.issues).toEqual([]);
  } finally {
    sync.dispose();
  }
});

it('归档未加载的任务后丢弃在途旧分页，在服务器对账后恢复分页', async () => {
  const first = Array.from({ length: GROUP_PAGE }, (_, i) => ({ id: `i-${i}`, status: 'done' }));
  const page = deferred<{ issues: unknown[]; total: number }>();
  const list = { issues: first, total: GROUP_PAGE + 2, groups: [{ key: 'done', total: GROUP_PAGE + 2 }] };
  get.mockResolvedValueOnce(list).mockReturnValueOnce(page.promise)
    .mockResolvedValueOnce({ ...list, total: GROUP_PAGE + 1, groups: [{ key: 'done', total: GROUP_PAGE + 1 }] })
    .mockResolvedValueOnce({ issues: [{ id: 'remaining', status: 'done' }], total: GROUP_PAGE + 1 });
  const { result } = renderHook(() => useIssues('s1', {}, { groupBy: 'status' }));
  await waitFor(() => expect(result.current.issues).toHaveLength(GROUP_PAGE));
  act(() => result.current.paging?.loadMore('done'));
  const archived = { id: 'i1', status: 'done', archived_at: '2026-11-28', revision: 2 };
  await act(async () => { applyIssueEvent(teamQueryClient, 's1', { type: 'issue:updated', payload: {
    issue: archived, changes: ['archived_at'],
  } }); });
  expect(result.current.paging?.hasMore('done')).toBe(false);
  await act(async () => page.resolve({ issues: [archived], total: GROUP_PAGE + 2 }));
  expect(result.current.issues).toHaveLength(GROUP_PAGE);
  await act(async () => refreshTeamQueries({ queryKey: issueListKeys.all('s1') }));
  await waitFor(() => expect(result.current.paging?.hasMore('done')).toBe(true));
  act(() => result.current.paging?.loadMore('done'));
  await waitFor(() => expect(result.current.issues.at(-1)?.id).toBe('remaining'));
});

it('归档对账失败后，分页重试先重取整表再恢复翻页', async () => {
  const first = Array.from({ length: GROUP_PAGE }, (_, i) => ({ id: `i-${i}`, status: 'done' }));
  const list = { issues: first, total: GROUP_PAGE + 2, groups: [{ key: 'done', total: GROUP_PAGE + 2 }] };
  get.mockResolvedValueOnce(list).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...list, total: GROUP_PAGE + 1, groups: [{ key: 'done', total: GROUP_PAGE + 1 }] });
  const { result } = renderHook(() => useIssues('s1', {}, { groupBy: 'status' }));
  await waitFor(() => expect(result.current.issues).toHaveLength(GROUP_PAGE));
  act(() => { applyIssueEvent(teamQueryClient, 's1', { type: 'issue:updated', payload: {
    issue: { id: 'off-page', status: 'done', archived_at: '2026-11-28', revision: 2 },
    changes: ['archived_at'],
  } }); });
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.paging?.failed('done')).toBe(true), { timeout: 3000 });
  expect(result.current.paging?.hasMore('done')).toBe(true);
  act(() => result.current.paging?.loadMore('done'));
  await waitFor(() => expect(result.current.paging?.total('done')).toBe(GROUP_PAGE + 1));
  expect(result.current.paging?.failed('done')).toBe(false);
  expect(get.mock.calls.at(-1)?.[0]).not.toMatch(/[?&]group=done/);
});

describe('任务建好后的实时更新', () => {
  const created = { ...(issue('todo') as object), id: 'new-task', position: 0, created_at: '2026-11-20T10:00:00Z' };
  const event = { type: 'issue:created', space_id: 's1', payload: { issue: created } };

  it('默认分组列表已加载时直接出新任务，重复事件只算一次', async () => {
    get.mockResolvedValue({ issues: [issue('todo')], total: 1, groups: [{ key: 'todo', total: 1 }] });
    const { result } = renderHook(() => useIssues('s1', { sort: 'position', direction: 'asc' }, {
      groupBy: 'status', hiddenStatuses: ['cancelled'],
    }));
    await waitFor(() => expect(result.current.issues).toHaveLength(1));
    const sync = createRealtimeSync(teamQueryClient);
    try {
      act(() => { sync.handle(event); sync.handle(event); });
      await waitFor(() => expect(result.current.issues.map((i) => i.id)).toEqual(['new-task', 'i1']));
      expect(result.current.total).toBe(2);
      expect(result.current.paging?.total('todo')).toBe(2);
      expect(get.mock.calls.filter(([path]) => path.includes('/issues?'))).toHaveLength(1);
    } finally {
      sync.dispose();
    }
  });

  it.each([
    ['订阅筛选', { subscribed: true }, 'subscribed=true'],
    ['只看顶层任务', { parent_id: 'none' }, 'parent_id=none'],
  ] as const)('%s的首次列表请求在途，事件后重新查询，迟到的结果不会覆盖', async (_name, filters, param) => {
    const first = deferred<{ issues: unknown[]; total: number }>();
    get.mockReturnValueOnce(first.promise).mockResolvedValue({ issues: [created], total: 1 });
    const { result } = renderHook(() => useIssues('s1', filters));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const sync = createRealtimeSync(teamQueryClient);
    try {
      act(() => sync.handle(event));
      await waitFor(() => expect(result.current.issues[0]?.id).toBe('new-task'));
      await act(async () => first.resolve({ issues: [], total: 0 }));
      expect(result.current.issues[0]?.id).toBe('new-task');
      expect(get.mock.calls.slice(0, 2).map(([path]) => path)).toEqual([
        expect.stringContaining(param), expect.stringContaining(param),
      ]);
    } finally {
      sync.dispose();
    }
  });
  it('删除先于创建事件送达时，不把已删任务插回列表', async () => {
    get.mockResolvedValue({ issues: [issue('todo')], total: 1 });
    const { result } = renderHook(() => useIssues('s1', {}));
    await waitFor(() => expect(result.current.issues).toHaveLength(1));
    const sync = createRealtimeSync(teamQueryClient);
    try {
      act(() => {
        sync.handle({ type: 'issue:deleted', space_id: 's1', payload: { issue_id: created.id } });
        sync.handle(event);
      });
      expect(result.current.issues.map((i) => i.id)).toEqual(['i1']);
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      expect(result.current.issues.map((i) => i.id)).toEqual(['i1']);
    } finally {
      sync.dispose();
    }
  });

  it('只看顶层任务时，事件里的空 parent_id 由服务端确认后才显示', async () => {
    get.mockResolvedValue({ issues: [issue('todo')], total: 1 });
    const { result } = renderHook(() => useIssues('s1', { parent_id: 'none' }));
    await waitFor(() => expect(result.current.issues).toHaveLength(1));
    const sync = createRealtimeSync(teamQueryClient);
    try {
      act(() => sync.handle({ ...event, payload: { issue: { ...created, parent_id: null } } }));
      expect(result.current.issues.map((i) => i.id)).toEqual(['i1']);
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      expect(result.current.issues.map((i) => i.id)).toEqual(['i1']);
    } finally {
      sync.dispose();
    }
  });

});

it.each([
  ['issue:updated', { issue: issue('done', 2), changes: ['status'] }, [issue('done', 2)]],
  ['issue:deleted', { issue_id: 'i1' }, []],
] as const)('%s发生在列表首次加载期间，旧回包不会掩盖改动', async (type, payload, issues) => {
  const first = deferred<{ issues: unknown[]; total: number }>();
  get.mockReturnValueOnce(first.promise).mockResolvedValue({ issues, total: issues.length });
  const { result } = renderHook(() => useIssues('s1', {}));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  const sync = createRealtimeSync(teamQueryClient);
  try {
    act(() => sync.handle({ type, space_id: 's1', payload }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await act(async () => first.resolve({ issues: [issue('todo')], total: 1 }));
    await waitFor(() => expect(result.current.issues).toEqual(issues));
  } finally {
    sync.dispose();
  }
});
