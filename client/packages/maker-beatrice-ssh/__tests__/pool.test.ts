/**
 * Pool behaviour that the file tree depends on: one handshake per host across
 * many operations, concurrent callers sharing that one connect, and a dropped
 * connection healing itself instead of surfacing as an error.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { Client } from 'ssh2';

import { SshDiagError } from '../src/ssh2/connect.js';
import { SshPool } from '../src/ssh2/pool.js';
import type { HostEntry } from '../src/hoststore.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

/** Minimal stand-in for an ssh2 Client: emits events, records `end()`. */
class FakeClient extends EventEmitter {
  ended = false;
  end(): void {
    this.ended = true;
    this.emit('close');
  }
}

function makePool(opts: { onConnect?: () => void; now?: () => number } = {}) {
  const clients: FakeClient[] = [];
  const pool = new SshPool({
    home: '/home/op',
    now: opts.now,
    connect: async () => {
      opts.onConnect?.();
      const client = new FakeClient();
      clients.push(client);
      return client as unknown as Client;
    },
  });
  return { pool, clients };
}

describe('SshPool', () => {
  it('reuses one connection across many operations', async () => {
    let connects = 0;
    const { pool } = makePool({ onConnect: () => (connects += 1) });

    for (let i = 0; i < 20; i += 1) {
      await pool.withClient(HOST, async () => i);
    }

    expect(connects).toBe(1);
    expect(pool.size()).toBe(1);
    pool.closeAll();
  });

  it('dedupes concurrent first-use onto a single connect', async () => {
    let connects = 0;
    const { pool } = makePool({ onConnect: () => (connects += 1) });

    await Promise.all(
      Array.from({ length: 8 }, () => pool.withClient(HOST, async () => 'ok')),
    );

    expect(connects).toBe(1);
    pool.closeAll();
  });

  it('evicts and retries once when the connection was already dead', async () => {
    let connects = 0;
    const { pool, clients } = makePool({ onConnect: () => (connects += 1) });

    await pool.withClient(HOST, async () => 'warm');
    // Simulate a socket dropped while idle: the client is gone but the pool
    // has not noticed yet, exactly what a NAT timeout looks like.
    clients[0].emit('close');

    const result = await pool.withClient(HOST, async () => 'healed');

    expect(result).toBe('healed');
    expect(connects).toBe(2);
    pool.closeAll();
  });

  it('does not retry terminal auth failures', async () => {
    let attempts = 0;
    const { pool } = makePool();

    await expect(
      pool.withClient(HOST, async () => {
        attempts += 1;
        throw new SshDiagError('SSH_AUTH_FAILED', 'bad key');
      }),
    ).rejects.toThrow('bad key');

    expect(attempts).toBe(1);
    pool.closeAll();
  });

  it('reaps a connection left idle past the timeout', async () => {
    let clock = 0;
    const { pool, clients } = makePool({ now: () => clock });

    await pool.withClient(HOST, async () => 'ok');
    expect(pool.size()).toBe(1);

    clock += 10 * 60_000;
    // Reach the private reaper the way the interval does.
    (pool as unknown as { reapIdle(): void }).reapIdle();

    expect(pool.size()).toBe(0);
    expect(clients[0].ended).toBe(true);
    pool.closeAll();
  });

  it('release drops a host whose credentials changed', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'ok');

    pool.release(HOST.id);

    expect(pool.size()).toBe(0);
    expect(clients[0].ended).toBe(true);
    pool.closeAll();
  });
});
