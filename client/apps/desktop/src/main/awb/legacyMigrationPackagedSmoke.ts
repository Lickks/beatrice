import fs from 'node:fs';
import type Database from 'better-sqlite3';

import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import { getDbPathForUser } from '../localDb/index.js';
import { startLegacyConversationMigrationWorker } from './legacyConversationMigrationClient.js';

const FIXTURE_SOURCE = '__smoke_legacy_source__';
const KEEP = '__legacy_smoke_keep__';
const RESTORE = '__legacy_smoke_restore__';

/** Exercise the packaged worker and its actual SQLite adapter. Record IDs
 * added here are confined to the launcher’s temporary userData directory. */
export async function runLegacyMigrationPackagedSmoke(db: Database.Database, useProfileFixture: boolean): Promise<void> {
  const sourcePath = getDbPathForUser(FIXTURE_SOURCE);
  if (useProfileFixture) {
    if (!fs.existsSync(sourcePath)) throw new Error('Missing legacy smoke database fixture');
  } else {
    const insert = db.prepare('INSERT INTO sessions (id,title,created_at,updated_at) VALUES (?,?,?,?)');
    insert.run(KEEP, 'new account title', 1000, 1000);
    await db.backup(sourcePath);
    const legacy = createBetterSqliteDatabase(sourcePath, { fileMustExist: true });
    try {
      legacy.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('old title', KEEP);
      legacy.prepare('INSERT INTO sessions (id,title,created_at,updated_at) VALUES (?,?,?,?)')
        .run(RESTORE, 'original title', 1000, 1000);
      legacy.prepare('INSERT INTO messages (id,client_id,session_id,role,content,created_at) VALUES (?,?,?,?,?,?)')
        .run(RESTORE, RESTORE, RESTORE, 'user', 'original message', 1000);
    } finally {
      legacy.close();
    }
  }

  const existing = db.prepare("SELECT id,title FROM sessions WHERE status = 'active' ORDER BY created_at DESC LIMIT 1")
    .get() as { id: string; title: string } | undefined;
  const beforeMessages = db.prepare('SELECT COUNT(*) FROM messages').pluck().get() as number;
  const worker = startLegacyConversationMigrationWorker(sourcePath, db.name, true, () => true);
  try {
    await worker.configureExclusive();
    await worker.mergeExclusive();
    const report = await worker.complete();
    if (await worker.needsMigration() || report.presentSessions === 0) throw new Error('Legacy worker did not commit the smoke merge');
    if (!useProfileFixture && (
      db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get(RESTORE) !== 'original title'
      || db.prepare('SELECT content FROM messages WHERE id = ?').pluck().get(RESTORE) !== 'original message'
    )) throw new Error('Legacy worker did not preserve the original conversation');
    if (useProfileFixture && (db.prepare('SELECT COUNT(*) FROM messages').pluck().get() as number) <= beforeMessages) {
      throw new Error('Legacy worker did not import messages from the profile fixture');
    }
    if (existing && db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get(existing.id) !== existing.title) {
      throw new Error('Legacy worker modified the current account title');
    }
  } finally {
    await worker.close();
  }
}
