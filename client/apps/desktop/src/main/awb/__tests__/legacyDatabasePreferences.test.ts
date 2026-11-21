import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

vi.mock('../../localDb/index.js', () => ({
  getDbPathForUser: vi.fn(),
  getRawDb: vi.fn(),
}));
vi.mock('../legacyPreferences.js', () => ({ hasConfirmedLegacyAwbPreferences: vi.fn(() => false) }));

import { copyLegacyDatabasePreferences, copyVerifiedLegacyConversationState } from '../legacyDatabasePreferences.js';

it('copies old project and tool settings once, keeping current values and terminal groups', () => {
  const source = new Database(':memory:');
  const target = new Database(':memory:');
  try {
    for (const db of [source, target]) {
      db.exec(`
        CREATE TABLE project_aliases (project_key TEXT PRIMARY KEY, alias TEXT);
        CREATE TABLE custom_mcp_servers (id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE workspace_terminal_tabs (id TEXT PRIMARY KEY, workspace_key TEXT);
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
      `);
    }
    source.exec(`
      INSERT INTO project_aliases VALUES ('both','old'), ('legacy','old name');
      INSERT INTO custom_mcp_servers VALUES ('custom','old tool');
      INSERT INTO workspace_terminal_tabs VALUES ('legacy-tab','both'), ('tab-a','legacy'), ('tab-b','legacy');
    `);
    target.exec(`
      INSERT INTO project_aliases VALUES ('both','new');
      INSERT INTO workspace_terminal_tabs VALUES ('new-tab','both');
    `);

    copyLegacyDatabasePreferences(source, target);

    expect(target.prepare('SELECT alias FROM project_aliases ORDER BY project_key').pluck().all()).toEqual(['new', 'old name']);
    expect(target.prepare('SELECT name FROM custom_mcp_servers').pluck().all()).toEqual(['old tool']);
    expect(target.prepare('SELECT id FROM workspace_terminal_tabs ORDER BY id').pluck().all()).toEqual(['new-tab', 'tab-a', 'tab-b']);
    target.exec('DELETE FROM custom_mcp_servers');
    copyLegacyDatabasePreferences(source, target);
    expect(target.prepare('SELECT name FROM custom_mcp_servers').all()).toEqual([]);
    expect(source.prepare('SELECT name FROM custom_mcp_servers').pluck().get()).toBe('old tool');
  } finally {
    source.close();
    target.close();
  }
});

it('reattaches only blobs referenced by a verified message and keeps existing sidebar tabs', () => {
  const source = new Database(':memory:');
  const target = new Database(':memory:');
  const owned = 'a'.repeat(64);
  const foreign = 'b'.repeat(64);
  try {
    for (const db of [source, target]) {
      db.exec(`
        CREATE TABLE media_blobs (hash TEXT PRIMARY KEY);
        CREATE TABLE media_refs (id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT);
        CREATE TABLE right_sidebar_tabs (id TEXT PRIMARY KEY, session_id TEXT);
      `);
    }
    source.prepare('INSERT INTO media_blobs VALUES (?), (?)').run(owned, foreign);
    source.prepare("INSERT INTO media_refs VALUES ('owned', ?, 'message', 'client-a'), ('foreign', ?, 'message', 'client-b')").run(owned, foreign);
    source.exec("INSERT INTO right_sidebar_tabs VALUES ('old-tab','old-session')");
    target.exec("INSERT INTO right_sidebar_tabs VALUES ('new-tab','old-session')");
    copyVerifiedLegacyConversationState(source, target, 'old-session', [{
      clientId: 'client-a',
      content: `cindy-media://blobs/${owned}.png cindy-media://blobs/${foreign}.png`,
    }], true);
    expect(target.prepare('SELECT hash FROM media_blobs').pluck().all()).toEqual([owned]);
    expect(target.prepare('SELECT id FROM media_refs').pluck().all()).toEqual(['owned']);
    expect(target.prepare('SELECT id FROM right_sidebar_tabs').pluck().all()).toEqual(['new-tab']);
  } finally {
    source.close();
    target.close();
  }
});
