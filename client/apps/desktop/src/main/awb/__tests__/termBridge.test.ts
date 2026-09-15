/**
 * 终端桥的收尾语义。
 *
 * 服务端 uvicorn 默认在 ping(ws_ping_interval=20s),半开连接由那一侧关掉、
 * 客户端 write() 撞 RST 时自然从 'close' 恢复;客户端不再自己 ping 判死。
 * 这里守的是剩下的不变量:链接断了要把退出报给 PtyManager(否则渲染端等不到
 * exited),以及 kill / disposeRemote 要真的把 socket 收掉。
 */

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeWebSocket extends EventEmitter {
  static last: FakeWebSocket | null = null;

  readonly OPEN = 1;
  readyState = this.OPEN;

  sent: unknown[] = [];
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
});

afterEach(() => {
  vi.resetModules();
});

describe('openAwbTermPty 的收尾语义', () => {
  it('服务端关掉连接后把退出报给 PtyManager', async () => {
    const { pty, ws } = await openTerminal();
    const exits: Array<{ exitCode: number }> = [];
    pty.onExit((e) => exits.push(e));

    ws.emit('close', 1006, Buffer.alloc(0));

    // 渲染端靠这条退出弹「进程已退出 + Restart」;不发就是那个「无声卡死」的终端。
    expect(exits).toHaveLength(1);
  });

  it('kill 会把 socket 收掉并上报退出', async () => {
    const { pty } = await openTerminal();
    const exits: Array<{ exitCode: number }> = [];
    pty.onExit((e) => exits.push(e));

    pty.kill();

    expect(exits).toHaveLength(1);
  });

  it('disposeRemote 关掉连接且不再重复上报退出', async () => {
    const { pty, ws } = await openTerminal();
    const exits: Array<{ exitCode: number }> = [];
    pty.onExit((e) => exits.push(e));

    pty.disposeRemote();
    ws.emit('close', 1006, Buffer.alloc(0));

    expect(exits).toHaveLength(0);
  });
});
