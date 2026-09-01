import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BRIDGE_PING_INTERVAL_MS,
  BRIDGE_PONG_MISS_LIMIT,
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

    ws.emit('close', 1000, Buffer.alloc(0));
    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS * 2);
    expect(ws.ping).toHaveBeenCalledTimes(1);
  });

  it('stays alive on data frames alone, even if no pong ever comes back', () => {
    vi.useFakeTimers();
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    // 出字期间的真实形态:业务帧源源不断,pong 排在它们后面一直没轮到。
    // 数据还在哗哗地来却把桥拆掉,是这条链路最主要的误杀来源。
    for (let i = 0; i < BRIDGE_PONG_MISS_LIMIT + 3; i += 1) {
      vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
      ws.emit('message', Buffer.from('{}'));
    }

    expect(ws.terminate).not.toHaveBeenCalled();
  });

  it('terminates only after the miss limit of fully silent cycles', () => {
    vi.useFakeTimers();
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    for (let i = 0; i <= BRIDGE_PONG_MISS_LIMIT; i += 1) {
      expect(ws.terminate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    }

    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });

  it('forgets earlier misses once anything arrives', () => {
    vi.useFakeTimers();
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS * 2);
    ws.emit('pong');

    // 计数已清零,再安静两轮也还不到判死线。
    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS * 2);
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
