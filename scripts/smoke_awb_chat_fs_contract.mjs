#!/usr/bin/env node
/**
 * Contract smoke for Phase 3 deep wire (no Electron):
 *   1) AWB profile → workspace → session → turn WRITE → fs_read
 *   2) fs_list shape matches file-browser DirEntry mapping rules
 *   3) remoteHostId sentinel + workdir parse helpers (inline mirror)
 *
 * Prints SMOKE_AWB_CHAT_FS_OK
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-chat-fs-'));
const port = 18950 + Math.floor(Math.random() * 200);
// Dedicated DB so this smoke never collides with others sharing `awb_smoke`.
const dbName = process.env.AWB_MYSQL_TEST_DATABASE || `awb_smoke_${Date.now().toString(36)}${Math.floor(Math.random()*1e6).toString(36)}`;
const smokeEnv = { ...process.env, AWB_MYSQL_DATABASE: dbName, AWB_MYSQL_TEST_DATABASE: dbName };

const AWB_REMOTE_HOST_ID = 'awb';

function isAwbRemoteHostId(id) {
  return typeof id === 'string' && id.trim() === AWB_REMOTE_HOST_ID;
}

function parseAwbWorkdir(workdir) {
  const raw = (workdir ?? '').trim();
  if (!raw) return 'default';
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    return rest.split(/[/\\]/)[0] || 'default';
  }
  if (!raw.includes('/') && !raw.includes('\\')) return raw;
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || 'default';
}

function mapFsListToDirEntries(relPath, entries) {
  const pathNorm = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const joinRel = (parent, name) => {
    const p = parent.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    return p ? `${p}/${name}` : name;
  };
  return (entries || [])
    .filter((e) => e && e.name)
    .map((e) => ({
      name: e.name,
      relPath: joinRel(pathNorm, e.name),
      type: e.type === 'dir' || e.type === 'directory' ? 'directory' : 'file',
      size: Number(e.size) || 0,
      mtimeMs: (Number(e.mtime) || 0) * (Number(e.mtime) > 1e12 ? 1 : 1000),
    }));
}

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
  // unit: helpers
  if (!isAwbRemoteHostId('awb')) throw new Error('sentinel');
  if (isAwbRemoteHostId('ssh-host')) throw new Error('false positive');
  if (parseAwbWorkdir('awb://default') !== 'default') throw new Error('parse awb://');
  if (parseAwbWorkdir('myws') !== 'myws') throw new Error('parse bare');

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

    // simulate desktop: remoteHostId=awb, workdir=awb://default
    const workdir = 'awb://default';
    const workspace = parseAwbWorkdir(workdir);
    if (workspace !== 'default') throw new Error('workspace parse');

    await rpc(base, token, 'workspace_create', { name: workspace });
    const sess = await rpc(base, token, 'session_create', {
      workspace,
      title: 'desktop-sess-1',
    });
    // chat send path: turn_start with user message
    const started = await rpc(base, token, 'turn_start', {
      session_id: sess.id,
      message: 'WRITE chat-out.txt <<<\nfrom-chat-send\n>>>',
    });
    let turn;
    for (let i = 0; i < 100; i++) {
      turn = await rpc(base, token, 'turn_get', { turn_id: started.turn_id });
      if (turn.status === 'done' || turn.status === 'error') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (turn.status !== 'done') throw new Error(`turn ${turn.status}`);

    // file tree path: fs_list root → DirEntry map → fs_read selected
    const listed = await rpc(base, token, 'fs_list', { workspace, path: '' });
    const entries = mapFsListToDirEntries('', listed.entries);
    const hit = entries.find((e) => e.name === 'chat-out.txt');
    if (!hit || hit.type !== 'file' || hit.relPath !== 'chat-out.txt') {
      throw new Error(`list map failed: ${JSON.stringify(entries)}`);
    }
    const file = await rpc(base, token, 'fs_read', {
      workspace,
      path: hit.relPath,
    });
    if (String(file.content).trim() !== 'from-chat-send') {
      throw new Error(`content mismatch: ${file.content}`);
    }

    // SSE stream endpoint reachable with token header
    const streamRes = await fetch(
      `${base}/stream?session_id=${encodeURIComponent(sess.id)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
        },
      },
    );
    if (!streamRes.ok) throw new Error(`stream ${streamRes.status}`);
    // don't hang on infinite stream — cancel body
    await streamRes.body?.cancel();

    console.log('SMOKE_AWB_CHAT_FS_OK');
  } finally {
    server.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('SMOKE_AWB_CHAT_FS_FAIL', e);
  process.exit(1);
});
