/**
 * Connection-level guarantees the pool depends on: every ssh2 connect carries a
 * keepalive so a silently dropped path is noticed, and the fields existing
 * callers rely on (`readyTimeout`) are still sent.
 *
 * `ssh2` is mocked so no socket is ever opened; the fake captures the config
 * `openClient` passes to `client.connect(...)`.
 */

import { describe, expect, it, vi } from 'vitest';

import type { HostEntry } from '../src/hoststore.js';

const ssh2Capture = vi.hoisted(() => ({
  connectOptions: null as Record<string, unknown> | null,
}));

vi.mock('ssh2', () => {
  /** Minimal Client stand-in: chainable `on`, captures `connect`, fires `ready`. */
  class FakeClient {
    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    on(event: string, fn: (...args: unknown[]) => void): this {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      for (const fn of this.listeners.get(event) ?? []) fn(...args);
      return true;
    }
    connect(opts: Record<string, unknown>): this {
      ssh2Capture.connectOptions = opts;
      queueMicrotask(() => this.emit('ready'));
      return this;
    }
    end(): void {}
  }
  return { Client: FakeClient };
});

import {
  KEEPALIVE_COUNT_MAX,
  KEEPALIVE_INTERVAL_MS,
  openClient,
  withPosixShell,
} from '../src/ssh2/connect.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

describe('openClient', () => {
  it('sends keepalive parameters alongside the existing connect fields', async () => {
    await openClient({ host: HOST, home: '/home/op', secret: 'PRIVATE KEY' });

    const opts = ssh2Capture.connectOptions;
    expect(opts).not.toBeNull();
    expect(opts).toMatchObject({
      host: '10.0.0.1',
      port: 22,
      username: 'deploy',
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    });
    // The pre-existing timeout behavior must be untouched.
    expect(opts?.readyTimeout).toBe(20_000);
    expect(KEEPALIVE_INTERVAL_MS).toBe(15_000);
    expect(KEEPALIVE_COUNT_MAX).toBe(3);
  });

  it('honors a caller-supplied connect timeout without changing keepalive', async () => {
    await openClient({ host: HOST, home: '/home/op', secret: 'PRIVATE KEY', connectTimeoutMs: 5000 });

    expect(ssh2Capture.connectOptions).toMatchObject({
      readyTimeout: 5000,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    });
  });
});

describe('withPosixShell', () => {
  it('prefixes the script with a POSIX-shell invocation', () => {
    expect(withPosixShell('cd /srv 2>/dev/null || exit 66')).toBe(
      "sh -c 'cd /srv 2>/dev/null || exit 66'",
    );
  });

  it("escapes embedded single quotes so the script survives the outer parse", () => {
    // `'a'\''b'` is how a POSIX shell carries a literal quote inside single
    // quotes; the wrapped form must still decode back to the exact script.
    const script = "grep --exclude-dir='.git' -e 'x' .";
    expect(withPosixShell(script)).toBe(
      "sh -c 'grep --exclude-dir='\\''.git'\\'' -e '\\''x'\\'' .'",
    );
  });

  it('leaves a script without quotes untouched apart from the wrap', () => {
    expect(withPosixShell("BEATRICE_FS_PIDFILE=/h/fs.pid node /h/file-service.mjs")).toContain(
      "sh -c 'BEATRICE_FS_PIDFILE=/h/fs.pid node /h/file-service.mjs'",
    );
  });
});
