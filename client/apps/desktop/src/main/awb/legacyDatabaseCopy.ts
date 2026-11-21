import type Database from 'better-sqlite3';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractText } from '../sessionTaskSummary.logic.js';
import { LEGACY_UPGRADE_TABLES } from './legacyUpgradeManifest.js';

const MIGRATION_KEY = 'awb-legacy-db-preferences-v2';
const TABLES = Object.entries(LEGACY_UPGRADE_TABLES)
  .filter(([, kind]) => kind === 'preferences').map(([table]) => table);

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function copyLegacyDatabasePreferences(source: Database.Database, target: Database.Database): void {
  target.transaction(() => {
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(MIGRATION_KEY)) return;
    const alreadyImported = !!target.prepare("SELECT 1 FROM migration_meta WHERE key = 'awb-legacy-db-preferences-v1'").get();
    for (const table of TABLES) {
      if (alreadyImported && table !== 'recent_workdirs') continue;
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

function copyRows(
  source: Database.Database, target: Database.Database, table: string,
  where: string, args: unknown[], transform: (record: Record<string, unknown>) => boolean,
): void {
  const columns = commonColumns(source, target, table);
  if (!columns.length) return;
  const list = columns.map(quote).join(', ');
  const select = source.prepare(`SELECT ${list} FROM ${table} ${where}`);
  const insert = target.prepare(
    `INSERT INTO ${table} (${list}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`,
  );
  for (const row of select.iterate(...args) as Iterable<Record<string, unknown>>) {
    if (transform(row)) insert.run(...columns.map(column => row[column]));
  }
}

export function copyLegacyAutomation(source: Database.Database, target: Database.Database): void {
  const key = 'awb-legacy-automation-v1';
  target.transaction(() => {
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key)) return;
    if (!commonColumns(source, target, 'schedules').length) return;
    const sessionExists = target.prepare('SELECT 1 FROM sessions WHERE id = ?');
    copyRows(source, target, 'schedules', '', [], row => {
      if (row.status === 'active') row.status = 'paused';
      row.next_fire_at = null;
      for (const key of ['target_session_id', 'skip_log_session_id']) {
        if (row[key] && !sessionExists.get(row[key])) row[key] = null;
      }
      return true;
    });
    const scheduleExists = target.prepare('SELECT 1 FROM schedules WHERE id = ?');
    copyRows(source, target, 'schedule_runs', '', [], row => {
      if (!scheduleExists.get(row.schedule_id)) return false;
      if (row.session_id && !sessionExists.get(row.session_id)) row.session_id = null;
      if (row.status === 'running') row.status = 'interrupted';
      row.heartbeat_at = null;
      return true;
    });
    target.prepare('INSERT INTO migration_meta (key,value) VALUES (?,?)').run(key, 'done');
  })();
}

/** A local owner explicitly confirmed that the entire source belongs to this
 * account. Keep the destination row on conflicts and preserve clear/delete boundaries. */
export function mergeOwnedLegacyData(source: Database.Database, target: Database.Database): void {
  const key = 'awb-legacy-owned-merge-v1';
  if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key)) return;
  const sourceVersion = source.pragma('data_version', { simple: true });
  let attached = false;
  if (path.isAbsolute(source.name) && process.platform !== 'win32') {
    try {
      target.prepare('ATTACH DATABASE ? AS awb_legacy_upgrade').run(pathToFileURL(source.name).href + '?mode=ro');
      attached = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'SQLITE_CANTOPEN') throw error;
      // Some SQLite builds cannot open ATTACH URI filenames. The separate
      // read-only source connection remains available for streamed copying.
    }
  }
  try {
    target.transaction(() => {
      if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key)) return;
      target.pragma('defer_foreign_keys = ON');
      const targetSession = target.prepare('SELECT status, cleared_at AS clearedAt FROM sessions WHERE id = ?');
      const copy = (table: string, transform: (row: Record<string, unknown>) => boolean = () => true) => {
        copyRows(source, target, table, '', [], transform);
      };
      const hasLiveSession = (value: unknown) => {
        if (typeof value !== 'string') return false;
        const row = targetSession.get(value) as { status?: string } | undefined;
        return !!row && row.status !== 'deleted';
      };
      copy('sessions');
      const originalTitle = source.prepare("SELECT title FROM sessions WHERE id = ?");
      const firstCurrentUser = target.prepare(
        "SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL ORDER BY created_at, rowid LIMIT 1",
      );
      const titleUpdate = target.prepare("UPDATE sessions SET title = ? WHERE id = ? AND title = ?");
      for (const row of target.prepare(
        "SELECT id,title FROM sessions WHERE status IN ('active','archived')",
      ).all() as { id: string; title: string }[]) {
        const old = originalTitle.get(row.id) as { title?: string } | undefined;
        const first = firstCurrentUser.get(row.id) as { content: string } | undefined;
        if (!old?.title || !first) continue;
        const generated = extractText(first.content, 'user').trim().replace(/\s+/g, ' ').slice(0, 80) || 'New Maker';
        if (row.title === generated) titleUpdate.run(old.title, row.id, generated);
      }
      const oldSession = source.prepare('SELECT cleared_at AS clearedAt FROM sessions WHERE id = ?');
      // 2.0.0/2.0.1 assigned fresh IDs to recovered transcript lines.
      // Match an older copy once by its role, text and engine timestamp.
      const previousCopies = new Map<string, { role: string; content: string; createdAt: number }[]>();
      const messageColumns = commonColumns(source, target, 'messages');
      const earlyCopyFields = ['client_id', 'role', 'content', 'created_at'];
      if (earlyCopyFields.every(column => messageColumns.includes(column))) {
        for (const row of target.prepare(`
          SELECT session_id AS sessionId,role,content,created_at AS createdAt
          FROM messages WHERE id = client_id AND role IN ('user','assistant')
        `).all() as { sessionId: string; role: string; content: string; createdAt: number }[]) {
          let copies = previousCopies.get(row.sessionId);
          if (!copies) previousCopies.set(row.sessionId, copies = []);
          copies.push({ role: row.role, content: extractText(row.content, row.role).trim(), createdAt: row.createdAt });
        }
      }
      const sameId = target.prepare('SELECT 1 FROM messages WHERE id = ?');
      const clearBoundaries = new Map<unknown, number | false>();
      if (attached && !previousCopies.size && messageColumns.includes('created_at')) {
        const list = messageColumns.map(quote).join(', ');
        const selected = messageColumns.map(name => 'm.' + quote(name)).join(', ');
        target.exec(`
          INSERT INTO main.messages (${list})
          SELECT ${selected} FROM awb_legacy_upgrade.messages m
          JOIN main.sessions current ON current.id = m.session_id
          JOIN awb_legacy_upgrade.sessions older ON older.id = m.session_id
          WHERE current.status != 'deleted'
            AND m.created_at > max(coalesce(current.cleared_at, -1), coalesce(older.cleared_at, -1))
          ON CONFLICT DO NOTHING
        `);
      } else copy('messages', row => {
        let boundary = clearBoundaries.get(row.session_id);
        if (boundary === undefined) {
          const current = targetSession.get(row.session_id) as { status: string; clearedAt: number | null } | undefined;
          const prior = oldSession.get(row.session_id) as { clearedAt: number | null } | undefined;
          boundary = current && current.status !== 'deleted'
            ? Math.max(current.clearedAt ?? -Infinity, prior?.clearedAt ?? -Infinity) : false;
          clearBoundaries.set(row.session_id, boundary);
        }
        if (boundary === false || Number(row.created_at) <= boundary) return false;
        const copies = previousCopies.get(String(row.session_id));
        if (!copies?.length || sameId.get(row.id) || typeof row.content !== 'string') return true;
        const text = extractText(row.content, String(row.role)).trim();
        if (!text) return true;
        const copyIndex = copies.findIndex(copy => copy.role === row.role && copy.content === text
          && Math.abs(Number(row.created_at) - copy.createdAt) <= 5_000);
        if (copyIndex < 0) return true;
        copies.splice(copyIndex, 1);
        return false;
      });
      copyLegacyDatabasePreferences(source, target);
      for (const table of ['right_sidebar_tabs', 'session_task_tags', 'session_pr_refs'] as const) {
        const group = new Set(commonColumns(source, target, table).includes('session_id')
          ? target.prepare(`SELECT DISTINCT session_id FROM ${table}`).pluck().all() : []);
        copy(table, row => {
          if (!hasLiveSession(row.session_id) || group.has(row.session_id)) return false;
          if (table === 'session_task_tags') {
            if (target.prepare('SELECT 1 FROM task_tags WHERE id = ?').get(row.tag_id)) return true;
            const name = source.prepare('SELECT name FROM task_tags WHERE id = ?').pluck().get(row.tag_id);
            const id = name && target.prepare('SELECT id FROM task_tags WHERE name = ?').pluck().get(name);
            if (!id) return false;
            row.tag_id = id;
          }
          return true;
        });
      }
      copy('media_blobs');
      const existingRefs = commonColumns(source, target, 'media_refs').includes('ref_id')
        ? target.prepare('SELECT 1 FROM media_refs WHERE ref_kind = ? AND ref_id = ? AND hash = ?') : null;
      copy('media_refs', row => {
        if (row.ref_kind === 'session-attachment' && !hasLiveSession(row.ref_id)) return false;
        if (row.origin_session_id && !hasLiveSession(row.origin_session_id)) return false;
        return !existingRefs?.get(row.ref_kind, row.ref_id, row.hash);
      });
      copy('session_goals', row => {
        if (!hasLiveSession(row.session_id)) return false;
        if (['active', 'usageLimited'].includes(String(row.status))) {
          row.status = 'paused';
          row.usage_reset_at = null;
        }
        return true;
      });
      copy('agent_input_queue_snapshots', row => {
        if (hasLiveSession(row.session_id)) {
          target.prepare('INSERT OR IGNORE INTO migration_meta (key,value) VALUES (?,?)')
            .run('awb-legacy-dormant-queue:' + row.session_id, JSON.stringify({ payload: row.payload, updatedAt: row.updated_at }));
        }
        return false;
      });
      copyLegacyAutomation(source, target);
      if (source.pragma('data_version', { simple: true }) !== sourceVersion) throw new Error('旧库仍在被写入，请关闭其他旧客户端后重试。');
      if (target.pragma('main.quick_check', { simple: true }) !== 'ok') throw new Error('合并后的数据库未通过完整性检查。');
      target.prepare('INSERT INTO migration_meta (key,value) VALUES (?,?)').run(key, 'done');
    })();
  } finally {
    if (attached) target.exec('DETACH DATABASE awb_legacy_upgrade');
  }
}


