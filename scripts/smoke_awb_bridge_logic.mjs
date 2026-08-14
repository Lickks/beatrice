#!/usr/bin/env node
/**
 * Logic-level smoke for desktop sessionBridge contract (no Electron):
 * profile → workspace → session → turn WRITE → fs_read
 * Prints SMOKE_AWB_BRIDGE_OK
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-bridge-'));
const port = 18888 + Math.floor(Math.random() * 200);
// Dedicated DB so this smoke never collides with others sharing `awb_smoke`.
const dbName = process.env.AWB_MYSQL_TEST_DATABASE || `awb_smoke_${Date.now().toString(36)}${Math.floor(Math.random()*1e6).toString(36)}`;
const smokeEnv = { ...process.env, AWB_MYSQL_DATABASE: dbName, AWB_MYSQL_TEST_DATABASE: dbName };

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} => ${code}\n${err || out}`));
    });
  });
}

async function rpc(base, token, method, params = {}) {
  const r = await fetch(`${base}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, params }),
  });
  const body = await r.json();
  if (!r.ok || body.error) throw new Error(JSON.stringify(body));
  return body.result;
}

async function main() {
  await run('python', [
    path.join(root, 'control', 'awbctl.py'),
    '--data-dir',
    dataDir,
    'operator',
    'create',
    'alice',
    '--no-default-workspace',
  ], { env: smokeEnv });
  const issueOut = await run('python', [
    path.join(root, 'control', 'awbctl.py'),
    '--data-dir',
    dataDir,
    'token',
    'issue',
    '--operator',
    'alice',
    '--profile',
    '--server-url',
    `http://127.0.0.1:${port}`,
  ], { env: smokeEnv });
  const token = JSON.parse(issueOut).access_token;
  const base = `http://127.0.0.1:${port}`;

  const server = spawn(
    'python',
    ['-m', 'awb_server', '--data-dir', dataDir, '--port', String(port), '--host', '127.0.0.1'],
    {
      cwd: path.join(root, 'server'),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...smokeEnv, AWB_ENGINE: 'demo' },
    },
  );

  try {
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        /* retry */
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    await rpc(base, token, 'workspace_create', { name: 'bridge-ws' });
    const sess = await rpc(base, token, 'session_create', {
      workspace: 'bridge-ws',
      title: 'bridge',
    });
    const started = await rpc(base, token, 'turn_start', {
      session_id: sess.id,
      message: 'WRITE from-bridge.txt <<<\nbridge-ok\n>>>',
    });
    let status = 'running';
    let turn;
    for (let i = 0; i < 100; i++) {
      turn = await rpc(base, token, 'turn_get', { turn_id: started.turn_id });
      status = turn.status;
      if (status === 'done' || status === 'error') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (status !== 'done') throw new Error(`turn ${status}`);
    const file = await rpc(base, token, 'fs_read', {
      workspace: 'bridge-ws',
      path: 'from-bridge.txt',
    });
    if (String(file.content).trim() !== 'bridge-ok') throw new Error('content mismatch');
    console.log('SMOKE_AWB_BRIDGE_OK');
  } finally {
    server.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('SMOKE_AWB_BRIDGE_FAIL', e);
  process.exit(1);
});
