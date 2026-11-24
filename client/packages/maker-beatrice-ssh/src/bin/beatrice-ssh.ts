#!/usr/bin/env node
/**
 * bin/beatrice-ssh.ts — stdio MCP entry for the AWB execution node.
 *
 * Usage:
 *   beatrice-ssh.cjs                          # stdio MCP server (default)
 *   beatrice-ssh.cjs --version                # print bundle version
 *   beatrice-ssh.cjs --probe                  # one-shot connectivity test
 *   beatrice-ssh.cjs --serve --socket <path>  # per-operator helper daemon
 *
 * --serve runs the connection-pooling daemon the Server talks to (see
 * daemon/server.ts). Optional: --home <dir>, --idle-exit-ms <ms>.
 *
 * --probe reads a JSON object from stdin:
 *   { id, host, port, user, auth, secret, home? }
 * and prints one JSON line to stdout: { ok: true } or { ok: false, errorCode, hint }.
 */

import os from 'node:os';
import path from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createBeatriceSshMcpServer, SSH_BUNDLE_VERSION } from '../mcp.js';
import { startSshDaemon } from '../daemon/server.js';
import { execOnRemote, hostKeyFingerprint, openClient, SshDiagError } from '../ssh2/connect.js';
import type { HostEntry, SshAuth } from '../hoststore.js';
import { SshPool } from '../ssh2/pool.js';
import { projectFiles } from '../ssh2/remotefs.js';

export async function createBeatriceSshMcpServerStdio(opts?: {
  home?: string;
  sessionId?: string | null;
}): Promise<void> {
  const home = opts?.home ?? os.homedir();
  const homeAbs = path.resolve(home);
  const server = createBeatriceSshMcpServer({ home: homeAbs, sessionId: opts?.sessionId ?? null });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function printVersion(): void {
  console.log(JSON.stringify({ name: 'beatrice_ssh', version: SSH_BUNDLE_VERSION }));
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function runProbe(): Promise<void> {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(await readStdin()) as Record<string, unknown>;
  } catch {
    console.log(JSON.stringify({ ok: false, errorCode: 'INTERNAL', hint: 'probe stdin is not JSON' }));
    process.exitCode = 2;
    return;
  }
  const auth = payload.auth === 'password' ? 'password' : 'key';
  const host: HostEntry = {
    id: String(payload.id || 'probe'),
    host: String(payload.host || '').trim(),
    port: Number(payload.port) || 22,
    user: String(payload.user || '').trim(),
    auth: auth as SshAuth,
  };
  const secret = String(payload.secret || '');
  const home = path.resolve(String(payload.home || os.homedir()));
  try {
    await execOnRemote({
      host,
      home,
      secret,
      command: 'true',
      connectTimeoutMs: 12_000,
      label: 'probe',
    });
    console.log(JSON.stringify({ ok: true, id: host.id, host: host.host, port: host.port, user: host.user }));
  } catch (err) {
    const code = err instanceof SshDiagError ? err.code : 'SSH_CONNECT_FAILED';
    const hint = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({ ok: false, errorCode: code, hint }));
    process.exitCode = 1;
  }
}

/** Internal node worker. Project credentials arrive over a private stdin pipe. */
async function runProjectFiles(): Promise<void> {
  const home = os.homedir();
  let fingerprint = '';
  const pool = new SshPool({
    home,
    connect: (host, secret) => openClient({
      host, home, secret, connectTimeoutMs: 12_000,
      verifyHost: (key) => {
        const presented = hostKeyFingerprint(key);
        if (fingerprint && presented !== fingerprint) {
          throw new SshDiagError('HOST_KEY_UNVERIFIED', 'SSH host key changed');
        }
        fingerprint = presented;
        return true;
      },
    }),
  });
  try {
    const { host, secret, root, path, action, max_bytes, fingerprint: pinned } = JSON.parse(await readStdin());
    fingerprint = pinned;
    const result = await projectFiles(pool, host, secret, root, path, action, max_bytes);
    console.log(JSON.stringify({ ...result, fingerprint }));
  } catch (error) {
    let code = 'unavailable';
    if (error instanceof SshDiagError) {
      const status = (error.cause as { code?: unknown } | undefined)?.code;
      if (error.code === 'HOST_KEY_UNVERIFIED') code = 'host_key_changed';
      else if (status === 2) code = 'not_found'; // SSH_FX_NO_SUCH_FILE
      else if (status === 3) code = 'permission_denied'; // SSH_FX_PERMISSION_DENIED
      else if (error.code === 'SSH_CONNECT_FAILED' || error.code === 'SSH_HANDSHAKE_TIMEOUT') code = 'connect_failed';
    }
    console.log(JSON.stringify({ error: code }));
  } finally {
    pool.closeAll();
  }
}

/** Read `--flag value` from argv. */
function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

async function runServe(): Promise<void> {
  const socketPath = argValue('--socket');
  if (!socketPath) {
    console.error('[beatrice_ssh] --serve requires --socket <path>');
    process.exit(2);
  }
  const home = path.resolve(argValue('--home') ?? process.env.BEATRICE_SSH_HOME ?? os.homedir());
  const idleRaw = argValue('--idle-exit-ms');
  const running = await startSshDaemon({
    home,
    socketPath,
    version: SSH_BUNDLE_VERSION,
    idleExitMs: idleRaw === null ? undefined : Number(idleRaw),
    log: (msg) => console.error(msg),
  });
  const shutdown = () => {
    void running.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

function main(): void {
  if (process.argv.includes('--version')) {
    printVersion();
    return;
  }
  if (process.argv.includes('--probe')) {
    void runProbe();
    return;
  }
  if (process.argv.includes('--project-files')) {
    void runProjectFiles();
    return;
  }
  if (process.argv.includes('--serve')) {
    void runServe().catch((err) => {
      console.error(`[beatrice_ssh] daemon fatal: ${String(err?.message ?? err)}`);
      process.exit(1);
    });
    return;
  }
  const overrideHome = process.env.BEATRICE_SSH_HOME;
  const sessionId = argValue('--session') ?? process.env.BEATRICE_SSH_SESSION_ID ?? null;
  void createBeatriceSshMcpServerStdio({ home: overrideHome, sessionId }).catch((err) => {
    console.error(`[beatrice_ssh] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
