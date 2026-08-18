/**
 * LEGACY TurnRuntime / smoke bridge (awb:turn-start, awb:smoke-turn-write).
 * Product chat is maker-host/awb-cc.ts + Server /cc-mgr.
 */

import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

export function requireAwbClient(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) {
    throw new AwbHttpError('AWB session not configured', 'not_configured', 0);
  }
  return createAwbNodeClient();
}

export async function awbEnsureWorkspace(name: string): Promise<Record<string, unknown>> {
  const c = requireAwbClient();
  const listed = await c.rpc<{ workspaces: Array<{ name: string }> }>('workspace_list');
  const hit = listed.workspaces?.find((w) => w.name === name);
  if (hit) return hit as unknown as Record<string, unknown>;
  return c.rpc('workspace_create', { name });
}

export async function awbCreateSession(
  workspace: string,
  title = '',
): Promise<Record<string, unknown>> {
  await awbEnsureWorkspace(workspace);
  const c = requireAwbClient();
  return c.rpc('session_create', { workspace, title });
}

export async function awbStartTurn(
  sessionId: string,
  message: string,
): Promise<Record<string, unknown>> {
  const c = requireAwbClient();
  return c.rpc('turn_start', { session_id: sessionId, message });
}

export async function awbWaitTurn(
  turnId: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<Record<string, unknown>> {
  const c = requireAwbClient();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const intervalMs = opts.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = await c.rpc<Record<string, unknown>>('turn_get', { turn_id: turnId });
    const status = String(t.status || '');
    if (status === 'done' || status === 'error' || status === 'interrupted') return t;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new AwbHttpError(`turn ${turnId} timeout`, 'turn_timeout');
}

export async function awbFsRead(
  workspace: string,
  path: string,
): Promise<{ path: string; content: string }> {
  const c = requireAwbClient();
  return c.rpc('fs_read', { workspace, path });
}

export async function awbFsList(
  workspace: string,
  path = '',
): Promise<{ path: string; entries: unknown[] }> {
  const c = requireAwbClient();
  return c.rpc('fs_list', { workspace, path });
}

/** One-shot demo: create ws/session, WRITE file via turn, fs_read back. */
export async function awbSmokeTurnWrite(opts?: {
  workspace?: string;
  relPath?: string;
  content?: string;
}): Promise<{
  workspace: string;
  sessionId: string;
  turnId: string;
  content: string;
}> {
  const workspace = opts?.workspace || 'awb-desktop-smoke';
  const relPath = opts?.relPath || 'from-desktop.txt';
  const content = opts?.content || 'hello-from-desktop-bridge';
  const sess = await awbCreateSession(workspace, 'desktop-smoke');
  const sessionId = String(sess.id);
  const msg = `WRITE ${relPath} <<<\n${content}\n>>>`;
  const started = await awbStartTurn(sessionId, msg);
  const turnId = String(started.turn_id);
  const finished = await awbWaitTurn(turnId, { timeoutMs: 15_000 });
  if (String(finished.status) !== 'done') {
    throw new AwbHttpError(`turn status ${finished.status}`, 'turn_failed');
  }
  const file = await awbFsRead(workspace, relPath);
  if (String(file.content).trim() !== content) {
    throw new AwbHttpError('fs_read mismatch after turn', 'fs_mismatch');
  }
  return { workspace, sessionId, turnId, content: file.content };
}
