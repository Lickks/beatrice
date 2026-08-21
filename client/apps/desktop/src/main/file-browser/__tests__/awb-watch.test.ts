import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example:8788',
    nodeAccessToken: 'tok',
  }),
  onAwbSessionCredentialsChanged: () => () => {},
  readAwbCredentialsGeneration: () => 0,
}));
vi.mock('../../awb/controlPlane.js', () => ({ refreshAwbSession: vi.fn(async () => ({})) }));
vi.mock('../../awb/fsBridge.js', () => ({
  awbListDir: vi.fn(async () => []),
  awbWorkdirScope: () => ({ workspace: 'demo', rel: '' }),
}));

import {
  AWB_WATCH_POLL_MS,
  AwbPollingWatchRegistry,
  AwbWebSocketWatchRegistry,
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

function setup(listDir: (workdir: string, relPath?: string) => Promise<AwbDirEntry[]>) {
  const registry = new AwbPollingWatchRegistry({ listDir });
  return { registry, listDir };
}

describe('AwbPollingWatchRegistry', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('builds an initial recursive baseline without emitting events', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (!relPath) return [dir('src'), file('README.md')];
      if (relPath === 'src') return [file('index.ts', 'src/index.ts')];
      return [];
    });
    const { registry } = setup(listDir);
    const onEvent = vi.fn();

    await registry.start(makeWindow().window, 'awb://demo', {}, onEvent);

    expect(listDir.mock.calls.map((call) => call[1] ?? '')).toEqual(['', 'src']);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('emits deterministic removals, additions, then file changes with exact event shape', async () => {
    let version = 0;
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (!relPath) {
        return version === 0
          ? [dir('old'), file('same.ts', 'same.ts', 1, 1), file('swap', 'swap', 1, 1)]
          : [dir('new'), file('same.ts', 'same.ts', 2, 2), dir('swap')];
      }
      if (relPath === 'old') return [file('z.ts', 'old/z.ts')];
      if (relPath === 'new') return [file('a.ts', 'new/a.ts')];
      if (relPath === 'swap') return version === 0 ? [] : [file('child.ts', 'swap/child.ts')];
      return [];
    });
    const { registry } = setup(listDir);
    const onEvent = vi.fn();
    await registry.start(makeWindow().window, 'awb://demo', {}, onEvent);

    version = 1;
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);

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

  it('does not descend ignored directories and filters meta, temp, and OS junk files', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (!relPath) {
        return [
          dir('.git'),
          dir('node_modules'),
          file('Foo.cs.meta'),
          file('ghost.xdt-tmp'),
          file('.DS_Store'),
          file('Thumbs.db'),
          file('visible.ts'),
        ];
      }
      throw new Error(`ignored directory was traversed: ${relPath}`);
    });
    const { registry } = setup(listDir);
    const onEvent = vi.fn();
    await registry.start(makeWindow().window, 'awb://demo', { hideMetaFiles: true }, onEvent);

    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);
    expect(listDir).toHaveBeenCalledTimes(2);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('uses fixed-delay polling so a slow scan cannot overlap the next poll', async () => {
    let active = 0;
    let maxActive = 0;
    let resolvePoll!: (entries: AwbDirEntry[]) => void;
    let call = 0;
    const listDir = vi.fn(async () => {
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
    const { registry } = setup(listDir);
    await registry.start(makeWindow().window, 'awb://demo', {}, vi.fn());

    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS);
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS * 5);
    expect(listDir).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);

    resolvePoll([]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS - 1);
    expect(listDir).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listDir).toHaveBeenCalledTimes(3);
  });

  it('retains the last successful baseline across a failed poll', async () => {
    let call = 0;
    const listDir = vi.fn(async () => {
      call += 1;
      if (call === 1) return [file('old.ts')];
      if (call === 2) throw new Error('temporary network failure');
      return [file('new.ts')];
    });
    const { registry } = setup(listDir);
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
    const listDir = vi.fn(async () => []);
    const { registry } = setup(listDir);
    const first = makeWindow(1);
    const second = makeWindow(2);
    await registry.start(first.window, 'awb://one', {}, vi.fn());
    await registry.start(second.window, 'awb://two', {}, vi.fn());

    registry.stop(1, 'awb://one');
    second.close();
    await vi.advanceTimersByTimeAsync(AWB_WATCH_POLL_MS * 3);

    expect(listDir).toHaveBeenCalledTimes(2);
  });
});

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  close = vi.fn();
  terminate = vi.fn();
  send = vi.fn();
}

describe('AwbWebSocketWatchRegistry legacy fallback', () => {
  it('treats 403 as an old node (missing /fs/watch route) and does not reconnect-loop', async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const factory = vi.fn((_url: string, _headers: Record<string, string>) => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(9);
    const onEvent = vi.fn();

    const pending = registry.start(window, 'awb://demo', {}, onEvent);
    await Promise.resolve(); // 跑完 connect 的 await factory + listener 注册
    sockets[0].emit('unexpected-response', undefined, { statusCode: 403 });
    await pending;
    await vi.advanceTimersByTimeAsync(60_000);

    // 403 命中"旧节点"判定:不再按网络错误指数退避重连(工厂只建过 1 个 socket)。
    expect(factory).toHaveBeenCalledTimes(1);
    expect(onEvent).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('still reconnects on a transient 5xx rejection', async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const factory = vi.fn((_url: string, _headers: Record<string, string>) => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(10);

    const pending = registry.start(window, 'awb://demo', {}, vi.fn());
    await Promise.resolve();
    sockets[0].emit('unexpected-response', undefined, { statusCode: 503 });
    await pending;
    await vi.advanceTimersByTimeAsync(60_000);

    // 503 是瞬态:应重连,而不是被误判成旧节点降级。
    expect(factory.mock.calls.length).toBeGreaterThan(1);
    vi.useRealTimers();
  });
});
