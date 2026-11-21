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
  pinnedOrder: [] as string[],
  authoritative: false,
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
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../localDb/index.js', () => ({ getDbPathForUser: (userId: string) => `${h.dir}/${userId}.db` }));
vi.mock('../../localDb/ipc/sessionCreatedBroadcast.js', () => ({ emitSessionCreated: h.emitted }));
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc: h.rpc }) }));
vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ user: h.owner }),
  readAwbState: () => ({ legacyRecoveryControlPlaneUrl: 'https://known.example.test' }),
  resolveAwbControlPlaneUrl: () => h.endpoint,
  awbDataOwnerId: ({ user }: { user: string }) => user,
}));
vi.mock('../../sidebarSettingsStore.js', () => ({
  loadSidebarSettingsSnapshot: () => ({ pinnedOrderIsAuthoritative: h.authoritative, pinnedOrder: h.pinnedOrder }),
}));
vi.mock('../legacyPreferences.js', () => ({ hasConfirmedLegacyAwbPreferences: () => true, confirmLegacyAwbRuntime: () => true, ownsCompleteLegacyAwbData: () => false }));
vi.mock('../legacyConversationMigrationClient.js', async () => {
  const { createLegacyConversationMigrationDb } = await import('../legacyConversationMigrationDb.js');
  return {
    startLegacyConversationMigrationWorker: (sourcePath: string, targetPath: string, copyUiState: boolean) => {
      const source = new Database(sourcePath, { readonly: true });
      const target = new Database(targetPath);
      const db = createLegacyConversationMigrationDb(source, target, copyUiState);
      return {
        hasRuntimeData: async () => db.hasRuntimeData(),
        configureRuntimeState: async (enabled: boolean) => db.configureRuntimeState(enabled),
        needsMigration: async () => db.needsMigration(),
        prepare: async () => db.prepare(),
        list: async () => db.list(),
        apply: async (...args: Parameters<typeof db.apply>) => db.apply(...args),
        complete: async () => db.complete(),
        close: async () => { source.close(); target.close(); },
      };
    },
  };
});
import { startAwbLegacyConversationRecovery } from '../legacyConversationRecovery.js';
import { ownedLegacyTurns } from '../legacyConversationMigrationDb.js';
import { AwbHttpError } from '../httpClient.js';

