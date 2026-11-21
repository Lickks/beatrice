import type Database from 'better-sqlite3';
import fs from 'node:fs/promises';
import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { deriveRemoteHostIdForWorkingDir } from '../../shared/awbProfile.js';
import { sessionCreateToRow } from '../localDb/mapper.js';
import { messages, sessions } from '../localDb/schema.js';
import { extractText } from '../sessionTaskSummary.logic.js';
import { ADOPTED_LEGACY_DATABASE_KEY } from './legacyUpgradeSnapshot.js';
import { LEGACY_UPGRADE_TABLES } from './legacyUpgradeManifest.js';
import type { LegacyUpgradeReport } from '../../shared/legacyUpgradeProgress.js';
import { copyLegacyAutomation, copyLegacyDatabasePreferences, copyVerifiedLegacyConversationState, mergeOwnedLegacyData, suspendAdoptedLegacyRuntime } from './legacyDatabaseCopy.js';

export type LegacySession = {
  id: string;
  title: string;
  binding: string;
  workingDir: string | null;
  remoteHostId: string | null;
  status: 'active' | 'archived';
  model: string;
  source: 'desktop' | 'scheduler' | 'side-chat';
  effort: string | null;
  fastMode: number | null;
  planModeEnabled: number | null;
  notificationsMuted: number | null;
  providerId: string | null;
  createdAt: number | null;
  pinnedAt: number | null;
};
export type ServerSession = {
  id: string;
  title: string;
  resume_id: string | null;
  created_at: string;
  workspace_name: string;
  engine: 'claude' | 'codex';
};
type LegacyMessage = typeof messages.$inferInsert;
/** A 1.x desktop ID can be rebound after an account switch. The latest
 * Server binding and operator's transcript inventory prove ownership of the native conversation. Engine-
 * produced metadata proves each imported turn was run on that conversation.
 * A user row alone can carry a stale SDK ID from before it was sent.
 */
export function ownedLegacyTurns(
  rows: readonly LegacyMessage[],
  nativeId: string,
  agentKind: 'cc' | 'codex',
  bindingCreatedAt: number,
): LegacyMessage[] {
  const owned: LegacyMessage[] = [];
  let turn: LegacyMessage[] = [];
  let verified = false;
  let conflicting = false;
  const flush = () => {
    if (verified && !conflicting) owned.push(...turn);
  };
  for (const row of rows) {
    if (row.role === 'user' || row.role === 'agent_switch' || row.role === 'context_rebuild') {
      flush();
      turn = [];
      verified = false;
      conflicting = false;
      if (row.rewindAt != null || row.role !== 'user' || row.createdAt < bindingCreatedAt) continue;
    } else if (!turn.length) {
      continue;
    }
    turn.push(row);
    if (row.agentKind && row.agentKind !== agentKind) {
      conflicting = true;
      continue;
    }
    if (!row.agentMeta) continue;
    try {
      const meta = JSON.parse(row.agentMeta) as {
        sdkSessionId?: unknown;
        turnCompleted?: unknown;
        nativeForkAnchor?: { sdkSessionId?: unknown; id?: unknown; kind?: unknown; agentKind?: unknown };
      } | null;
      const anchor = meta?.nativeForkAnchor;
      const codexTurn = agentKind === 'codex' && row.role !== 'user';
      const id = codexTurn ? anchor?.sdkSessionId : meta?.sdkSessionId;
      if (typeof id !== 'string' || !id || /^(awb:|usage:|resume_|<pending>$|pending$|new$)/.test(id)) continue;
      if (id !== nativeId) {
        conflicting = true;
      } else if (codexTurn) {
        verified ||= row.role === 'assistant' && meta?.turnCompleted === true && anchor?.agentKind === 'codex'
          && anchor.kind === 'turn' && typeof anchor.id === 'string' && !!anchor.id;
      } else {
        verified ||= row.role === 'assistant' || row.role === 'thinking' || row.role === 'tool_use';
      }
    } catch {
      // Old metadata may be absent or malformed; it cannot prove ownership.
    }
  }
  flush();
  return owned;
}


export type MigrationOutcome = 'restored' | 'updated' | 'existing' | 'unverified';