/** The adopted snapshot stays complete. Only the executable state changes
 * before the upgraded runtime starts, and queued inputs remain dormant. */
export function suspendAdoptedLegacyRuntime(target: Database.Database): void {
  const exists = (name: string) => (target.pragma(`table_info(${name})`) as unknown[]).length > 0;
  target.transaction(() => {
    const once = 'awb-legacy-adopted-runtime-suspended-v1';
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(once)) return;
    if (exists('schedules')) target.exec("UPDATE schedules SET status = 'paused', next_fire_at = NULL WHERE status = 'active'");
    if (exists('schedule_runs')) target.exec("UPDATE schedule_runs SET status = 'interrupted', heartbeat_at = NULL WHERE status = 'running'");
    if (exists('session_goals')) target.exec("UPDATE session_goals SET status = 'paused', usage_reset_at = NULL WHERE status IN ('active','usageLimited')");
    if (exists('agent_input_queue_snapshots')) {
      const write = target.prepare('INSERT OR IGNORE INTO migration_meta (key,value) VALUES (?,?)');
      const snapshots = target.prepare('SELECT session_id AS id, payload, updated_at AS updatedAt FROM agent_input_queue_snapshots').all() as
        { id: string; payload: string; updatedAt: number }[];
      for (const { id, ...snapshot } of snapshots) write.run('awb-legacy-dormant-queue:' + id, JSON.stringify(snapshot));
      target.exec('DELETE FROM agent_input_queue_snapshots');
    }
    target.prepare('INSERT INTO migration_meta (key,value) VALUES (?,?)').run(once, 'done');
  })();
}