beforeEach(() => {
  h.rpc.mockReset();
  h.emitted.mockReset();
  h.pinnedOrder = [];
  h.authoritative = false;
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

function initLegacyDb(engine: 'claude' | 'codex' = 'claude') {
  const source = prepareDb('local-v1');
  const insertSession = source.prepare(`
    INSERT INTO sessions (id, status, source, awb_session_id, working_dir, model, pinned_at, title)
    VALUES (?, 'active', 'desktop', ?, ?, 'old-model', 1234, 'Original title')
  `);
  insertSession.run('foreign', 'sess_foreign', 'awb://private-foreign');
  insertSession.run('rebound', 'sess_current', 'awb://private-old-project');
  const insertMessage = source.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at, agent_meta)
    VALUES (?, ?, 'rebound', ?, ?, 1000, ?, ?)
  `);
  const anchor = engine === 'codex' ? { turnCompleted: true, nativeForkAnchor: { sdkSessionId: 'native', id: 'turn-1', kind: 'turn', agentKind: 'codex' } } : { sdkSessionId: 'native' };
  insertMessage.run('old-user', 'old-user', 'user', 'other account message', null, JSON.stringify({ sdkSessionId: 'native' }));
  insertMessage.run('old-answer', 'old-answer', 'assistant', 'other account answer', null, null);
  insertMessage.run('user', 'user', 'user', JSON.stringify({ text: 'verified user message' }), null, null);
  insertMessage.run('answer', 'answer', 'assistant', 'verified answer', null, JSON.stringify(anchor));
  insertMessage.run('rewound', 'rewound', 'assistant', 'rewound answer', 2000, JSON.stringify(anchor));
  source.close();
}

it.each(['claude', 'codex'] as const)('preserves original rows for verified %s turns without reading transcript content', async (engine) => {
  h.owner = `test-${engine}`;
  initLegacyDb(engine);
  if (engine === 'codex') {
    const legacy = open('local-v1');
    try {
      legacy.prepare("UPDATE sessions SET working_dir = ? WHERE id = 'rebound'").run('ssh://box/srv/code');
    } finally {
      legacy.close();
    }
  }
  prepareDb(h.owner).close();
  h.rpc.mockImplementation(async (method, params) => {
    if (method === 'session_get') {
      if (params.session_id !== 'sess_current') throw new AwbHttpError('not found', 'not_found', 404);
      return { id: 'sess_current', title: 'rebound', created_at: '1970-01-01T00:00:00Z', engine, resume_id: 'native', workspace_name: engine === 'codex' ? 'ssh-box-srv-code' : 'current-workspace' };
    }
    if (method === 'transcript_list') {
      return { files: [{ path: engine === 'claude' ? '/projects/native.jsonl' : '/sessions/rollout-native.jsonl' }] };
    }
    if (method === 'transcript_list') return { files: [{ path: engine === 'codex' ? '/sessions/rollout-native.jsonl' : '/projects/native.jsonl' }], truncated: false };
    if (method === 'ssh_host_list') return { hosts: [{ id: 'box', projects: [{ dir: '/srv/code' }] }] };
    throw new Error(`unexpected RPC: ${method}`);
  });
  const dest = open(h.owner);
  try {
    await startAwbLegacyConversationRecovery(h.owner);
    await vi.waitFor(() => expect(dest.prepare("SELECT key FROM migration_meta WHERE value = 'done' AND key LIKE 'awb-legacy-upgrade-%'").all()).toHaveLength(1));
    expect(dest.prepare('SELECT id, working_dir, remote_host_id, title, model, pinned_at FROM sessions').all()).toEqual([{
      id: 'rebound',
      title: 'Original title',
      model: 'old-model',
      pinned_at: 1234,
      working_dir: engine === 'codex' ? 'ssh://box/srv/code' : 'awb://current-workspace',
      remote_host_id: engine === 'codex' ? 'box' : 'awb',
    }]);
    expect(dest.prepare('SELECT id, content FROM messages ORDER BY rowid').all()).toEqual([
      { id: 'user', content: JSON.stringify({ text: 'verified user message' }) },
      { id: 'answer', content: 'verified answer' },
    ]);
    expect(h.emitted).toHaveBeenCalledExactlyOnceWith('rebound', true);
  } finally {
    dest.close();
  }
  const legacy = open('local-v1');
  try {
    expect(legacy.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(5);
  } finally {
    legacy.close();
  }
});

it('does not query a different Server about the legacy database', async () => {
  initLegacyDb();
  prepareDb(h.owner).close();
  h.endpoint = 'https://different.example.test';
  await startAwbLegacyConversationRecovery(h.owner);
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
      return { id: 'sess_current', title: 'rebound', created_at: '1970-01-01T00:00:00Z', engine: 'claude', resume_id: 'native', workspace_name: 'current-workspace' };
    }
    if (method === 'transcript_list') return { files: [{ path: '/projects/native.jsonl' }], truncated: false };
    throw new Error(`unexpected RPC: ${method}`);
  });
  const dest = open(h.owner);
  try {
    await expect(startAwbLegacyConversationRecovery(h.owner)).rejects.toThrow('旧数据迁移暂未完成');
    await vi.waitFor(() => expect(dest.prepare('SELECT id FROM sessions ORDER BY id').pluck().all()).toEqual(['new-in-2.0.0', 'rebound']));
    expect(dest.prepare("SELECT key FROM migration_meta WHERE key LIKE 'awb-legacy-upgrade-%'").pluck().all()).toEqual([]);
  } finally {
    dest.close();
  }
});

it('rejects conflicting turns and respects removed user boundaries', () => {
  const row = (id: string, role: 'user' | 'assistant', sdkSessionId?: string, rewindAt?: number) => ({
    id, clientId: id, sessionId: 'rebound', role, content: id,
    agentMeta: sdkSessionId ? JSON.stringify({ sdkSessionId }) : null,
    rewindAt, createdAt: 1000,
  });
  const rows = [
    row('foreign-user', 'user', 'foreign'),
    row('late-answer', 'assistant', 'native'),
    row('unverified-user', 'user'),
    row('removed-user', 'user', undefined, 1500),
    row('orphan-answer', 'assistant', 'native'),
    row('verified-user', 'user'),
    row('verified-answer', 'assistant', 'native'),
  ];
  expect(ownedLegacyTurns(rows, 'native', 'cc', 0).map(({ id }) => id)).toEqual(['verified-user', 'verified-answer']);
  expect(ownedLegacyTurns(rows, 'native', 'cc', 2000)).toEqual([]);
});

it.each([false, true])('repairs generated titles and pins without undoing user edits (%s)', async (authoritative) => {
  h.owner = `test-prior-pin-${authoritative}`;
  h.authoritative = authoritative;
  initLegacyDb();
  const dest = prepareDb(h.owner);
  try {
    dest.prepare("INSERT INTO sessions (id, status, awb_session_id, updated_at, title) VALUES ('rebound','active','sess_current',1000,?)")
      .run(authoritative ? 'New title' : 'verified user message');
    dest.prepare("INSERT INTO messages (id, session_id) VALUES ('user','rebound')").run();
    h.rpc.mockImplementation(async (method, params) => {
      if (method === 'session_get') {
        if (params.session_id === 'sess_foreign') throw new AwbHttpError('not found', 'not_found', 404);
        return { id: 'sess_current', title: 'rebound', created_at: '1970-01-01T00:00:00Z', engine: 'claude', resume_id: 'native', workspace_name: 'current-workspace' };
      }
      if (method === 'transcript_list') return { files: [{ path: '/projects/native.jsonl' }], truncated: false };
      throw new Error(`unexpected RPC: ${method}`);
    });
    await startAwbLegacyConversationRecovery(h.owner);
    await vi.waitFor(() => expect(dest.prepare("SELECT key FROM migration_meta WHERE value = 'done' AND key LIKE 'awb-legacy-upgrade-%'").all()).toHaveLength(1));
    expect(dest.prepare("SELECT pinned_at FROM sessions WHERE id = 'rebound'").pluck().get())
      .toBe(authoritative ? null : 1234);
    expect(dest.prepare("SELECT title FROM sessions WHERE id = 'rebound'").pluck().get())
      .toBe(authoritative ? 'New title' : 'Original title');
    expect(h.emitted).toHaveBeenCalledTimes(authoritative ? 0 : 1);
  } finally {
    dest.close();
  }
});
