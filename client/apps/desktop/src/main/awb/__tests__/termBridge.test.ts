/**
 * 终端桥的断线检测。
 *
 * 这条桥曾经完全没有心跳:半开连接(VPN 重连 / NAT 重绑定 / 中间设备掐长连接)
 * 之后 readyState 一直是 OPEN,write() 把按键原样 send 进死管子,用户看到的是
 * 「敲一个字母,终端不动了」—— 没有报错、没有退出提示、永远不恢复。
 *
 * 这里守的就是那条不变量:安静到判死线要 terminate,并且要把退出报上去,让
 * 渲染端能弹「进程已退出 + Restart」。没有这条用例,把心跳删掉不会有任何东西变红。
 */

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BRIDGE_PING_INTERVAL_MS, BRIDGE_PONG_MISS_LIMIT } from '../ccBridge.js';

class FakeWebSocket extends EventEmitter {
  static last: FakeWebSocket | null = null;

  readonly OPEN = 1;
  readyState = this.OPEN;

  sent: unknown[] = [];
  ping = vi.fn();
  terminate = vi.fn();
  close = vi.fn();

  constructor(..._args: unknown[]) {
    super();
    FakeWebSocket.last = this;
    // 服务端 accept 后立刻发 ready;用微任务模拟,openAwbTermPty 才能 resolve。
    queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'ready', pid: 42 }), false));
  }

  send(data: unknown): void {
    this.sent.push(data);
  }
}

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, default: FakeWebSocket }));

vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example',
    nodeAccessToken: 'token',
  }),
}));

vi.mock('../controlPlane.js', () => ({
  refreshAwbSession: vi.fn(async () => {}),
}));

vi.mock('../logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

async function openTerminal() {
  const { openAwbTermPty } = await import('../termBridge.js');
  const pty = await openAwbTermPty({ workspace: 'default', cols: 80, rows: 24 });
  const ws = FakeWebSocket.last;
  if (!ws) throw new Error('fake socket was never constructed');
  return { pty, ws };
}

beforeEach(() => {
  FakeWebSocket.last = null;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe('openAwbTermPty 的断线检测', () => {
  it('连接安静下来就 ping,不是干等着', async () => {
    const { ws } = await openTerminal();

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);

    expect(ws.ping).toHaveBeenCalledTimes(1);
  });

  it('输出还在来的时候不误杀', async () => {
    const { ws } = await openTerminal();

    for (let i = 0; i < BRIDGE_PONG_MISS_LIMIT + 3; i += 1) {
      vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
      ws.emit('message', Buffer.from('shell output'), true);
    }

    expect(ws.terminate).not.toHaveBeenCalled();
  });

  it('连续安静到判死线后拆连接,并把退出报上去', async () => {
    const { pty, ws } = await openTerminal();
    const exits: Array<{ exitCode: number }> = [];
    pty.onExit((e) => exits.push(e));

    for (let i = 0; i <= BRIDGE_PONG_MISS_LIMIT; i += 1) {
      vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    }
    expect(ws.terminate).toHaveBeenCalledTimes(1);

    // terminate 之后 ws 会发 close,退出必须传到 PtyManager,
    // 否则渲染端等不到 exited,还是那个「无声卡死」的终端。
    ws.emit('close', 1006, Buffer.alloc(0));

    expect(exits).toHaveLength(1);
  });

  it('终端被关掉后不再 ping,也不会再报一次假断线', async () => {
    const { pty, ws } = await openTerminal();

    pty.disposeRemote();
    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS * (BRIDGE_PONG_MISS_LIMIT + 2));

    expect(ws.ping).not.toHaveBeenCalled();
    expect(ws.terminate).not.toHaveBeenCalled();
  });
});
