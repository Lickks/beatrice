import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { messages, sessions } from '../../localDb/schema.js';

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  emitted: vi.fn(),
  owner: 'test-a',
  endpoint: 'https://known.example.test',
  dir: '',
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  getActiveAppSession: () => ({ dataOwnerId: h.owner }),
  isAppSessionBoundaryPending: () => false,
  LOCAL_DATA_OWNER_ID: 'local-v1',
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientUserId: () => h.owner }));
vi.mock('../../localDb/index.js', () => ({ getDbPathForUser: (userId: string) => `${h.dir}/${userId}.db` }));
vi.mock('../../localDb/ipc/sessionCreatedBroadcast.js', () => ({ emitSessionCreated: h.emitted }));
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc: h.rpc }) }));
vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ user: h.owner }),
  readAwbState: () => ({ legacyRecoveryControlPlaneUrl: 'https://known.example.test' }),
  resolveAwbControlPlaneUrl: () => h.endpoint,
  awbDataOwnerId: ({ user }: { user: string }) => user,
}));
import { startAwbLegacyConversationRecovery } from '../legacyConversationRecovery.js';
import { AwbHttpError } from '../httpClient.js';

beforeEach(() => {
  h.rpc.mockReset();
  h.emitted.mockReset();
  h.owner = 'test-a';
  h.endpoint = 'https://known.example.test';
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-history-recovery-'));
});

afterEach(() => fs.rmSync(h.dir, { recursive: true, force: true }));

function open(id: string) {
  return new Database(path.join(h.dir, `${id}.db`));
}