export function createLegacyConversationMigrationDb(source: Database.Database, target: Database.Database, copyUiState: boolean) {
  let copyRuntimeState = false;
  const defaultKey = copyUiState ? 'awb-legacy-upgrade-v6-preferences' : 'awb-legacy-upgrade-v6';
  let key = defaultKey;
  const destination = drizzle(target);

  const priorPinBackfillComplete = !!target.prepare(
    "SELECT 1 FROM migration_meta WHERE key IN ('awb-legacy-conversations-v4', 'awb-legacy-conversations-v4-preferences') LIMIT 1",
  ).get();
  return {
    adopted(): boolean {
      return !!target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(ADOPTED_LEGACY_DATABASE_KEY);
    },
    configureExclusive(): void {
      key = defaultKey + '-exclusive';
    },
    async copyOwnerFiles(from: string, to: string): Promise<void> {
      try {
        if (!(await fs.lstat(from)).isDirectory()) return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      await fs.cp(from, to, { recursive: true, force: false, filter: async file => {
        const stat = await fs.lstat(file);
        return (stat.isFile() || stat.isDirectory()) && !file.endsWith('.lock') && !file.endsWith('.tmp');
      } });
    },
    suspendAdoptedRuntime(): void {
      suspendAdoptedLegacyRuntime(target);
    },
    mergeExclusive(): void {
      mergeOwnedLegacyData(source, target);
    },
    hasRuntimeData(): boolean {
      for (const table of ['schedules', 'session_goals', 'agent_input_queue_snapshots']) {
        if ((source.pragma(`table_info(${table})`) as unknown[]).length
          && source.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) return true;
      }
      return false;
    },
    configureRuntimeState(enabled: boolean): void {
      copyRuntimeState = copyUiState && enabled;
      key = copyRuntimeState ? defaultKey + '-runtime' : defaultKey;
    },
    needsMigration(): boolean {
      return !target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key);
    },
    prepare(): void {
      if (copyUiState) copyLegacyDatabasePreferences(source, target);
    },
    list(): LegacySession[] {
      if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key)) return [];
      const columns = source.pragma('table_info(sessions)') as { name: string }[];
      if (!columns.length) return [];
      const sdkBinding = "CASE WHEN sdk_session_id LIKE 'awb:sess_%' THEN substr(sdk_session_id, 5) END";
      const binding = columns.some(({ name }) => name === 'awb_session_id')
        ? `coalesce(nullif(awb_session_id, ''), ${sdkBinding})` : sdkBinding;
      const deletedIds = new Set(target.prepare("SELECT id FROM sessions WHERE status NOT IN ('active', 'archived')").pluck().all());
      return (source.prepare(`
        SELECT id, title, source, ${binding} AS binding, working_dir AS workingDir,
               remote_host_id AS remoteHostId, status, model, pinned_at AS pinnedAt, effort,
               fast_mode AS fastMode, plan_mode_enabled AS planModeEnabled,
               notifications_muted AS notificationsMuted, provider_id AS providerId,
               created_at AS createdAt
        FROM sessions WHERE status IN ('active','archived') AND source IN ('desktop','scheduler','side-chat') AND binding IS NOT NULL
        ORDER BY updated_at DESC, id
      `).all() as LegacySession[]).filter(({ id }) => !deletedIds.has(id));
    },

    apply(legacy: LegacySession, server: ServerSession, workingDir: string, mayRestorePin: boolean): MigrationOutcome {
      const createdAt = Date.parse(server.created_at);
      if (!Number.isFinite(createdAt) || !server.resume_id) return 'unverified';
      const agentKind = server.engine === 'codex' ? 'codex' : 'cc';
      const sourceRows = source.prepare(`
        SELECT m.id, m.client_id AS clientId, m.session_id AS sessionId, m.role,
               m.content, m.tool_use_id AS toolUseId, m.agent_meta AS agentMeta,
               m.agent_kind AS agentKind, m.created_at AS createdAt, m.rewind_at AS rewindAt
        FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ? AND (m.rewind_at IS NULL OR m.role IN ('user','agent_switch','context_rebuild'))
          AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        ORDER BY m.created_at, m.rowid
      `).all(legacy.id) as LegacyMessage[];
      const rows = ownedLegacyTurns(sourceRows, server.resume_id, agentKind, createdAt);
      const firstUser = rows.find(row => row.role === 'user');
      if (!firstUser) return 'unverified';
      const generatedTitle = extractText(firstUser.content, 'user').trim().replace(/\s+/g, ' ').slice(0, 80) || 'New Maker';
      // A conversation may have been renamed before it was rebound to the
      // current account. Only the device-confirmed claim includes old titles.
      const title = copyUiState ? legacy.title ?? generatedTitle : generatedTitle;
      const lastMessageAt = rows[rows.length - 1].createdAt;

      return destination.transaction((tx) => {
        const existing = target.prepare('SELECT awb_session_id AS binding, status, title FROM sessions WHERE id = ?')
          .get(legacy.id) as { binding: string | null; status: string; title: string } | undefined;
        if (existing) {
          if (existing.binding !== legacy.binding || !['active', 'archived'].includes(existing.status)
            || !target.prepare('SELECT 1 FROM messages WHERE session_id = ? AND id = ?').get(legacy.id, firstUser.id)) return 'existing';
          const visible = target.prepare(`
            SELECT 1 FROM messages m JOIN sessions s ON s.id = m.session_id
            WHERE m.session_id = ? AND m.id = ? AND m.rewind_at IS NULL
              AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
          `);
          const remainingRows = rows.filter(row => visible.get(legacy.id, row.id));
          if (!remainingRows.length) return 'existing';
          copyVerifiedLegacyConversationState(source, target, legacy.id, remainingRows, copyUiState, copyRuntimeState);
          const titlePatched = title !== generatedTitle && existing.title === generatedTitle
            && tx.update(sessions).set({ title }).where(and(eq(sessions.id, legacy.id), eq(sessions.title, generatedTitle))).run().changes > 0;
          const pinPatched = !priorPinBackfillComplete && mayRestorePin && legacy.pinnedAt !== null
            && tx.update(sessions).set({ pinnedAt: legacy.pinnedAt }).where(and(
              eq(sessions.id, legacy.id), eq(sessions.status, 'active'), isNull(sessions.pinnedAt), eq(sessions.updatedAt, lastMessageAt),
            )).run().changes > 0;
          return titlePatched || pinPatched ? 'updated' : 'existing';
        }
        tx.insert(sessions).values({
          ...sessionCreateToRow(legacy.id, {
            agentKind, model: legacy.model, workingDir, source: legacy.source,
            ...(copyUiState ? {
              effort: legacy.effort ?? undefined,
              fastMode: !!legacy.fastMode,
              planModeEnabled: !!legacy.planModeEnabled,
              providerId: legacy.providerId,
            } : {}),
            remoteHostId: deriveRemoteHostIdForWorkingDir(workingDir, null),
          }, copyUiState ? legacy.createdAt ?? firstUser.createdAt : firstUser.createdAt),
          awbSessionId: server.id,
          sdkSessionId: server.engine === 'codex' ? server.resume_id : `awb:${server.id}`,
          title,
          status: legacy.status,
          notificationsMuted: copyUiState && !!legacy.notificationsMuted,
          pinnedAt: legacy.status === 'active' ? legacy.pinnedAt : null,
          userSendAt: rows.findLast(row => row.role === 'user')?.createdAt ?? firstUser.createdAt,
          updatedAt: lastMessageAt,
        }).run();
        const insert = tx.insert(messages);
        for (const row of rows) insert.values(row).run();
        copyVerifiedLegacyConversationState(source, target, legacy.id, rows, copyUiState, copyRuntimeState);
        return 'restored';
      });
    },

    complete(): LegacyUpgradeReport {
      if (copyRuntimeState) copyLegacyAutomation(source, target);
      const adopted = !!target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(ADOPTED_LEGACY_DATABASE_KEY);
      const remainingTables: string[] = [];
      const tableCounts: LegacyUpgradeReport['tableCounts'] = [];
      const actualTables = source.prepare(
        "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'",
      ).pluck().all() as string[];
      for (const table of actualTables) {
        const kind = LEGACY_UPGRADE_TABLES[table as keyof typeof LEGACY_UPGRADE_TABLES];
        if (kind === 'derived' || kind === 'internal') continue;
        const quote = (identifier: string) => '"' + identifier.replaceAll('"', '""') + '"';
        const name = quote(table);
        const sourceCount = source.prepare(`SELECT count(*) FROM ${name}`).pluck().get() as number;
        if (!sourceCount) continue;
        if (!adopted && (!kind || kind === 'retained')) {
          remainingTables.push(table);
          continue;
        }
        const columns = (source.pragma(`table_info(${name})`) as { name: string; pk: number }[])
          .filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => quote(column.name));
        let matching = 0;
        if ((target.pragma(`table_info(${name})`) as unknown[]).length) {
          if (adopted) {
            const count = target.prepare(`SELECT count(*) FROM ${name}`).pluck().get() as number;
            matching = Math.min(sourceCount, count);
          } else if (columns.length) {
            const keyList = columns.join(', ');
            const keyOf = (row: unknown[]) => columns.length === 1 ? row[0] : JSON.stringify(row);
            const present = new Set<unknown>();
            for (const row of target.prepare(`SELECT ${keyList} FROM ${name}`).raw().iterate() as Iterable<unknown[]>) {
              present.add(keyOf(row));
            }
            for (const row of source.prepare(`SELECT ${keyList} FROM ${name}`).raw().iterate() as Iterable<unknown[]>) {
              if (present.has(keyOf(row))) matching++;
            }
          }
        }
        if (matching < sourceCount) remainingTables.push(table);
        tableCounts.push({ table, source: sourceCount, matching });
      }
      const sessionsEligible = (source.pragma('table_info(sessions)') as unknown[]).length
        ? source.prepare("SELECT id FROM sessions WHERE status IN ('active','archived') AND source IN ('desktop','scheduler','side-chat')").pluck().all()
        : [];
      const lookup = target.prepare("SELECT 1 FROM sessions WHERE id = ? AND status IN ('active','archived')");
      const sessionCount = sessionsEligible.reduce<number>((count, id) => count + Number(!!lookup.get(id)), 0);
      const report: LegacyUpgradeReport = {
        sourceSessions: sessionsEligible.length,
        presentSessions: sessionCount,
        unclaimedPreferences: !copyUiState,
        remainingTables,
        tableCounts,
      };
      target.transaction(() => {
        target.prepare('INSERT OR REPLACE INTO migration_meta (key,value) VALUES (?, ?)').run(key + '-report', JSON.stringify(report));
        target.prepare('INSERT OR IGNORE INTO migration_meta (key,value) VALUES (?, ?)').run(key, 'done');
      })();
      return report;
    },
  };
}

export type LegacyConversationMigrationDb = ReturnType<typeof createLegacyConversationMigrationDb>;
