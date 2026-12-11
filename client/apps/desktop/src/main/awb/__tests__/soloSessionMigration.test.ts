import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { exportSoloSessions, importSoloSessions } from '../soloSessionMigration.js';

const handles: Database.Database[] = [];
const owner = 'same-account-and-server';

function open(withSchema = false) {
  const db = new Database(':memory:');
  handles.push(db);
  if (!withSchema) return db;

  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT, status TEXT, agent_kind TEXT,
      working_dir TEXT, remote_host_id TEXT, awb_session_id TEXT, sdk_session_id TEXT,
      permission_mode TEXT, active_turn_started_at INTEGER,
      parent_session_id TEXT REFERENCES sessions(id)
      , cleared_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      client_id TEXT, content TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 200
    );
    CREATE TABLE media_blobs (hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER);
    CREATE TABLE media_refs (
      id TEXT PRIMARY KEY, ref_kind TEXT, ref_id TEXT,
      hash TEXT NOT NULL REFERENCES media_blobs(hash)
    );
  `);
  return db;
}

afterEach(() => {
  for (const db of handles.splice(0)) db.close();
});

function addSession(
  db: Database.Database, id: string, engine: string, project: string,
  status = 'active', parent: string | null = null, title = id,
) {
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)').run(
    id, title, status, engine, project, 'awb', `sess_${id}`, `resume-${id}`,
    'bypassPermissions', 123, parent,
  );
}

it('migrates both engine bindings and archived SSH history with its attachments, preserving destination sessions', async () => {
  const source = open(true);
  const target = open(true);
  const bundle = open();
  addSession(source, 'cc', 'cc', 'awb://workspace');
  addSession(source, 'codex', 'codex', 'ssh://host/project', 'archived', 'cc');
  addSession(source, 'already-there', 'cc', 'awb://workspace');
  addSession(source, 'deleted', 'cc', 'awb://workspace', 'deleted');
  addSession(target, 'already-there', 'cc', 'awb://workspace', 'active', null, 'New title');
  addSession(target, 'new-on-target', 'cc', 'awb://workspace');
  source.exec(`
    INSERT INTO messages (id, session_id, client_id, content, rewind_at) VALUES ('one', 'codex', 'user-one', '"hello"', NULL);
    INSERT INTO messages (id, session_id, client_id, content, rewind_at) VALUES ('two', 'codex', 'user-two', '"rewound"', 100);
    INSERT INTO messages (id, session_id, client_id, content, rewind_at) VALUES ('duplicate', 'already-there', 'duplicate', '"old"', NULL);
    UPDATE sessions SET cleared_at = 100 WHERE id = 'codex';
    INSERT INTO messages VALUES ('cleared', 'codex', 'cleared', '"cleared"', NULL, 99);
    CREATE TABLE custom_providers (secret TEXT);
    INSERT INTO custom_providers VALUES ('unrelated-settings');
  `);
  const media = Buffer.from('attachment content');
  const hash = createHash('sha256').update(media).digest('hex');
  source.prepare('INSERT INTO media_blobs VALUES (?, ?, ?, ?)').run(hash, '.png', 'image/png', media.length);
  source.prepare('INSERT INTO media_refs VALUES (?, ?, ?, ?)').run('ref', 'message', 'one', hash);

  expect(await exportSoloSessions(source, bundle, owner, async () => (async function* () { yield media.subarray(0, 3); yield media.subarray(3); })())).toEqual({
    sessions: 3, missingMedia: 0,
  });
  expect(bundle.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'custom_providers'").get()).toBeUndefined();

  const writeMedia = vi.fn(async (_blob, chunks: AsyncIterable<Uint8Array>) => {
    const parts: Uint8Array[] = [];
    for await (const chunk of chunks) parts.push(chunk);
    expect(Buffer.concat(parts)).toEqual(media);
  });
  await expect(importSoloSessions(bundle, target, 'another-account', writeMedia)).rejects.toThrow('请登录');
  expect(writeMedia).not.toHaveBeenCalled();
  expect(await importSoloSessions(bundle, target, owner, writeMedia)).toEqual({ imported: 2, skipped: 1 });
  expect(writeMedia).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hash }), expect.anything());
  expect(target.prepare('SELECT * FROM sessions WHERE id = ?').get('cc')).toMatchObject({
    awb_session_id: 'sess_cc', sdk_session_id: 'resume-cc', permission_mode: 'ask', active_turn_started_at: null,
  });
  expect(target.prepare('SELECT * FROM sessions WHERE id = ?').get('codex')).toMatchObject({
    awb_session_id: 'sess_codex', sdk_session_id: 'resume-codex', status: 'archived',
    working_dir: 'ssh://host/project', parent_session_id: 'cc',
  });
  expect(target.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('already-there')).toBe('New title');
  expect(target.prepare('SELECT id, rewind_at FROM messages ORDER BY rowid').all()).toEqual([
    { id: 'one', rewind_at: null }, { id: 'two', rewind_at: 100 },
  ]);
  expect(target.prepare('SELECT hash FROM media_refs').pluck().get()).toBe(hash);
  expect(await importSoloSessions(bundle, target, owner, writeMedia)).toEqual({ imported: 0, skipped: 3 });
  expect(writeMedia).toHaveBeenCalledTimes(1);
});

it('rolls back all imported sessions when a message cannot be inserted', async () => {
  const source = open(true);
  const target = open(true);
  const bundle = open();
  addSession(source, 'invalid', 'cc', 'awb://workspace');
  source.exec("INSERT INTO messages (id, session_id, client_id, content, rewind_at) VALUES ('bad', 'invalid', 'one', NULL, NULL)");
  await exportSoloSessions(source, bundle, owner, async () => null);
  target.exec("CREATE TRIGGER fail_import BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'mock write failure'); END");

  await expect(importSoloSessions(bundle, target, owner, async () => {})).rejects.toThrow('mock write failure');
  expect(target.prepare('SELECT id FROM sessions').all()).toEqual([]);
});
