import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { copyRows } from './legacyDatabaseCopy.js';

type Row = Record<string, unknown>;
type Db = Database.Database;
type BlobRow = { hash: string; ext: string; mime_type: string; bytes: number };
type MediaReader = (blob: BlobRow) => Promise<AsyncIterable<Uint8Array> | null>;
type MediaWriter = (blob: BlobRow, chunks: AsyncIterable<Uint8Array>) => Promise<void>;

const TABLES = ['sessions', 'messages', 'media_blobs', 'media_refs'] as const;
const FORMAT = 1;
export const MIGRATION_MEDIA_CHUNK_BYTES = 1024 * 1024;

function migratable(row: Row): boolean {
  return (row.status === 'active' || row.status === 'archived') &&
    (row.agent_kind === 'cc' || row.agent_kind === 'codex') &&
    row.hidden_at == null &&
    isAwbBackedSession(row.working_dir as string | null, row.remote_host_id as string | null);
}

async function* verifyMedia(blob: BlobRow, chunks: AsyncIterable<Uint8Array>) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.byteLength;
    if (!chunk.byteLength || chunk.byteLength > MIGRATION_MEDIA_CHUNK_BYTES || bytes > blob.bytes) {
      throw new Error('迁移包中的附件内容不完整。请在旧电脑重新导出。');
    }
    hash.update(chunk);
    yield chunk;
  }
  if (!bytes || bytes !== blob.bytes || hash.digest('hex') !== blob.hash) {
    throw new Error('附件内容与会话记录不一致。请确认旧电脑上的附件可以打开，再重新导出。');
  }
}

export async function exportSoloSessions(source: Db, bundle: Db, owner: string, readMedia: MediaReader) {
  const { sessions, referenced } = source.transaction(() => bundle.transaction(() => {
    bundle.exec('CREATE TABLE manifest (version INTEGER, owner TEXT);');
    bundle.prepare('INSERT INTO manifest VALUES (?, ?)').run(FORMAT, owner);
    for (const table of TABLES) {
      // Preserve SQLite types without copying runtime triggers or unrelated account tables.
      const columns = source.pragma(`table_info(${table})`) as { name: string }[];
      const definitions = columns.map(({ name }) => {
        const quoted = `"${name.replaceAll('"', '""')}"`;
        return name === (table === 'media_blobs' ? 'hash' : 'id') ? `${quoted} PRIMARY KEY` : quoted;
      });
      bundle.exec(`CREATE TABLE ${table} (${definitions.join(', ')})`);
    }
    bundle.exec(`CREATE TABLE media_files (
      hash TEXT NOT NULL, part INTEGER NOT NULL, content BLOB NOT NULL, PRIMARY KEY (hash, part)
    ) WITHOUT ROWID`);

    const exportedSessions = new Map<unknown, unknown>();
    copyRows(source, bundle, 'sessions', "WHERE status IN ('active','archived')", [], row => {
      if (!migratable(row)) return false;
      exportedSessions.set(row.id, row.cleared_at ?? -1);
      // One-time local grants and execution state belong to the original device.
      row.extra_dirs = '[]';
      row.writable_dirs = '[]';
      row.active_turn_started_at = null;
      row.active_turn_pid = null;
      row.awb_quota_resume_at = null;
      row.awb_quota_resume_mode = null;
      if (row.scheduled_model_baseline) row.model = row.scheduled_model_baseline;
      row.scheduled_model_baseline = null;
      return true;
    });

    const exportedMessages = new Set<unknown>();
    for (const [id, clearedAt] of exportedSessions) {
      copyRows(source, bundle, 'messages', 'WHERE session_id = ? AND created_at > ? ORDER BY rowid', [id, clearedAt], row => {
        exportedMessages.add(row.id);
        exportedMessages.add(row.client_id);
        return true;
      });
    }
    const referenced = new Set<unknown>();
    copyRows(source, bundle, 'media_refs', "WHERE ref_kind IN ('session-attachment','message')", [], row => {
      const included = row.ref_kind === 'message'
        ? exportedMessages.has(row.ref_id) : exportedSessions.has(row.ref_id);
      if (included) referenced.add(row.hash);
      return included;
    });
    for (const hash of referenced) {
      copyRows(source, bundle, 'media_blobs', 'WHERE hash = ?', [hash], () => true);
    }
    bundle.exec('CREATE INDEX migration_message_session ON messages(session_id)');
    return { sessions: exportedSessions.size, referenced };
  })())();

  const readBlob = bundle.prepare('SELECT * FROM media_blobs WHERE hash = ?');
  const insertFile = bundle.prepare('INSERT INTO media_files VALUES (?, ?, ?)');
  const removeBlob = bundle.prepare('DELETE FROM media_blobs WHERE hash = ?');
  let missingMedia = 0;
  for (const hash of referenced) {
    const blob = readBlob.get(hash) as BlobRow | undefined;
    const contents = blob && await readMedia(blob);
    if (!blob || !contents) {
      missingMedia++;
      removeBlob.run(hash);
      continue;
    }
    let part = 0;
    bundle.exec('BEGIN');
    try {
      for await (const chunk of verifyMedia(blob, contents)) {
        insertFile.run(blob.hash, part++, chunk);
      }
      bundle.exec('COMMIT');
    } finally {
      if (bundle.inTransaction) bundle.exec('ROLLBACK');
    }
  }
  bundle.exec('DELETE FROM media_refs WHERE hash NOT IN (SELECT hash FROM media_blobs)');
  return { sessions, missingMedia };
}

