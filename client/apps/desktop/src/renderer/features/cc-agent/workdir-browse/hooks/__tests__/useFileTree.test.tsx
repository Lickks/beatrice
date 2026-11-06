// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FileTreeEvent = { workdir: string; relPath: string };
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

const mocks = vi.hoisted(() => {
  const eventCallbacks: Array<(event: FileTreeEvent) => void> = [];
  return {
    eventCallbacks,
    fileBrowserApiFor: vi.fn(),
    isDeviceTooOldError: vi.fn(() => false),
    listDir: vi.fn(),
    loadExpandedSet: vi.fn(() => new Set<string>()),
    onFileTreeEventFor: vi.fn(
      (_deviceId: string | null | undefined, cb: (event: FileTreeEvent) => void) => {
        eventCallbacks.push(cb);
        return () => {
          const index = eventCallbacks.indexOf(cb);
          if (index >= 0) eventCallbacks.splice(index, 1);
        };
      },
    ),
    saveExpandedSet: vi.fn(),
    startWatchFor: vi.fn(async () => undefined),
    stopWatchFor: vi.fn(async () => undefined),
  };
});

vi.mock('@/lib/fileBrowserTransport', () => ({
  fileBrowserApiFor: mocks.fileBrowserApiFor,
  isDeviceTooOldError: mocks.isDeviceTooOldError,
  onFileTreeEventFor: mocks.onFileTreeEventFor,
  startWatchFor: mocks.startWatchFor,
  stopWatchFor: mocks.stopWatchFor,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../lib/expandedStore', () => ({
  loadExpandedSet: mocks.loadExpandedSet,
  saveExpandedSet: mocks.saveExpandedSet,
}));

import { RESTORE_EXPANDED_CONCURRENCY, useFileTree, type DirEntry } from '../useFileTree';

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useFileTree refresh scheduling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir });
  });

  it('limits a directory refresh to one trailing scan during a watcher storm', async () => {
    const entries: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const pending: Array<Deferred<readonly DirEntry[]>> = [];
    mocks.listDir.mockImplementation(() => {
      if (mocks.listDir.mock.calls.length === 1) return Promise.resolve(entries);
      const request = deferred<readonly DirEntry[]>();
      pending.push(request);
      return request.promise;
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    const emitEvent = mocks.eventCallbacks[0];
    expect(emitEvent).toBeDefined();

    await act(async () => {
      emitEvent({ workdir: '/workdir', relPath: 'first.md' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    expect(mocks.listDir).toHaveBeenCalledTimes(2);

    await act(async () => {
      emitEvent({ workdir: '/workdir', relPath: 'second.md' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    pending[0].resolve(entries);
    await waitFor(() => expect(mocks.listDir).toHaveBeenCalledTimes(3));

    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        emitEvent({ workdir: '/workdir', relPath: `storm-${i}.md` });
      }
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    expect(mocks.listDir).toHaveBeenCalledTimes(3);

    await act(async () => {
      pending[1].resolve(entries);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.loadingPaths.size).toBe(0));
    expect(mocks.listDir).toHaveBeenCalledTimes(3);

    view.unmount();
  });
});

describe('useFileTree deleted expanded folders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir });
  });

  it.each([
    "Error invoking remote method 'maker:file-browser:list-dir': Error: [REMOTE_FS_UNAVAILABLE] path not found",
    "Error invoking remote method 'maker:file-browser:list-dir': Error: [REMOTE_FS_UNAVAILABLE] remote directory not found: /srv/x/gone",
  ])('collapses a restored folder that no longer exists: %s', async (message) => {
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(['gone', 'kept']));
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) =>
      relPath === 'gone' ? Promise.reject(new Error(message)) : Promise.resolve([]),
    );
    const view = renderHook(() => useFileTree({ workdir: `/workdir-gone-${message.length}` }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    // 恢复展开目录在首绘之后后台跑：等 gone 落定（失败 → 收起）再断言。
    await waitFor(() => expect(view.result.current.expanded.has('gone')).toBe(false));
    expect(view.result.current.expanded.has('kept')).toBe(true);
    expect(mocks.saveExpandedSet).toHaveBeenLastCalledWith(
      expect.any(String),
      new Set(['', 'kept']),
    );
    view.unmount();
  });

  it('keeps a folder expanded when listing fails for another reason', async () => {
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(['flaky']));
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) =>
      relPath === 'flaky' ? Promise.reject(new Error('[REMOTE_FS_UNAVAILABLE] network down')) : Promise.resolve([]),
    );
    const view = renderHook(() => useFileTree({ workdir: '/workdir-flaky' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    // 后台那次 flaky 请求发出后把微任务跑完，确认失败没有把它从展开集合里摘掉。
    await waitFor(() =>
      expect(mocks.listDir.mock.calls.some(([args]) => args.relPath === 'flaky')).toBe(true),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.result.current.expanded.has('flaky')).toBe(true);
    expect(mocks.saveExpandedSet).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('useFileTree lazy restore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir });
  });

  it('releases the first paint after the root listing and restores expanded folders in the background', async () => {
    const rootEntries: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const pending: Record<string, Deferred<readonly DirEntry[]>> = {};
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(['src', 'docs']));
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      if (relPath === '') return Promise.resolve(rootEntries);
      const request = deferred<readonly DirEntry[]>();
      pending[relPath] = request;
      return request.promise;
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir-lazy-restore' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    // 根目录已经画出来，两个已展开目录还在后台请求中，不挡首绘。
    expect(view.result.current.entries.get('')).toEqual(rootEntries);
    expect(view.result.current.entries.has('src')).toBe(false);
    expect(view.result.current.entries.has('docs')).toBe(false);
    expect(mocks.listDir.mock.calls.map(([args]) => args.relPath).sort()).toEqual(['', 'docs', 'src']);

    await act(async () => {
      pending.src.resolve([]);
      pending.docs.resolve([]);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.has('src')).toBe(true));
    expect(view.result.current.entries.has('docs')).toBe(true);
    expect(view.result.current.loadingPaths.size).toBe(0);
    view.unmount();
  });

  it('restores expanded folders with bounded concurrency', async () => {
    const dirs = Array.from({ length: RESTORE_EXPANDED_CONCURRENCY * 2 }, (_, i) => `d${i}`);
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(dirs));
    let inFlight = 0;
    let peak = 0;
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      if (relPath === '') return Promise.resolve([]);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<readonly DirEntry[]>((resolve) => {
        setTimeout(() => {
          inFlight -= 1;
          resolve([]);
        }, 0);
      });
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir-bounded-restore' }));
    await waitFor(() => expect(view.result.current.entries.size).toBe(dirs.length + 1));
    expect(peak).toBeLessThanOrEqual(RESTORE_EXPANDED_CONCURRENCY);
    view.unmount();
  });
});
