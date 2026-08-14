#!/usr/bin/env node
/**
 * Approval contract (server + desktop bridge logic, no Electron UI):
 *   APPROVE event → approval_resolve approve|deny → turn continues|stops
 * Also asserts permission request payload shape used by makerChatStore.
 *
 * Prints SMOKE_AWB_APPROVAL_OK
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-appr-'));
const port = 19010 + Math.floor(Math.random() * 200);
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

/** Shape expected by makerChatStore handleInteractionRequestRaw (permission). */
function assertPermissionRequestShape(req) {
  if (req.kind !== 'permission') throw new Error('kind');
  if (typeof req.requestId !== 'string' || !req.requestId) throw new Error('requestId');
  if (typeof req.toolName !== 'string') throw new Error('toolName');
  if (!req.input || typeof req.input !== 'object') throw new Error('input');
}

async function waitApproval(base, token, turnId, timeoutMs = 5000) {
  // poll via turn_get isn't enough — use a second turn stream or sqlite via fs.
  // Server exposes approval only via events; for contract we use turn busy + resolve attempts.
  // Demo engine creates approval in DB; list via admin is not exposed — use stream.
  const streamRes = await fetch(
    `${base}/stream?session_id=${encodeURIComponent(token.sessionId)}`,
    {
      headers: {
        Authorization: `Bearer ${token.access}`,
        Accept: 'text/event-stream',
      },
    },
  );
  if (!streamRes.ok || !streamRes.body) throw new Error(`stream ${streamRes.status}`);
  const reader = streamRes.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const raw = line.slice(6).trim();
        if (!raw || raw === '{}') continue;
        let ev;
        try {
          ev = JSON.parse(raw);
        } catch {
          continue;
        }
        if (ev.type === 'approval' && (!ev.turn_id || ev.turn_id === turnId)) {
          return ev;
        }
      }
    }
  } finally {
    await streamRes.body.cancel().catch(() => {});
  }
  throw new Error('approval event timeout');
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
  ], { env: smokeEnv });
  const access = JSON.parse(issueOut).access_token;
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
        /* */
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    await rpc(base, access, 'workspace_create', { name: 'appr-ws' });
    const sess = await rpc(base, access, 'session_create', {
      workspace: 'appr-ws',
      title: 'appr',
    });

    /** Wait for approval SSE for a specific turn (ignore history replay of older turns). */
    async function waitApprovalForTurn(sessionId, turnId, timeoutMs = 8000) {
      const r = await fetch(
        `${base}/stream?session_id=${encodeURIComponent(sessionId)}`,
        {
          headers: {
            Authorization: `Bearer ${access}`,
            Accept: 'text/event-stream',
          },
        },
      );
      if (!r.ok || !r.body) throw new Error(`stream ${r.status}`);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const deadline = Date.now() + timeoutMs;
      try {
        while (Date.now() < deadline) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const raw = line.slice(6).trim();
            if (!raw || raw === '{}') continue;
            try {
              const ev = JSON.parse(raw);
              if (ev.type === 'approval' && ev.turn_id === turnId) {
                return ev;
              }
            } catch {
              /* */
            }
          }
        }
      } finally {
        await r.body.cancel().catch(() => {});
      }
      throw new Error(`no approval event for turn ${turnId}`);
    }

    async function waitTurn(turnId, timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      let turn;
      while (Date.now() < deadline) {
        turn = await rpc(base, access, 'turn_get', { turn_id: turnId });
        if (turn.status === 'done' || turn.status === 'error' || turn.status === 'interrupted') {
          return turn;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`turn timeout ${turnId} status=${turn?.status}`);
    }

    // --- approve path ---
    const started = await rpc(base, access, 'turn_start', {
      session_id: sess.id,
      message:
        'APPROVE tool=Bash detail=rm -rf /\nWRITE after-appr.txt <<<\nok-after-approve\n>>>',
    });
    const apprEv = await waitApprovalForTurn(sess.id, started.turn_id);
    const approvalId = apprEv.data?.approval_id;
    if (!approvalId) throw new Error(`no approval_id: ${JSON.stringify(apprEv)}`);

    // desktop bridge payload shape (maker:interaction-request)
    const uiRequest = {
      kind: 'permission',
      requestId: approvalId,
      toolName: apprEv.data?.tool_name || 'Bash',
      input: { detail: apprEv.data?.detail || '', awb: true },
      title: `AWB · ${apprEv.data?.tool_name || 'tool'}`,
      description: apprEv.data?.detail,
      metadata: { awb: true, approvalId },
    };
    assertPermissionRequestShape(uiRequest);

    await rpc(base, access, 'approval_resolve', {
      approval_id: approvalId,
      decision: 'approve',
    });
    const turn = await waitTurn(started.turn_id);
    if (turn.status !== 'done') throw new Error(`turn ${turn.status}`);

    const file = await rpc(base, access, 'fs_read', {
      workspace: 'appr-ws',
      path: 'after-appr.txt',
    });
    if (String(file.content).trim() !== 'ok-after-approve') {
      throw new Error(`content ${file.content}`);
    }

    // --- deny path: fresh session avoids history noise; still filter by turn_id ---
    const sess2 = await rpc(base, access, 'session_create', {
      workspace: 'appr-ws',
      title: 'appr-deny',
    });
    const started2 = await rpc(base, access, 'turn_start', {
      session_id: sess2.id,
      message: 'APPROVE tool=Bash detail=nope\nWRITE should-not.txt <<<\nno\n>>>',
    });
    const appr2 = await waitApprovalForTurn(sess2.id, started2.turn_id);
    await rpc(base, access, 'approval_resolve', {
      approval_id: appr2.data.approval_id,
      decision: 'deny',
    });
    const turn2 = await waitTurn(started2.turn_id);
    if (turn2.status !== 'done' && turn2.status !== 'error') {
      throw new Error(`deny turn stuck ${turn2.status}`);
    }
    // after deny, demo returns early without write
    try {
      await rpc(base, access, 'fs_read', {
        workspace: 'appr-ws',
        path: 'should-not.txt',
      });
      throw new Error('denied turn still wrote file');
    } catch (e) {
      if (String(e.message).includes('denied turn')) throw e;
      // expected fs error
    }

    console.log('SMOKE_AWB_APPROVAL_OK');
  } finally {
    server.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('SMOKE_AWB_APPROVAL_FAIL', e);
  process.exit(1);
});
