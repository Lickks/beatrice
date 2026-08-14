#!/usr/bin/env node
/**
 * Cross-check: profile parse + live server whoami (no Electron).
 * Prints SMOKE_AWB_PROFILE_OK
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-profile-'));
const port = 18788 + Math.floor(Math.random() * 200);
const admin = 'admin-smoke-token';
// Dedicated (unique per run) DB so this smoke never collides with others or
// with a previous run's leftover operator rows.
const profileDb =
  process.env.AWB_MYSQL_TEST_DATABASE || `awb_smoke_profile_${Date.now().toString(36)}`;
const profileEnv = {
  ...process.env,
  AWB_MYSQL_DATABASE: profileDb,
  AWB_MYSQL_TEST_DATABASE: profileDb,
};

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} ${args.join(' ')} => ${code}\n${err || out}`));
    });
  });
}

function parseProfile(text) {
  const raw = JSON.parse(text);
  const serverUrl = String(raw.server_url || raw.serverUrl || '').replace(/\/+$/, '');
  const accessToken = String(raw.access_token || raw.accessToken || '');
  const operator = String(raw.operator || '');
  if (!serverUrl || !accessToken || !operator) throw new Error('bad profile');
  if (!/^https?:\/\//i.test(serverUrl)) throw new Error('url');
  return { serverUrl, accessToken, operator, displayName: raw.display_name || operator };
}

async function main() {
  await run('python', [
    path.join(root, 'control', 'awbctl.py'),
    '--data-dir',
    dataDir,
    'operator',
    'create',
    'alice',
    '--display-name',
    'Alice',
  ], { env: profileEnv });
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
  ], { env: profileEnv });
  const issue = JSON.parse(issueOut);
  const profile = parseProfile(JSON.stringify(issue.client_profile));

  const server = spawn(
    'python',
    [
      '-m',
      'awb_server',
      '--data-dir',
      dataDir,
      '--port',
      String(port),
      '--admin-token',
      admin,
      '--host',
      '127.0.0.1',
    ],
    {
      cwd: path.join(root, 'server'),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...profileEnv, AWB_ENGINE: 'demo' },
    },
  );

  try {
    // wait health
    let ok = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) {
          ok = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!ok) throw new Error('server did not start');

    const who = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${profile.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ method: 'whoami', params: {} }),
    });
    const body = await who.json();
    if (!who.ok || body.result?.name !== 'alice') {
      throw new Error(`whoami failed: ${JSON.stringify(body)}`);
    }
    console.log('SMOKE_AWB_PROFILE_OK');
  } finally {
    server.kill('SIGTERM');
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((e) => {
  console.error('SMOKE_AWB_PROFILE_FAIL', e);
  process.exit(1);
});