/** Only called for an independently verified session. Existing tabs and
 * tags may have been edited since the upgrade and win over old UI state. */
export function copyVerifiedLegacyConversationState(
  source: Database.Database,
  target: Database.Database,
  sessionId: string,
  rows: readonly { clientId: string; content: string }[],
  copyUiState: boolean,
  copyRuntimeState = false,
): void {
  const stateTables = [
    'right_sidebar_tabs', 'session_task_tags', 'session_pr_refs',
    ...(copyRuntimeState ? ['session_goals', 'agent_input_queue_snapshots'] : []),
  ] as const;
  for (const table of copyUiState ? stateTables : []) {
    if (!commonColumns(source, target, table).includes('session_id')) continue;
    if (target.prepare(`SELECT 1 FROM ${table} WHERE session_id = ? LIMIT 1`).get(sessionId)) continue;
    if (table === 'agent_input_queue_snapshots') {
      // The normal queue may resume on a subsequent send. Keep recovered
      // inputs as a dormant snapshot that the delivery runtime never reads.
      const snapshot = source.prepare(
        'SELECT payload, updated_at AS updatedAt FROM agent_input_queue_snapshots WHERE session_id = ?',
      ).get(sessionId);
      if (snapshot) target.prepare('INSERT OR IGNORE INTO migration_meta (key,value) VALUES (?,?)')
        .run('awb-legacy-dormant-queue:' + sessionId, JSON.stringify(snapshot));
      continue;
    }
    copyRows(source, target, table, 'WHERE session_id = ?', [sessionId], row => {
      if (table === 'session_task_tags') {
        return !!target.prepare('SELECT 1 FROM task_tags WHERE id = ?').get(row.tag_id);
      }
      if (table === 'session_goals' && ['active', 'usageLimited'].includes(String(row.status))) {
        row.status = 'paused';
        row.usage_reset_at = null;
      }
      return true;
    });
  }

  const refColumns = commonColumns(source, target, 'media_refs');
  const blobColumns = commonColumns(source, target, 'media_blobs');
  if (!refColumns.includes('hash') || !blobColumns.includes('hash')) return;
  const refList = refColumns.map(quote).join(', ');
  const blobList = blobColumns.map(quote).join(', ');
  const selectRefs = source.prepare(`SELECT ${refList} FROM media_refs
    WHERE hash = ? AND ((ref_kind = 'message' AND ref_id = ?)
      OR (ref_kind = 'session-attachment' AND ref_id = ?))`).raw();
  const selectBlob = source.prepare(`SELECT ${blobList} FROM media_blobs WHERE hash = ?`).raw();
  const insertRef = target.prepare(`INSERT INTO media_refs (${refList}) VALUES (${refColumns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`);
  const insertBlob = target.prepare(`INSERT INTO media_blobs (${blobList}) VALUES (${blobColumns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`);
  const importedRefs = new Set<string>();
  for (const row of rows) {
    for (const [, hash] of row.content.matchAll(/cindy-media:\/\/blobs\/([a-f0-9]{64})\./g)) {
      const key = row.clientId + ':' + hash;
      if (importedRefs.has(key)) continue;
      importedRefs.add(key);
      const refs = selectRefs.all(hash, row.clientId, sessionId) as unknown[][];
      if (!refs.length) continue;
      const blob = selectBlob.get(hash) as unknown[] | undefined;
      if (!blob) continue;
      insertBlob.run(...blob);
      for (const ref of refs) insertRef.run(...ref);
    }
  }
}

