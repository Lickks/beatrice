/**
 * remotefs transport selection: RPC when the daemon is up, otherwise the
 * existing shell path. Never fall back to SFTP for readFile/writeFile.
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Client } from 'ssh2';

import type { HostEntry } from '../src/hoststore.js';
import { SshPool } from '../src/ssh2/pool.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

class FileServiceRpcError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.name = 'FileServiceRpcError';
    this.code = code;
  }
}

const lifecycle = vi.hoisted(() => ({
  enabled: false,
  client: null as {
    isDead: boolean;
    request: (method: string, params: unknown) => Promise<unknown>;
  } | null,
  getCalls: 0,
  markCalls: [] as string[],
  getFileServiceClient: async () => {
    lifecycle.getCalls += 1;
    return lifecycle.client;
  },
  isFileserviceEnabled: () => lifecycle.enabled,
  markRpcDead: (hostId: string) => {
    lifecycle.markCalls.push(hostId);
    lifecycle.client = null;
  },
  resetFileserviceState: () => {},
  setFileserviceEnabledForTests: (value: boolean | null) => {
    lifecycle.enabled = value === true;
  },
}));

vi.mock('../src/fileservice/lifecycle.js', () => ({
  getFileServiceClient: lifecycle.getFileServiceClient,
  isFileserviceEnabled: lifecycle.isFileserviceEnabled,
  markRpcDead: lifecycle.markRpcDead,
  resetFileserviceState: lifecycle.resetFileserviceState,
  setFileserviceEnabledForTests: lifecycle.setFileserviceEnabledForTests,
}));

import { setFileserviceEnabledForTests } from '../src/fileservice/lifecycle.js';
import { readFile } from '../src/ssh2/remotefs.js';

const SHELL_MARKER = /__beatrice_[a-z0-9]+__/;

class FakeShellStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  script: Array<{ stdout?: string; rc?: number }> = [];

  write(data: string): void {
    this.writes.push(data);
    const id = SHELL_MARKER.exec(data)?.[0];
    if (!id) return;
    const step = this.script.length ? this.script.shift() : { rc: 0 };
    queueMicrotask(() => {
      if (step?.stdout) this.emit('data', Buffer.from(step.stdout, 'utf8'));
      this.emit('data', Buffer.from(`\n${id}${step?.rc ?? 0}\n`));
      this.stderr.emit('data', Buffer.from(`\n${id}\n`));
    });
  }
  end(): void {}
  destroy(): void {
    queueMicrotask(() => this.emit('close'));
  }
}

/**
 * `open()` execs `echo "$SHELL"` first to pick the login command (see
 * command-shell.ts's `resolveLoginCommand`) before it execs the real
 * persistent shell — answer that probe out of band so it never lands in
 * `stream.writes`/consumes a queued script entry.
 */
function fakeShellProbe(): EventEmitter & { stderr: EventEmitter } {
  const probe = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
  probe.stderr = new EventEmitter();
  queueMicrotask(() => {
    probe.emit('data', Buffer.from('/bin/bash\n'));
    probe.emit('close');
  });
  return probe;
}

function makeFakeShellClient(stream: FakeShellStream) {
  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  client.end = () => client.emit('close');
  client.exec = (
    command: string,
    _opts: unknown,
    cb: (err: Error | null, s: unknown) => void,
  ) => cb(null, command === 'echo "$SHELL"' ? fakeShellProbe() : stream);
  return client as unknown as Client;
}

function poolWithShell(stream: FakeShellStream): SshPool {
  return new SshPool({ home: '/home/op', connect: async () => makeFakeShellClient(stream) });
}

const GNU_PROBE = { stdout: 'GNU 1 2\n', rc: 0 };

function cannedRead(content: string, mtime = 1700000000) {
  const buf = Buffer.from(content, 'utf8');
  return {
    path: '/srv/app/hello.txt',
    content,
    size: buf.length,
    mtime,
    truncated: false,
  };
}

function queueShellRead(stream: FakeShellStream, content: string): void {
  const buf = Buffer.from(content, 'utf8');
  stream.script = [
    { rc: 0 },
    GNU_PROBE,
    { stdout: `OK ${buf.length} 1700000000\n${buf.toString('base64')}\n`, rc: 0 },
  ];
}

beforeEach(() => {
  lifecycle.enabled = false;
  lifecycle.client = null;
  lifecycle.getCalls = 0;
  lifecycle.markCalls = [];
});

afterEach(() => {
  setFileserviceEnabledForTests(null);
});

describe('remotefs transport', () => {
  it('RPC 可用: readFile 走 rpc 且不跑 shell 脚本', async () => {
    setFileserviceEnabledForTests(true);
    const canned = cannedRead('hello from rpc\n');
    const methods: string[] = [];
    lifecycle.client = {
      isDead: false,
      request: async (method) => {
        methods.push(method);
        return canned;
      },
    };
    const stream = new FakeShellStream();
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/hello.txt', { maxBytes: 100 });

    expect(result.transport).toBe('rpc');
    expect(result.content).toBe('hello from rpc\n');
    expect(methods).toEqual(['readFile']);
    expect(stream.writes).toHaveLength(0);
    pool.closeAll();
  });

  it('安装失败降级到 shell: getFileServiceClient 返回 null 时走现有 shell', async () => {
    setFileserviceEnabledForTests(true);
    lifecycle.client = null;
    const stream = new FakeShellStream();
    queueShellRead(stream, 'hello world\n');
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/hello.txt');

    expect(result.transport).toBe('shell');
    expect(result.content).toBe('hello world\n');
    expect(lifecycle.getCalls).toBe(1);
    expect(stream.writes.length).toBeGreaterThan(0);
    expect(stream.writes.some((w) => w.includes('head -c'))).toBe(true);
    pool.closeAll();
  });

  it('开关关闭降级到 shell: 即使假 client 能用也不走 rpc', async () => {
    setFileserviceEnabledForTests(false);
    let requested = 0;
    lifecycle.client = {
      isDead: false,
      request: async () => {
        requested += 1;
        return cannedRead('should not be used\n');
      },
    };
    const stream = new FakeShellStream();
    queueShellRead(stream, 'from shell\n');
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/hello.txt');

    expect(result.transport).toBe('shell');
    expect(result.content).toBe('from shell\n');
    expect(lifecycle.getCalls).toBe(0);
    expect(requested).toBe(0);
    pool.closeAll();
  });

  it('RPC 中途断开降级: CHANNEL_CLOSED 后改走 shell 成功', async () => {
    setFileserviceEnabledForTests(true);
    lifecycle.client = {
      isDead: false,
      request: async () => {
        throw new FileServiceRpcError('CHANNEL_CLOSED', 'channel closed');
      },
    };
    const stream = new FakeShellStream();
    queueShellRead(stream, 'recovered via shell\n');
    const pool = poolWithShell(stream);

    const result = await readFile(pool, HOST, '/srv/app/hello.txt');

    expect(result.transport).toBe('shell');
    expect(result.content).toBe('recovered via shell\n');
    expect(lifecycle.markCalls).toEqual(['web-1']);
    pool.closeAll();
  });
});
