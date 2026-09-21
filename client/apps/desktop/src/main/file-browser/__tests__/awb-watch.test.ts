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

import { AwbWebSocketWatchRegistry } from '../awb-watch.js';
import { awbListDir } from '../../awb/fsBridge.js';
import { refreshAwbSession } from '../../awb/controlPlane.js';
import { BrowserWindow } from 'electron';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  close = vi.fn();
  terminate = vi.fn();
  send = vi.fn();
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

function wsFactory(sockets: FakeSocket[]) {
  return vi.fn((_url: string, _headers: Record<string, string>) => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
}

/** 走完 start() 里 connect 的 await factory + listener 注册,握手仍悬着。 */
/**
 * 调 start() 并让 connect 里的 `await socketFactory` 完成(事件监听器已挂上)。
 * 返回包装对象而非裸 promise:async 函数 return 一个 promise 会被展平,
 * `await helper()` 就成了 await start() 本身 —— open 之前互相等死。
 */
async function armedStart(
  registry: AwbWebSocketWatchRegistry,
  window: BrowserWindow,
  onEvent: (event: unknown) => void,
): Promise<{ pending: Promise<void> }> {
  const pending = registry.start(window, 'awb://demo', {}, onEvent as never);
  await Promise.resolve();
  return { pending };
}

describe('AwbWebSocketWatchRegistry watch errors', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * 服务器没有 /fs/watch 能力(旧节点):Starlette 对不存在的 WebSocket 路由回
   * 403(区别于 HTTP 路径的 404),Nginx 反代未放行时可能 404/405 —— 三者同判。
   * 判据:稳定 UNSUPPORTED(不重连),且全树轮询已删除(60 秒内零 fs_list、零新连接)。
   */
  for (const statusCode of [403, 404, 405]) {
    it(`rejects start with stable UNSUPPORTED on ${statusCode} and never falls back to polling`, async () => {
      const sockets: FakeSocket[] = [];
      const factory = wsFactory(sockets);
      const registry = new AwbWebSocketWatchRegistry(factory as never);
      const { window } = makeWindow(9);
      const onEvent = vi.fn();
      // 旧实现降级轮询时经 BrowserWindow.fromId 找窗口;stub 默认返回 null 会让
      // 降级链路空转、轮询断言失真。这里让 fromId 返回真窗口,旧实现会真的
      // 起轮询、本测试对旧实现才红得扎实。
      const fromIdSpy = vi.spyOn(BrowserWindow, 'fromId').mockReturnValue(window);

      const { pending } = await armedStart(registry, window, onEvent);
      sockets[0].emit('unexpected-response', undefined, { statusCode });
      // 旧实现 start() 吞掉 connect 错误并降级轮询 → promise resolve 且永不 reject;
      // 这里用 race 限定:新实现必须在该微任务窗口内以 UNSUPPORTED reject。
      const verdict = await Promise.race([
        pending.then(
          () => 'resolved' as const,
          (err: unknown) => ({ rejected: err }) as const,
        ),
        (async () => {
          for (let i = 0; i < 500; i += 1) await Promise.resolve();
          return 'still-pending' as const;
        })(),
      ]);
      expect(verdict).toMatchObject({ rejected: { code: 'UNSUPPORTED' } });

      // 轮询删除的结构断言:窗口最小化/空闲 60 秒,不再产生任何周期 fs_list RPC,
      // 也不进入重连循环(工厂只建过 1 个 socket)。
      await vi.advanceTimersByTimeAsync(60_000);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(awbListDir).not.toHaveBeenCalled();
      expect(onEvent).not.toHaveBeenCalled();
      fromIdSpy.mockRestore();
    });
  }

  it('a start after UNSUPPORTED reconnects instead of reusing a dead entry', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const first = makeWindow(11);
    const { pending: rejected } = await armedStart(registry, first.window, vi.fn());
    sockets[0].emit('unexpected-response', undefined, { statusCode: 403 });
    await Promise.race([
      rejected.catch(() => undefined),
      (async () => {
        for (let i = 0; i < 500; i += 1) await Promise.resolve();
      })(),
    ]);

    // 服务端升级后重新 start(换窗口重挂 / 重新打开文件树):允许再次建连。
    const second = makeWindow(12);
    const retry = registry.start(second.window, 'awb://demo', {}, vi.fn() as never);
    await Promise.resolve();
    expect(sockets.length).toBe(2);
    sockets[1].emit('open');
    await retry;
  });

  it('still reconnects on a transient 5xx rejection', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(10);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('unexpected-response', undefined, { statusCode: 503 });
    await Promise.race([
      pending.catch(() => undefined),
      (async () => {
        for (let i = 0; i < 500; i += 1) await Promise.resolve();
      })(),
    ]);
    await vi.advanceTimersByTimeAsync(60_000);

    // 503 是瞬态:按既有退避重连,不被误判成能力缺失。
    expect(factory.mock.calls.length).toBeGreaterThan(1);
  });

  it('keeps the existing reconnect backoff for an abnormal socket close', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(13);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('open');
    await pending;
    expect(factory).toHaveBeenCalledTimes(1);

    sockets[0].emit('close', 1006);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(factory.mock.calls.length).toBeGreaterThan(1);
  });

  it('refreshes the session then reconnects on a 4401 auth close', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(14);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('open');
    await pending;

    sockets[0].emit('close', 4401);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshAwbSession).toHaveBeenCalled();
    expect(factory.mock.calls.length).toBeGreaterThan(1);
  });

  it('stop tears the socket down and no reconnect fires afterwards', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(15);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('open');
    await pending;

    registry.stop(window.id, 'awb://demo');
    expect(sockets[0].close).toHaveBeenCalled();
    const callsAtStop = factory.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory.mock.calls.length).toBe(callsAtStop);
  });
});
