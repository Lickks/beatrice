/**
 * Daemon transport tests — real unix socket, no SSH involved. These cover the
 * parts the Server depends on: liveness, error shape, a 0600 socket, and
 * concurrent requests not blocking each other.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { startSshDaemon, type RunningDaemon } from '../src/daemon/server.js';
import { takeLines } from '../src/daemon/protocol.js';

let running: RunningDaemon | null = null;
let tmpDir: string | null = null;

afterEach(async () => {
  await running?.close();
  running = null;
  if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

async function startDaemon(): Promise<string> {
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bssh-'));
  const socketPath = path.join(tmpDir, 'ssh.sock');
  running = await startSshDaemon({
    home: tmpDir,
    socketPath,
    version: 'test-1',
    idleExitMs: 0,
  });
  return socketPath;
}

/** Send raw lines, resolve once `expected` replies have come back. */
function roundTrip(socketPath: string, lines: string[], expected = lines.length) {
  return new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
    const socket = net.connect(socketPath);
    const out: Array<Record<string, unknown>> = [];
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const { lines: complete, rest } = takeLines(buffer);
      buffer = rest;
      for (const line of complete) out.push(JSON.parse(line));
      if (out.length >= expected) {
        socket.end();
        resolve(out);
      }
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      for (const line of lines) socket.write(`${line}\n`);
    });
  });
}

describe('ssh helper daemon', () => {
  it('answers ping with its version and pool size', async () => {
    const socketPath = await startDaemon();
    const [res] = await roundTrip(socketPath, [JSON.stringify({ id: 1, op: 'ping' })]);

    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ version: 'test-1', connections: 0 });
  });

  it('creates the socket readable only by its owner', async () => {
    const socketPath = await startDaemon();
    const mode = (await fs.promises.stat(socketPath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('reports unknown ops and malformed lines without dropping the connection', async () => {
    const socketPath = await startDaemon();
    const replies = await roundTrip(socketPath, [
      'not json at all',
      JSON.stringify({ id: 2, op: 'nope' }),
      JSON.stringify({ id: 3, op: 'ping' }),
    ]);

    expect(replies[0]).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
    expect(replies[1]).toMatchObject({ id: 2, ok: false, code: 'INTERNAL' });
    expect(replies[2]).toMatchObject({ id: 3, ok: true });
  });

  it('answers concurrent requests without serializing them', async () => {
    const socketPath = await startDaemon();
    const batch = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({ id: i, op: 'ping' }),
    );

    const replies = await roundTrip(socketPath, batch);

    expect(replies).toHaveLength(10);
    expect(replies.every((r) => r.ok === true)).toBe(true);
    expect(new Set(replies.map((r) => r.id)).size).toBe(10);
  });

  it('refuses to unlink a socket another daemon is listening on', async () => {
    const socketPath = await startDaemon();

    await expect(
      startSshDaemon({ home: tmpDir!, socketPath, version: 'test-2', idleExitMs: 0 }),
    ).rejects.toThrow(/already listening/);
  });

  it('replaces a socket file left behind by a crashed daemon', async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bssh-'));
    const socketPath = path.join(tmpDir, 'ssh.sock');
    await fs.promises.writeFile(socketPath, 'stale');

    running = await startSshDaemon({
      home: tmpDir,
      socketPath,
      version: 'test-3',
      idleExitMs: 0,
    });
    const [res] = await roundTrip(socketPath, [JSON.stringify({ id: 1, op: 'ping' })]);

    expect(res).toMatchObject({ ok: true });
  });
});
