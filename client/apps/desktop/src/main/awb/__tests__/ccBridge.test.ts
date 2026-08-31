import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BRIDGE_PING_INTERVAL_MS,
  BRIDGE_PING_TIMEOUT_MS,
  attachBridgeHeartbeat,
  isAwbCcMgrUnauthorizedPayload,
  waitForAwbCcMgrPostOpen,
  watchAwbCcMgrAuthKick,
  wsToDuplex,
} from '../ccBridge.js';

class FakeWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;

  send(_data: unknown, callback?: (err?: Error) => void): void {
    callback?.();
  }

  close(): void {}

  ping = vi.fn();

  terminate = vi.fn();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('wsToDuplex', () => {
  it('turns a 4410 close reason into the stream error', async () => {
    const ws = new FakeWebSocket();
    const stream = wsToDuplex(ws);
    const error = new Promise<Error>((resolve) => stream.once('error', resolve));

    ws.emit('close', 4410, Buffer.from('cc-mgr daemon failed to start'));

    await expect(error).resolves.toMatchObject({ message: 'cc-mgr daemon failed to start' });
  });

  it('keeps old servers with an empty close reason compatible', async () => {
    const ws = new FakeWebSocket();
    const stream = wsToDuplex(ws);
    const close = new Promise<void>((resolve) => stream.once('close', resolve));

    ws.emit('close', 4410, Buffer.alloc(0));

    await close;
    expect(stream.errored).toBeNull();
  });
});

describe('attachBridgeHeartbeat', () => {
  it('sends protocol pings and stops after close', () => {
    vi.useFakeTimers();
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    ws.emit('pong');

    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    expect(ws.terminate).not.toHaveBeenCalled();

    ws.emit('close', 1000, Buffer.alloc(0));
    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS * 2);
    expect(ws.ping).toHaveBeenCalledTimes(1);
  });

  it('terminates the socket only after two consecutive missed pongs', () => {
    vi.useFakeTimers();
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    // 第一轮丢 pong 只记账:拆桥会连带取消正在准备中的消息,代价远大于晚 25 秒发现。
    expect(ws.terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS - BRIDGE_PING_TIMEOUT_MS);
    expect(ws.ping).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });

  it('forgets an isolated missed pong once the link answers again', () => {
    vi.useFakeTimers();
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    expect(ws.terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS - BRIDGE_PING_TIMEOUT_MS);
    ws.emit('pong');
    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    // 计数已经清零,这次又是第一轮 miss。
    expect(ws.terminate).not.toHaveBeenCalled();
  });

  it('does not count a missed pong when the local process was frozen', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-29T17:44:00.000Z'));
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    // 主进程被同步操作堵住:定时器到期时挂钟已经过去远超超时窗口,pong 还躺在
    // socket 缓冲区里没被读出来。这种情况不算链路故障。
    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    vi.setSystemTime(new Date('2026-08-29T17:44:55.000Z'));
    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    expect(ws.terminate).not.toHaveBeenCalled();

    // 冻结那轮没记 miss,所以下一轮真丢 pong 时仍然只是第一次。
    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS - BRIDGE_PING_TIMEOUT_MS);
    vi.setSystemTime(new Date('2026-08-29T17:45:25.000Z'));
    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    expect(ws.terminate).not.toHaveBeenCalled();
  });
});

describe('isAwbCcMgrUnauthorizedPayload', () => {
  it('recognizes the node 4401 kick JSON', () => {
    expect(
      isAwbCcMgrUnauthorizedPayload('{"error":"unauthorized","code":"auth_required"}'),
    ).toBe(true);
    expect(isAwbCcMgrUnauthorizedPayload(Buffer.from('{"code":"auth_required"}'))).toBe(true);
    expect(isAwbCcMgrUnauthorizedPayload('{"type":"response","id":1}')).toBe(false);
  });
});

describe('waitForAwbCcMgrPostOpen', () => {
  it('treats an immediate auth_required message as unauthorized', async () => {
    const ws = new FakeWebSocket();
    const pending = waitForAwbCcMgrPostOpen(ws, { settleMs: 50 });
    ws.emit('message', '{"error":"unauthorized","code":"auth_required"}');
    await expect(pending).resolves.toEqual({ kind: 'unauthorized' });
  });

  it('treats close 4401 as unauthorized', async () => {
    const ws = new FakeWebSocket();
    const pending = waitForAwbCcMgrPostOpen(ws, { settleMs: 50 });
    ws.emit('close', 4401, Buffer.from(''));
    await expect(pending).resolves.toEqual({ kind: 'unauthorized' });
  });

  it('is ready when the socket stays open', async () => {
    const ws = new FakeWebSocket();
    await expect(waitForAwbCcMgrPostOpen(ws, { settleMs: 20 })).resolves.toEqual({ kind: 'ready' });
  });

  it('still sees 4401 when the kick happens before settle starts', async () => {
    const ws = new FakeWebSocket();
    const watch = watchAwbCcMgrAuthKick(ws);
    ws.emit('close', 4401, Buffer.from(''));
    await expect(watch.settle(20)).resolves.toEqual({ kind: 'unauthorized' });
  });
});