export async function importSoloSessions(bundle: Db, target: Db, owner: string, writeMedia: MediaWriter) {
  bundle.pragma('trusted_schema = OFF');
  bundle.exec('BEGIN');
  try {
    if (readMigrationOwner(bundle) !== owner) {
      throw new Error('请登录导出时使用的 Beatrice 服务和账号，再导入此迁移包。');
    }
    // Keep the eligibility check and merge under the same write reservation.
    // The migration can await media I/O, so use explicit transaction boundaries.
    target.exec('BEGIN IMMEDIATE');
    try {
      const result = await mergeSessions(bundle, target, writeMedia);
      target.exec('COMMIT');
      return result;
    } finally {
      if (target.inTransaction) target.exec('ROLLBACK');
    }
  } finally {
    bundle.exec('ROLLBACK');
  }
}

export function readMigrationOwner(bundle: Db): string {
  bundle.pragma('trusted_schema = OFF');
  const tables = new Map((bundle.pragma('table_list') as { schema: string; name: string; type: string }[])
    .filter(row => row.schema === 'main').map(row => [row.name, row.type]));
  for (const table of ['manifest', ...TABLES, 'media_files']) {
    if (tables.get(table) !== 'table') throw new Error('无法识别迁移包。请选择 Beatrice 导出的文件。');
  }
  const manifest = bundle.prepare('SELECT version, owner FROM manifest LIMIT 1').get() as
    { version: number; owner: string } | undefined;
  if (manifest?.version !== FORMAT) throw new Error('迁移包版本不受支持。请更新两台电脑的 Beatrice 后重新导出。');
  if (typeof manifest.owner !== 'string' || !manifest.owner) throw new Error('迁移包缺少账号信息。请重新导出。');
  return manifest.owner;
}

async function mergeSessions(bundle: Db, target: Db, writeMedia: MediaWriter) {
  const existingSession = target.prepare('SELECT 1 FROM sessions WHERE id = ?');
  const newSessions = new Set<unknown>();
  let skipped = 0;
  for (const row of bundle.prepare('SELECT * FROM sessions').iterate() as Iterable<Row>) {
    if (typeof row.id !== 'string' || !row.id || !migratable(row)) throw new Error('迁移包包含无效的会话。请重新导出。');
    if (existingSession.get(row.id)) skipped++;
    else newSessions.add(row.id);
  }
  if (!newSessions.size) return { imported: 0, skipped };

  const messageRefIds = new Set<unknown>();
  const readMessages = bundle.prepare('SELECT id, client_id FROM messages WHERE session_id = ?');
  for (const id of newSessions) {
    for (const row of readMessages.iterate(id) as Iterable<Row>) {
      messageRefIds.add(row.id);
      messageRefIds.add(row.client_id);
    }
  }
  const isNewRef = (row: Row) =>
    (row.ref_kind === 'message' && messageRefIds.has(row.ref_id)) ||
    (row.ref_kind === 'session-attachment' && newSessions.has(row.ref_id));
  const newHashes = new Set<unknown>();
  for (const row of bundle.prepare('SELECT * FROM media_refs').iterate() as Iterable<Row>) {
    if (isNewRef(row)) newHashes.add(row.hash);
  }
  const readBlob = bundle.prepare('SELECT * FROM media_blobs WHERE hash = ?');
  const readChunks = bundle.prepare(`
    SELECT part, CASE WHEN length(content) <= ? THEN content END AS content
      FROM media_files WHERE hash = ? ORDER BY part
  `);
  for (const hash of newHashes) {
    const blob = readBlob.get(hash) as BlobRow | undefined;
    if (!blob) throw new Error('迁移包缺少附件数据。请重新导出。');
    const parts = readChunks.iterate(MIGRATION_MEDIA_CHUNK_BYTES, hash) as Iterable<{
      part: number; content: unknown;
    }>;
    async function* chunks() {
      let expectedPart = 0;
      for (const { part, content } of parts) {
        if (part !== expectedPart++ || !(content instanceof Uint8Array)) {
          throw new Error('迁移包中的附件内容不完整。请重新导出。');
        }
        yield content;
      }
    }
    await writeMedia(blob, verifyMedia(blob, chunks()));
  }

  target.pragma('defer_foreign_keys = ON');
  copyRows(bundle, target, 'sessions', '', [], row => {
    if (!newSessions.has(row.id)) return false;
    if (row.parent_session_id && !newSessions.has(row.parent_session_id) &&
        !existingSession.get(row.parent_session_id)) row.parent_session_id = null;
    row.extra_dirs = '[]';
    row.writable_dirs = '[]';
    row.permission_mode = 'ask';
    row.active_turn_started_at = null;
    row.active_turn_pid = null;
    row.awb_quota_resume_at = null;
    row.awb_quota_resume_mode = null;
    row.scheduled_model_baseline = null;
    return true;
  });
  for (const id of newSessions) {
    copyRows(bundle, target, 'messages', 'WHERE session_id = ? ORDER BY rowid', [id], () => true);
  }
  for (const hash of newHashes) {
    copyRows(bundle, target, 'media_blobs', 'WHERE hash = ?', [hash], () => true);
  }
  copyRows(bundle, target, 'media_refs', '', [], isNewRef);
  return { imported: newSessions.size, skipped };
}
