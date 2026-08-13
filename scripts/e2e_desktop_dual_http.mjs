#!/usr/bin/env node
/**
 * Desktop-path dual e2e (no GUI): exercises the same HTTP/RPC/SSE contract
 * the Electron main process uses (AwbHttpClient / sessionBridge / approval).
 *
 * Alice + Bob profiles → whoami isolation → turn WRITE → fs isolation → approval.
 * Prints E2E_DESKTOP_DUAL_HTTP_OK
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = process.env.AWB_URL || 'http://127.0.0.1:8788';

function loadProfile(name) {
  const p = path.join(root, 'data', `${name}-profile.json`);
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const profile = raw.client_profile || raw;
  if (!profile.access_token || !profile.server_url) {
    throw new Error(`bad profile ${name}: ${p}`);
  }
  return profile;
}

async function rpc(token, method, params = {}) {
  const r = await fetch(`${base}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, params }),
  });
  const body = await r.json();
  return { status: r.status, body };
}

async function mustRpc(token, method, params = {}) {
  const { status, body } = await rpc(token, method, params);
  if (status !== 200 || body.error || !('result' in body)) {
    throw new Error(`${method} failed: ${status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function waitTurn(token, turnId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await mustRpc(token, 'turn_get', { turn_id: turnId });
    if (['done', 'error', 'interrupted'].includes(last.status)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`turn timeout ${turnId} ${JSON.stringify(last)}`);
}

async function waitApprovalEvent(token, sessionId, turnId, timeoutMs = 8000) {
  const r = await fetch(
    `${base}/stream?session_id=${encodeURIComponent(sessionId)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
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
          if (ev.type === 'approval' && ev.turn_id === turnId) return ev;
        } catch {
          /* */
        }
      }
    }
  } finally {
    await r.body.cancel().catch(() => {});
  }
  throw new Error('approval event timeout');
}

async function main() {
  const h = await fetch(`${base}/health`);
  if (!h.ok) throw new Error(`server not healthy: ${h.status}`);

  const alice = loadProfile('alice');
  const bob = loadProfile('bob');
  const at = alice.access_token;
  const bt = bob.access_token;

  const aw = await mustRpc(at, 'whoami');
  const bw = await mustRpc(bt, 'whoami');
  if (aw.name !== 'alice' || bw.name !== 'bob') {
    throw new Error(`whoami mismatch ${JSON.stringify({ aw, bw })}`);
  }

  // ensure workspaces (idempotent-ish: create or ignore exists)
  for (const [tok, name] of [
    [at, 'desktop-e2e'],
    [bt, 'desktop-e2e'],
  ]) {
    const r = await rpc(tok, 'workspace_create', { name });
    if (r.status !== 200 && !String(r.body?.error || '').includes('already')) {
      // may already exist
      if (r.body?.code !== 'workspace_error') {
        throw new Error(`workspace_create ${JSON.stringify(r)}`);
      }
    }
  }

  // Alice turn write
  const sessA = await mustRpc(at, 'session_create', {
    workspace: 'desktop-e2e',
    title: 'alice-e2e',
  });
  const startedA = await mustRpc(at, 'turn_start', {
    session_id: sessA.id,
    message: 'WRITE secret-e2e.txt <<<\nalice-desktop-secret\n>>>',
  });
  const doneA = await waitTurn(at, startedA.turn_id);
  if (doneA.status !== 'done') throw new Error(`alice turn ${doneA.status}`);

  const fileA = await mustRpc(at, 'fs_read', {
    workspace: 'desktop-e2e',
    path: 'secret-e2e.txt',
  });
  if (String(fileA.content).trim() !== 'alice-desktop-secret') {
    throw new Error(`alice content ${fileA.content}`);
  }

  // Bob cannot see Alice file in his own workspace
  const listB = await mustRpc(bt, 'fs_list', { workspace: 'desktop-e2e', path: '' });
  const namesB = (listB.entries || []).map((e) => e.name);
  if (namesB.includes('secret-e2e.txt')) {
    throw new Error(`isolation broken: bob sees ${namesB}`);
  }
  const readB = await rpc(bt, 'fs_read', {
    workspace: 'desktop-e2e',
    path: 'secret-e2e.txt',
  });
  if (readB.status === 200 && readB.body?.result?.content === 'alice-desktop-secret') {
    throw new Error('bob read alice secret');
  }

  // Bob cannot get Alice session
  const getSess = await rpc(bt, 'session_get', { session_id: sessA.id });
  if (getSess.status === 200 && getSess.body?.result?.id === sessA.id) {
    throw new Error('bob got alice session');
  }

  // Approval path (Alice) — same as desktop approvalBridge
  const sessAppr = await mustRpc(at, 'session_create', {
    workspace: 'desktop-e2e',
    title: 'alice-appr',
  });
  const startedAppr = await mustRpc(at, 'turn_start', {
    session_id: sessAppr.id,
    message:
      'APPROVE tool=Bash detail=e2e-danger\nWRITE after-appr-e2e.txt <<<\nappr-ok\n>>>',
  });
  const apprEv = await waitApprovalEvent(at, sessAppr.id, startedAppr.turn_id);
  const approvalId = apprEv.data?.approval_id;
  if (!approvalId) throw new Error(`no approval_id ${JSON.stringify(apprEv)}`);

  // UI request shape (permission panel)
  if (typeof approvalId !== 'string' || !apprEv.data?.tool_name) {
    throw new Error('approval payload incomplete');
  }

  // Bob cannot resolve
  const bobResolve = await rpc(bt, 'approval_resolve', {
    approval_id: approvalId,
    decision: 'approve',
  });
  if (bobResolve.status === 200 && bobResolve.body?.result?.status === 'approved') {
    throw new Error('bob resolved alice approval');
  }

  await mustRpc(at, 'approval_resolve', {
    approval_id: approvalId,
    decision: 'approve',
  });
  const doneAppr = await waitTurn(at, startedAppr.turn_id);
  if (doneAppr.status !== 'done') throw new Error(`appr turn ${doneAppr.status}`);
  const after = await mustRpc(at, 'fs_read', {
    workspace: 'desktop-e2e',
    path: 'after-appr-e2e.txt',
  });
  if (String(after.content).trim() !== 'appr-ok') {
    throw new Error(`after appr content ${after.content}`);
  }

  console.log('E2E_DESKTOP_DUAL_HTTP_OK');
  console.log(
    JSON.stringify(
      {
        alice: aw.name,
        bob: bw.name,
        alice_session: sessA.id,
        approval_id: approvalId,
        product_remote: 'awb',
      },
      null,
      2,
    ),
  );
}

main().catch((e) => {
  console.error('E2E_DESKTOP_DUAL_HTTP_FAIL', e);
  process.exit(1);
});
