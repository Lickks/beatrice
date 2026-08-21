import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BRIDGE_PING_INTERVAL_MS,
  BRIDGE_PING_TIMEOUT_MS,
  attachBridgeHeartbeat,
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

  it('terminates the socket when a ping gets no pong', () => {
    vi.useFakeTimers();
    const ws = new FakeWebSocket();
    attachBridgeHeartbeat(ws);

    vi.advanceTimersByTime(BRIDGE_PING_INTERVAL_MS);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BRIDGE_PING_TIMEOUT_MS);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });
});
