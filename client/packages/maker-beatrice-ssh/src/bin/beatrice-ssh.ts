#!/usr/bin/env node
/**
 * bin/beatrice-ssh.ts — stdio MCP entry for the AWB execution node.
 *
 * Usage:
 *   beatrice-ssh.cjs                          # stdio MCP server (default)
 *   beatrice-ssh.cjs --version                # print bundle version
 *   beatrice-ssh.cjs --probe                  # one-shot connectivity test
 *
 * --probe reads a JSON object from stdin:
 *   { id, host, port, user, auth, secret, home? }
 * and prints one JSON line to stdout: { ok: true } or { ok: false, errorCode, hint }.
 */

import os from 'node:os';
import path from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createBeatriceSshMcpServer, SSH_BUNDLE_VERSION } from '../mcp.js';
import { execOnRemote, SshDiagError } from '../ssh2/connect.js';
import type { HostEntry, SshAuth } from '../hoststore.js';

export async function createBeatriceSshMcpServerStdio(opts?: { home?: string }): Promise<void> {
  const home = opts?.home ?? os.homedir();
  const homeAbs = path.resolve(home);
  const server = createBeatriceSshMcpServer({ home: homeAbs });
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

function main(): void {
  if (process.argv.includes('--version')) {
    printVersion();
    return;
  }
  if (process.argv.includes('--probe')) {
    void runProbe();
    return;
  }
  const overrideHome = process.env.BEATRICE_SSH_HOME;
  void createBeatriceSshMcpServerStdio({ home: overrideHome }).catch((err) => {
    console.error(`[beatrice_ssh] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
