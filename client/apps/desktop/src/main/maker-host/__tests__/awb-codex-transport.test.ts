/**
 * AwbCodexTransport — 只测通用 transport 骨架 (state 三态机 / pendingWrites
 * 队列 / fan-out / 幂等 close / 401 重连), 不依赖真实 codex app-server。
 * 参照 awb/__tests__/termBridge.test.ts 对 `ws` 的 mock 手法。
 *
 * connect() 内部先 `readAwbSessionCredentials()` 再 `await import('ws')`,
 * 经 vite-node 的动态 import 链条实际要跨几个 microtask 不是常数——用
 * `vi.waitFor` 轮询断言,而不是猜一个固定的 `await Promise.resolve()` 次数
 * (猜错的后果是"本地偶尔绿、CI 偶尔红"这种测不出根因的 flaky)。
 */

import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createAwbCodexTransport } from '../awb-codex-transport.js';

class FakeWebSocket extends EventEmitter {
  static instances: FakeWebSocket[] = [];

  sent: string[] = [];
  terminate = vi.fn();

  constructor(public readonly url: string, public readonly opts: { headers?: Record<string, string> }) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sent.push(data);
    cb?.();
  }

  /** Test helper: simulate the server accepting the handshake. */
  open(): void {
    this.emit('open');
  }
}

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, default: FakeWebSocket }));

vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example',
    nodeAccessToken: 'token-1',
    nodeId: 'node-1',
    operator: 'op-1',
  }),
}));

const refreshAwbSession = vi.fn(async () => {});
vi.mock('../../awb/controlPlane.js', () => ({
  refreshAwbSession: () => refreshAwbSession(),
}));

type TestLogger = {
  debug: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  child: () => TestLogger;
};

function makeLogger(): TestLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => makeLogger(),
  };
}

function latestSocket(): FakeWebSocket {
  const last = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!last) throw new Error('fake socket was never constructed');
  return last;
}

async function openTransport() {
  const transport = createAwbCodexTransport({ logger: makeLogger() });
  const ws = await vi.waitFor(() => latestSocket());
  return { transport, ws };
}

/** Drive the fake socket to 'open' and wait for the transport to observe it. */
async function openAndSettle() {
  const { transport, ws } = await openTransport();
  ws.open();
  await vi.waitFor(() => {
    if (ws.listenerCount('message') === 0) throw new Error('transport has not wired message handler yet');
  });
  return { transport, ws };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  refreshAwbSession.mockClear();
});

describe('createAwbCodexTransport', () => {
  it('连上 Server 时带 Bearer token 打到 /codex-app-server', async () => {
    const { ws } = await openTransport();
    expect(ws.url).toBe('ws://node.example/codex-app-server');
    expect(ws.opts.headers?.Authorization).toBe('Bearer token-1');
  });

  it('connecting 期间 writeLine 排队, open 后一次性 drain', async () => {
    const { transport, ws } = await openTransport();

    const p1 = transport.writeLine('{"a":1}');
    const p2 = transport.writeLine('{"a":2}');
    // 还没 open, 不该发出去。
    expect(ws.sent).toHaveLength(0);

    ws.open();
    await expect(p1).resolves.toBeUndefined();
    await expect(p2).resolves.toBeUndefined();
    expect(ws.sent).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('open 之后 writeLine 直接发送,不再排队', async () => {
    const { transport, ws } = await openAndSettle();
    await transport.writeLine('{"b":1}');
    expect(ws.sent).toEqual(['{"b":1}']);
  });

  it('onLine 按行拆分多行消息, 支持多个 handler fan-out', async () => {
    const { transport, ws } = await openAndSettle();

    const seenA: string[] = [];
    const seenB: string[] = [];
    transport.onLine((line) => seenA.push(line));
    transport.onLine((line) => seenB.push(line));

    ws.emit('message', Buffer.from('{"x":1}\n{"x":2}'));

    expect(seenA).toEqual(['{"x":1}', '{"x":2}']);
    expect(seenB).toEqual(['{"x":1}', '{"x":2}']);
  });

  it('对端关闭 ws 后触发 onClose, 之后 writeLine 一律 reject', async () => {
    const { transport, ws } = await openAndSettle();

    const closes: string[] = [];
    transport.onClose((info) => closes.push(info.reason));

    ws.emit('close', 1006, Buffer.alloc(0));

    expect(closes).toHaveLength(1);
    await expect(transport.writeLine('{"c":1}')).rejects.toThrow(/after close/);
  });

  it('close() 是幂等的 —— 第二次调用不会再触发一次 onClose', async () => {
    const { transport, ws } = await openAndSettle();

    const closes: string[] = [];
    transport.onClose(() => closes.push('x'));

    await transport.close('manual close 1');
    await transport.close('manual close 2');

    expect(closes).toHaveLength(1);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });

  it('401 时刷新一次 node token 并用新 socket 重连', async () => {
    const { ws: firstWs } = await openTransport();

    firstWs.emit('unexpected-response', {}, { statusCode: 401 });

    await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
    expect(refreshAwbSession).toHaveBeenCalledTimes(1);
    expect(firstWs.terminate).toHaveBeenCalled();
  });
});
