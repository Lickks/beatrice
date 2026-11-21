import type Database from 'better-sqlite3';

import { LOCAL_DATA_OWNER_ID } from '../appSessionState.js';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import { getDbPathForUser, getRawDb } from '../localDb/index.js';
import { hasConfirmedLegacyAwbPreferences } from './legacyPreferences.js';

const MIGRATION_KEY = 'awb-legacy-db-preferences-v1';
const TABLES = [
  'project_aliases',
  'custom_mcp_servers',
  'custom_providers',
  'task_tags',
  'workspace_terminal_tabs',
] as const;

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function copyLegacyDatabasePreferences(source: Database.Database, target: Database.Database): void {
  target.transaction(() => {
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(MIGRATION_KEY)) return;
    for (const table of TABLES) {
      const columns = commonColumns(source, target, table);
      if (!columns.length) continue;
      const columnList = columns.map(quote).join(', ');
      const rows = source.prepare(`SELECT ${columnList} FROM ${table}`).raw().iterate() as Iterable<unknown[]>;
      const existingWorkspaces = table === 'workspace_terminal_tabs'
        ? new Set(target.prepare('SELECT DISTINCT workspace_key FROM workspace_terminal_tabs').pluck().all())
        : null;
      const workspaceColumn = columns.indexOf('workspace_key');
      const insert = target.prepare(
        `INSERT INTO ${table} (${columnList}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`,
      );
      for (const row of rows) {
        if (!existingWorkspaces?.has(row[workspaceColumn])) insert.run(...row);
      }
    }
    target.prepare('INSERT INTO migration_meta (key, value) VALUES (?, ?)').run(MIGRATION_KEY, 'done');
  })();
}

function commonColumns(source: Database.Database, target: Database.Database, table: string): string[] {
  const old = new Set((source.pragma(`table_info(${table})`) as { name: string }[]).map(({ name }) => name));
  return (target.pragma(`table_info(${table})`) as { name: string }[])
    .map(({ name }) => name)
    .filter((name) => old.has(name));
}

/** Only called for an independently verified session. Existing tabs and
 * tags may have been edited since the upgrade and win over old UI state. */
export function copyVerifiedLegacyConversationState(
  source: Database.Database,
  target: Database.Database,
  sessionId: string,
  rows: readonly { clientId: string; content: string }[],
  copyUiState: boolean,
): void {
  const stateTables = ['right_sidebar_tabs', 'session_task_tags', 'session_pr_refs'] as const;
  for (const table of copyUiState ? stateTables : []) {
    const columns = commonColumns(source, target, table);
    if (!columns.includes('session_id')) continue;
    if (target.prepare(`SELECT 1 FROM ${table} WHERE session_id = ? LIMIT 1`).get(sessionId)) continue;
    const list = columns.map(quote).join(', ');
    const old = source.prepare(`SELECT ${list} FROM ${table} WHERE session_id = ?`).raw().all(sessionId) as unknown[][];
    const insert = target.prepare(`INSERT INTO ${table} (${list}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`);
    const tagIndex = columns.indexOf('tag_id');
    for (const row of old) {
      if (tagIndex >= 0 && !target.prepare('SELECT 1 FROM task_tags WHERE id = ?').get(row[tagIndex])) continue;
      insert.run(...row);
    }
  }

  const refColumns = commonColumns(source, target, 'media_refs');
  const blobColumns = commonColumns(source, target, 'media_blobs');
  if (!refColumns.includes('hash') || !blobColumns.includes('hash')) return;
  const refList = refColumns.map(quote).join(', ');
  const blobList = blobColumns.map(quote).join(', ');
  const selectRefs = source.prepare(`SELECT ${refList} FROM media_refs WHERE ref_kind = 'message' AND ref_id = ? AND hash = ?`).raw();
  const selectBlob = source.prepare(`SELECT ${blobList} FROM media_blobs WHERE hash = ?`).raw();
  const insertRef = target.prepare(`INSERT INTO media_refs (${refList}) VALUES (${refColumns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`);
  const insertBlob = target.prepare(`INSERT INTO media_blobs (${blobList}) VALUES (${blobColumns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`);
  for (const row of rows) {
    for (const [, hash] of row.content.matchAll(/cindy-media:\/\/blobs\/([a-f0-9]{64})\./g)) {
      const refs = selectRefs.all(row.clientId, hash) as unknown[][];
      if (!refs.length) continue;
      const blob = selectBlob.get(hash) as unknown[] | undefined;
      if (!blob) continue;
      insertBlob.run(...blob);
      for (const ref of refs) insertRef.run(...ref);
    }
  }
}

/** Runs before the database is handed to its worker and tool registries hydrate. */
export function migrateLegacyAwbDatabasePreferences(owner: string): void {
  if (!hasConfirmedLegacyAwbPreferences(owner)) return;
  const source = createBetterSqliteDatabase(getDbPathForUser(LOCAL_DATA_OWNER_ID), { readonly: true, fileMustExist: true });
  try {
    copyLegacyDatabasePreferences(source, getRawDb());
  } finally {
    source.close();
  }
}
