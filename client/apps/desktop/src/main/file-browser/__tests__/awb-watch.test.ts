import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  AWB_WATCH_POLL_MS,
  AwbPollingWatchRegistry,
} from '../awb-watch.js';
import type { AwbDirEntry } from '../../awb/fsBridge.js';

function file(name: string, relPath = name, size = 1, mtimeMs = 1): AwbDirEntry {
  return { name, relPath, type: 'file', size, mtimeMs };
}

function dir(name: string, relPath = name): AwbDirEntry {
  return { name, relPath, type: 'directory', size: 0, mtimeMs: 1 };
}

function makeWindow(id = 1) {
  const closed: Array<() => void> = [];
  let destroyed = false;
  const window = {
    id,
    isDestroyed: () => destroyed,
    once: vi.fn((event: string, callback: () => void) => {
      if (event === 'closed') closed.push(callback);
      return window;
    }),
  } as unknown as BrowserWindow;
  return {
    window,
    close() {
      destroyed = true;
      for (const callback of closed) callback();
    },
  };
}

function setup(listTree: (workdir: string) => Promise<AwbDirEntry[]>) {
  const registry = new AwbPollingWatchRegistry({ listTree });
  return { registry, listTree };
}

describe('AwbPollingWatchRegistry', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('builds an initial tree snapshot with one RPC and without emitting events', async () => {
    const listTree = vi.fn(async () => [
      dir('src'),
      file('README.md'),
      file('index.ts', 'src/index.ts'),
    ]);
    const { registry } = setup(listTree);
    const onEvent = vi.fn();

    await registry.start(makeWindow().window, 'awb://demo', {}, onEvent);

    expect(listTree).toHaveBeenCalledTimes(1);
    expect(listTree).toHaveBeenCalledWith('awb://demo');
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('emits deterministic removals, additions, then file changes with exact event shape', async () => {
    let version = 0;
    const listTree = vi.fn(async () => {
      if (version === 0) {
        return [
          dir('old'),
          file('z.ts', 'old/z.ts'),
          file('same.ts', 'same.ts', 1, 1),
          file('swap', 'swap', 1, 1),
        ];
      }
      return [
        dir('new'),
        file('a.ts', 'new/a.ts'),
        file('same.ts', 'same.ts', 2, 2),
        dir('swap'),
        file('child.ts', 'swap/child.ts'),
      ];
    });
    const { registry } = setup(listTree);
    const onEvent = vi.fn();
    await registry.start(makeWindow().window, 'awb://demo', {}, onEvent);

    version = 1;
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);

    expect(listTree).toHaveBeenCalledTimes(2);
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      { workdir: 'awb://demo', type: 'unlink', relPath: 'old/z.ts' },
      { workdir: 'awb://demo', type: 'unlinkDir', relPath: 'old' },
      { workdir: 'awb://demo', type: 'unlink', relPath: 'swap' },
      { workdir: 'awb://demo', type: 'addDir', relPath: 'new' },
      { workdir: 'awb://demo', type: 'addDir', relPath: 'swap' },
      { workdir: 'awb://demo', type: 'add', relPath: 'new/a.ts' },
      { workdir: 'awb://demo', type: 'add', relPath: 'swap/child.ts' },
      { workdir: 'awb://demo', type: 'change', relPath: 'same.ts' },
    ]);
  });

  it('filters ignored directories, nested junk, meta, temp, and OS files from one tree', async () => {
    const listTree = vi.fn(async () => [
      dir('.git'),
      file('config', '.git/config'),
      dir('node_modules'),
      file('index.js', 'node_modules/pkg/index.js'),
      file('Foo.cs.meta'),
      file('ghost.xdt-tmp'),
      file('.DS_Store'),
      file('Thumbs.db'),
      file('visible.ts'),
    ]);
    const { registry } = setup(listTree);
    const onEvent = vi.fn();
    await registry.start(makeWindow().window, 'awb://demo', { hideMetaFiles: true }, onEvent);

    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);
    expect(listTree).toHaveBeenCalledTimes(2);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('uses fixed-delay polling so a slow scan cannot overlap the next poll', async () => {
    let active = 0;
    let maxActive = 0;
    let resolvePoll!: (entries: AwbDirEntry[]) => void;
    let call = 0;
    const listTree = vi.fn(async () => {
      call += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (call === 1) return [];
        return await new Promise<AwbDirEntry[]>((resolve) => {
          resolvePoll = resolve;
        });
      } finally {
        active -= 1;
      }
    });
    const { registry } = setup(listTree);
    await registry.start(makeWindow().window, 'awb://demo', {}, vi.fn());

    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS * 5);
    expect(listTree).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);

    resolvePoll([]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS - 1);
    expect(listTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTree).toHaveBeenCalledTimes(3);
  });

  it('retains the last successful baseline across a failed poll', async () => {
    let call = 0;
    const listTree = vi.fn(async () => {
      call += 1;
      if (call === 1) return [file('old.ts')];
      if (call === 2) throw new Error('temporary network failure');
      return [file('new.ts')];
    });
    const { registry } = setup(listTree);
    const onEvent = vi.fn();
    await registry.start(makeWindow().window, 'awb://demo', {}, onEvent);

    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);
    expect(onEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      { workdir: 'awb://demo', type: 'unlink', relPath: 'old.ts' },
      { workdir: 'awb://demo', type: 'add', relPath: 'new.ts' },
    ]);
  });

  it('STOP and window close cancel future polls independently per registry key', async () => {
    const listTree = vi.fn(async () => []);
    const { registry } = setup(listTree);
    const first = makeWindow(1);
    const second = makeWindow(2);
    await registry.start(first.window, 'awb://one', {}, vi.fn());
    await registry.start(second.window, 'awb://two', {}, vi.fn());

    registry.stop(1, 'awb://one');
    second.close();
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS * 3);

    expect(listTree).toHaveBeenCalledTimes(2);
  });
});