function prepareDb(id: string) {
  const db = open(id);
  const sessionColumns = Object.values(getTableColumns(sessions))
    .map(({ name }) => name === 'id' ? 'id TEXT PRIMARY KEY' : name);
  const messageColumns = Object.values(getTableColumns(messages)).map(({ name }) => name);
  db.exec(`
    CREATE TABLE sessions (${sessionColumns.join(', ')});
    CREATE TABLE messages (${messageColumns.join(', ')});
    CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  return db;
}

function initLegacyDb() {
  const source = prepareDb('local-v1');
  const insertSession = source.prepare(`
    INSERT INTO sessions (id, status, source, awb_session_id, working_dir)
    VALUES (?, 'active', 'desktop', ?, ?)
  `);
  insertSession.run('foreign', 'sess_foreign', 'awb://private-foreign');
  insertSession.run('rebound', 'sess_current', 'awb://private-old-project');
  const insertMessage = source.prepare(`
    INSERT INTO messages (session_id, role, content, created_at, rewind_at)
    VALUES ('rebound', ?, ?, 1000, ?)
  `);
  insertMessage.run('user', JSON.stringify('private old-account message'), null);
  insertMessage.run('user', JSON.stringify({ text: 'verified user message' }), null);
  insertMessage.run('assistant', JSON.stringify('verified answer'), null);
  insertMessage.run('assistant', JSON.stringify('rewound answer'), 2000);
  source.close();
}

const STAMP = '2026-11-18T00:00:00Z';

it.each(['claude', 'codex'] as const)('recovers only the verified visible %s text into the account DB', async (engine) => {
  h.owner = `test-${engine}`;
  initLegacyDb();
  if (engine === 'codex') {
    const legacy = open('local-v1');
    try {
      legacy.prepare("UPDATE sessions SET working_dir = ? WHERE id = 'rebound'").run('ssh://box/srv/code');
    } finally {
      legacy.close();
    }
  }
  prepareDb(h.owner).close();
  const nativeLines = ([
    ['user', 'verified user message'],
    ['assistant', 'verified answer'],
    ['assistant', 'rewound answer'],
  ] as const).map(([role, content]) => JSON.stringify(engine === 'claude'
    ? { type: role, timestamp: STAMP, message: { content: [{ type: 'text', text: content }] } }
    : { type: 'response_item', timestamp: STAMP, payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: content }] } }));
  h.rpc.mockImplementation(async (method, params) => {
    if (method === 'session_get') {
      if (params.session_id !== 'sess_current') throw new AwbHttpError('not found', 'not_found', 404);
      return { id: 'sess_current', title: 'rebound', engine, resume_id: 'native', workspace_name: engine === 'codex' ? 'ssh-box-srv-code' : 'current-workspace' };
    }
    if (method === 'transcript_list') {
      return { files: [{ path: engine === 'claude' ? '/projects/native.jsonl' : '/sessions/rollout-native.jsonl' }] };
    }
    if (method === 'transcript_read') return { transcript: { content: nativeLines.join('\n'), eof: true } };
    if (method === 'ssh_host_list') return { hosts: [{ id: 'box', projects: [{ dir: '/srv/code' }] }] };
    if (method === 'agent_capabilities') return { availableModels: [{ id: 'model-fixture' }] };
    throw new Error(`unexpected RPC: ${method}`);
  });
  const dest = open(h.owner);
  try {
    startAwbLegacyConversationRecovery(h.owner);
    await vi.waitFor(() => expect(dest.prepare('SELECT key FROM migration_meta').all()).toHaveLength(1));
    expect(dest.prepare('SELECT id, working_dir, remote_host_id, title FROM sessions').all()).toEqual([{
      id: 'rebound',
      title: 'verified user message',
      working_dir: engine === 'codex' ? 'ssh://box/srv/code' : 'awb://current-workspace',
      remote_host_id: engine === 'codex' ? 'box' : 'awb',
    }]);
    expect(dest.prepare('SELECT content FROM messages ORDER BY rowid').pluck().all()).toEqual([
      'verified user message', 'verified answer',
    ]);
    expect(h.emitted).toHaveBeenCalledWith('rebound');
  } finally {
    dest.close();
  }
  const legacy = open('local-v1');
  try {
    expect(legacy.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(4);
  } finally {
    legacy.close();
  }
});

it('does not query a different Server about the legacy database', () => {
  initLegacyDb();
  prepareDb(h.owner).close();
  h.endpoint = 'https://different.example.test';
  startAwbLegacyConversationRecovery(h.owner);
  expect(h.rpc).not.toHaveBeenCalled();
});

it('restores later conversations even when an earlier lookup fails', async () => {
  h.owner = 'test-continue-after-error';
  initLegacyDb();
  const legacy = open('local-v1');
  legacy.prepare("UPDATE sessions SET updated_at = 2000 WHERE id = 'foreign'").run();
  legacy.close();
  const upgraded = prepareDb(h.owner);
  upgraded.prepare("INSERT INTO sessions (id, title) VALUES ('new-in-2.0.0', 'Existing conversation')").run();
  upgraded.prepare("INSERT INTO migration_meta (key, value) VALUES ('awb-legacy-conversations-v1', 'done')").run();
  upgraded.close();
  h.rpc.mockImplementation(async (method, params) => {
    if (method === 'session_get' && params.session_id === 'sess_foreign') {
      throw new AwbHttpError('timed out', 'rpc_timeout');
    }
    if (method === 'session_get') {
      return { id: 'sess_current', title: 'rebound', engine: 'claude', resume_id: 'native', workspace_name: 'current-workspace' };
    }
    if (method === 'transcript_list') return { files: [{ path: '/projects/native.jsonl' }], truncated: false };
    if (method === 'transcript_read') return { transcript: {
      content: JSON.stringify({ type: 'user', timestamp: STAMP, message: { content: 'verified user message' } }),
      nextOffset: 128,
      eof: true,
      reset: false,
    } };
    if (method === 'agent_capabilities') return { availableModels: [{ id: 'model-fixture' }] };
    throw new Error(`unexpected RPC: ${method}`);
  });
  const dest = open(h.owner);
  try {
    startAwbLegacyConversationRecovery(h.owner);
    await vi.waitFor(() => expect(dest.prepare('SELECT id FROM sessions ORDER BY id').pluck().all()).toEqual(['new-in-2.0.0', 'rebound']));
    expect(dest.prepare('SELECT key FROM migration_meta').pluck().all()).toEqual(['awb-legacy-conversations-v1']);
  } finally {
    dest.close();
  }
});
