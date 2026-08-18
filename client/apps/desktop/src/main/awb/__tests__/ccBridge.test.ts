import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { wsToDuplex } from '../ccBridge.js';

class FakeWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;

  send(_data: unknown, callback?: (err?: Error) => void): void {
    callback?.();
  }

  close(): void {}

  terminate = vi.fn();
}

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
