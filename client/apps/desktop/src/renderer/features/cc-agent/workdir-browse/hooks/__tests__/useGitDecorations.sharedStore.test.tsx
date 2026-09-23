// @vitest-environment jsdom

/**
 * E6 文件树 git 装饰共享 store 判据:
 *   - 双 consumer(同 workdir/host)只发一组 status/ignore RPC、只挂一次 watch 订阅
 *   - watch 事件风暴合并为一次 status 刷新
 *   - 路径集合不变时零 check-ignore 查询(轮询 / 手动刷新也不重查)
 *   - status 结果不变时快照引用稳定(下游 useMemo 不失效)
 *   - 最后一个 consumer 卸载后清理订阅与定时器
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitCheckIgnore: vi.fn(),
  eventHandler: { current: null as ((event: unknown) => void) | null },
  onEventSubscribeCount: { current: 0 },
}));

// hook 经 window.electronAPI.fileBrowser 直发 gitStatus / gitCheckIgnore。
Object.defineProperty(window, 'electronAPI', {
  value: { fileBrowser: { gitStatus: mocks.gitStatus, gitCheckIgnore: mocks.gitCheckIgnore } },
  writable: true,
  configurable: true,
});

vi.mock('@/lib/fileBrowserTransport', () => ({
  onFileTreeEventFor: (_deviceId: unknown, cb: (event: unknown) => void) => {
    mocks.eventHandler.current = cb;
    mocks.onEventSubscribeCount.current += 1;
    return () => {
      mocks.onEventSubscribeCount.current -= 1;
      if (mocks.eventHandler.current === cb) mocks.eventHandler.current = null;
    };
  },
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

import { useGitDecorations } from '../useGitDecorations';
import type { DirEntry } from '../useFileTree';

function fileEntry(relPath: string): DirEntry {
  const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  return { name, relPath, type: 'file', size: 1, mtimeMs: 1 };
}

function entriesOf(...relPaths: string[]): ReadonlyMap<string, readonly DirEntry[]> {
  return new Map([['', relPaths.map(fileEntry)]]);
}

function fireWatchEvent(workdir: string, relPath: string): void {
  mocks.eventHandler.current?.({ workdir, type: 'add', relPath });
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

function statusCalls(): number {
  return mocks.gitStatus.mock.calls.length;
}

function ignoreCalls(): number {
  return mocks.gitCheckIgnore.mock.calls.length;
}

describe('useGitDecorations shared store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.onEventSubscribeCount.current = 0;
    mocks.eventHandler.current = null;
    mocks.gitStatus.mockResolvedValue({
      isGitRepo: true,
      truncated: false,
      files: [{ path: 'a.ts', kind: 'modified' }],
    });
    mocks.gitCheckIgnore.mockResolvedValue({ paths: ['build/'], truncated: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('双 consumer 挂同一 workdir 只发一组 status/ignore RPC 并共享一次 watch 订阅', async () => {
    const entries = entriesOf('a.ts');
    const first = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-1', remoteHostId: 'awb', entries }),
    );
    const second = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-1', remoteHostId: 'awb', entries }),
    );
    await flushMicrotasks();

    expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
    expect(mocks.gitCheckIgnore).toHaveBeenCalledTimes(1);
    expect(mocks.onEventSubscribeCount.current).toBe(1);

    expect(first.result.current.statusByPath.get('a.ts')).toBe('modified');
    expect(second.result.current.statusByPath.get('a.ts')).toBe('modified');
    expect(first.result.current.ignoredPathSet.has('build')).toBe(true);
    expect(second.result.current.ignoredPathSet.has('build')).toBe(true);
    expect(first.result.current.folderKinds.get('')).toBe('modified');

    first.unmount();
    second.unmount();
  });

  it('watch 事件风暴在双 consumer 下只触发一次 status 刷新', async () => {
    const entries = entriesOf('a.ts');
    const first = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-2', remoteHostId: 'awb', entries }),
    );
    const second = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-2', remoteHostId: 'awb', entries }),
    );
    await flushMicrotasks();
    const before = statusCalls();

    act(() => {
      for (let i = 0; i < 100; i += 1) fireWatchEvent('awb://git-store-2', `src/f${i}.ts`);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
      await flushMicrotasks();
    });

    expect(statusCalls()).toBe(before + 1);

    first.unmount();
    second.unmount();
  });

  it('路径集合不变时零 check-ignore 查询;新增路径只查增量', async () => {
    const { result, rerender } = renderHook(
      ({ entries }: { entries: ReadonlyMap<string, readonly DirEntry[]> }) =>
        useGitDecorations({ workdir: 'awb://git-store-3', remoteHostId: 'awb', entries }),
      { initialProps: { entries: entriesOf('a.ts') } },
    );
    await flushMicrotasks();
    expect(ignoreCalls()).toBe(1);

    // 树刷新产生新的 entries 对象,但路径集合不变 → 不重查
    rerender({ entries: entriesOf('a.ts') });
    await flushMicrotasks();
    expect(ignoreCalls()).toBe(1);

    // 手动刷新(轮询/focus 同一条路径):status 重查,ignore 不重查
    await act(async () => {
      await result.current.refresh();
    });
    expect(statusCalls()).toBe(2);
    expect(ignoreCalls()).toBe(1);

    // 路径集合变化 → 只查新增路径
    rerender({ entries: entriesOf('a.ts', 'b.ts') });
    await flushMicrotasks();
    expect(ignoreCalls()).toBe(2);
    const lastCall = mocks.gitCheckIgnore.mock.calls.at(-1)?.[0] as { paths: string[] };
    expect(lastCall.paths).toEqual(['b.ts']);
  });

  it('轮询 tick 只刷新 status,不重查 ignore', async () => {
    renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-4',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    const beforeStatus = statusCalls();
    const beforeIgnore = ignoreCalls();

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
    });

    expect(statusCalls()).toBe(beforeStatus + 1);
    expect(ignoreCalls()).toBe(beforeIgnore);
  });

  it('status 结果不变时复用同一快照引用,下游 useMemo 不失效', async () => {
    const { result } = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-5',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    const statusRef = result.current.statusByPath;
    const folderRef = result.current.folderKinds;
    const ignoredRef = result.current.ignoredPathSet;

    await act(async () => {
      await result.current.refresh();
    });

    expect(mocks.gitStatus).toHaveBeenCalledTimes(2);
    expect(result.current.statusByPath).toBe(statusRef);
    expect(result.current.folderKinds).toBe(folderRef);
    expect(result.current.ignoredPathSet).toBe(ignoredRef);
  });

  it('status 结果变化时快照更新且 folderKinds 重算', async () => {
    const { result } = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-6',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    const statusRef = result.current.statusByPath;

    mocks.gitStatus.mockResolvedValue({
      isGitRepo: true,
      truncated: false,
      files: [{ path: 'src/deep/mod.ts', kind: 'untracked' }],
    });
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.statusByPath).not.toBe(statusRef);
    expect(result.current.statusByPath.get('src/deep/mod.ts')).toBe('untracked');
    expect(result.current.folderKinds.get('src')).toBe('untracked');
  });

  it('非 AWB host(SSH/device-link)不建 store、不发 RPC、不订阅', async () => {
    renderHook(() =>
      useGitDecorations({
        workdir: 'ssh://web-1/srv/app',
        remoteHostId: 'web-1',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();

    expect(mocks.gitStatus).not.toHaveBeenCalled();
    expect(mocks.gitCheckIgnore).not.toHaveBeenCalled();
    expect(mocks.onEventSubscribeCount.current).toBe(0);
  });

  it('最后一个 consumer 卸载后清理 watch 订阅与轮询定时器', async () => {
    const first = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-7',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    const second = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-7',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    expect(mocks.onEventSubscribeCount.current).toBe(1);

    first.unmount();
    expect(mocks.onEventSubscribeCount.current).toBe(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    second.unmount();
    expect(mocks.onEventSubscribeCount.current).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
