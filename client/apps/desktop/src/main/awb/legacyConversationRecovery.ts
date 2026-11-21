import fs from 'node:fs';

import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import {
  buildSshProjectWorkingDir,
  deriveRemoteHostIdForWorkingDir,
  reconstructSshProjectWorkingDir,
  sshScratchWorkspaceName,
} from '../../shared/awbProfile.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  LOCAL_DATA_OWNER_ID,
} from '../appSessionState.js';
import { getCurrentDbClientUserId } from '../localDb/client/current.js';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import { getDbPathForUser } from '../localDb/index.js';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
import { sessionCreateToRow } from '../localDb/mapper.js';
import { messages, sessions } from '../localDb/schema.js';
import { extractText } from '../sessionTaskSummary.logic.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { hasConfirmedLegacyAwbPreferences } from './legacyPreferences.js';
import { copyVerifiedLegacyConversationState } from './legacyDatabasePreferences.js';
import { AwbHttpError } from './httpClient.js';
import { isAwbOffline, onAwbReachabilityChange } from './reachability.js';
import { awbDataOwnerId, readAwbSessionCredentials, readAwbState, resolveAwbControlPlaneUrl } from './store.js';

const log = createLogger('awb/legacy-conversation-recovery');
const RECOVERY_KEY = 'awb-legacy-conversations-v4';
const RECOVERY_BATCH_SIZE = 4;
const RECOVERY_RETRY_DELAY_MS = 30_000;
const recoveredOwners = new Set<string>();
const recoveringScopes = new Set<string>();

type TranscriptEngine = 'claude-code' | 'codex';
type LegacySession = {
  id: string;
  binding: string;
  workingDir: string | null;
  remoteHostId: string | null;
  status: 'active' | 'archived';
  model: string;
  pinnedAt: number | null;
};
type ServerSession = {
  id: string;
  title: string;
  resume_id: string | null;
  created_at: string;
  workspace_name: string;
  engine: 'claude' | 'codex';
};
type LegacyMessage = typeof messages.$inferInsert;
type TranscriptInventory = { files: { path: string }[]; truncated: boolean };
type RecoveryResult = 'restored' | 'unverified' | 'pending' | 'existing';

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

function restoreConversation(
  targetPath: string,
  legacyDb: ReturnType<typeof createBetterSqliteDatabase>,
  legacy: LegacySession,
  server: ServerSession,
  workingDir: string,
  rows: readonly LegacyMessage[],
  copyUiState: boolean,
): boolean {
  const firstUser = rows.find((row) => row.role === 'user');
  if (!firstUser) return false;
  const agentKind = server.engine === 'codex' ? 'codex' : 'cc';
  const db = createBetterSqliteDatabase(targetPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 100');
    const target = drizzle(db);
    return target.transaction((tx) => {
      const inserted = tx.insert(sessions).values({
        ...sessionCreateToRow(legacy.id, { agentKind, model: legacy.model, workingDir, remoteHostId: deriveRemoteHostIdForWorkingDir(workingDir, null) }, firstUser.createdAt),
        awbSessionId: server.id,
        sdkSessionId: server.engine === 'codex' ? server.resume_id : `awb:${server.id}`,
        title: extractText(firstUser.content, 'user').trim().replace(/\s+/g, ' ').slice(0, 80) || 'New Maker',
        status: legacy.status,
        pinnedAt: legacy.status === 'active' ? legacy.pinnedAt : null,
        userSendAt: rows.findLast((row) => row.role === 'user')?.createdAt ?? firstUser.createdAt,
        updatedAt: rows[rows.length - 1].createdAt,
      }).onConflictDoNothing().run();
      if (!inserted.changes) return false;
      for (const row of rows) {
        tx.insert(messages).values(row).run();
      }
      copyVerifiedLegacyConversationState(legacyDb, db, legacy.id, rows, copyUiState);
      return true;
    });
  } finally {
    db.close();
  }
}

async function recoverLegacyConversations(ownerId: string, isCurrent: () => boolean): Promise<boolean> {
  const legacyPath = getDbPathForUser(LOCAL_DATA_OWNER_ID);
  if (!fs.existsSync(legacyPath)) return true;

  const copyUiState = hasConfirmedLegacyAwbPreferences(ownerId);
  const recoveryKey = copyUiState ? `${RECOVERY_KEY}-preferences` : RECOVERY_KEY;
  const targetPath = getDbPathForUser(ownerId);
  const target = createBetterSqliteDatabase(targetPath, { readonly: true, fileMustExist: true });
  let existing: Map<string, { id: string; pinnedAt: number | null; status: string }>;
  try {
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(recoveryKey)) return true;
    existing = new Map((target.prepare('SELECT id, pinned_at AS pinnedAt, status FROM sessions').all() as { id: string; pinnedAt: number | null; status: string }[]).map(row => [row.id, row]));
  } finally {
    target.close();
  }

  const legacy = createBetterSqliteDatabase(legacyPath, { readonly: true, fileMustExist: true });
  try {
    const columns = legacy.pragma('table_info(sessions)') as { name: string }[];
    if (!columns.length) return true;
    const sdkBinding = "CASE WHEN sdk_session_id LIKE 'awb:sess_%' THEN substr(sdk_session_id, 5) END";
    const binding = columns.some(({ name }) => name === 'awb_session_id')
      ? `coalesce(nullif(awb_session_id, ''), ${sdkBinding})` : sdkBinding;
    const candidates = (legacy.prepare(`
      SELECT id, ${binding} AS binding, working_dir AS workingDir, remote_host_id AS remoteHostId, status, model, pinned_at AS pinnedAt
      FROM sessions WHERE status IN ('active', 'archived') AND source = 'desktop' AND binding IS NOT NULL
      ORDER BY updated_at DESC, id
    `).all() as LegacySession[]).filter((row) => {
      const destination = existing.get(row.id);
      return !destination || destination.status === 'active' || destination.status === 'archived';
    });
    if (!isCurrent()) return false;
    if (candidates.length) {
      const client = createAwbNodeClient();
      let sshProjects: Promise<Set<string>> | undefined;
      const inventories = new Map<TranscriptEngine, Promise<TranscriptInventory>>();
      const readMessages = legacy.prepare(`
        SELECT m.id, m.client_id AS clientId, m.session_id AS sessionId, m.role,
               m.content, m.tool_use_id AS toolUseId, m.agent_meta AS agentMeta,
               m.agent_kind AS agentKind, m.created_at AS createdAt, m.rewind_at AS rewindAt
        FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ? AND (m.rewind_at IS NULL OR m.role IN ('user', 'agent_switch', 'context_rebuild'))
          AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        ORDER BY m.created_at, m.rowid
      `);
      const recoverCandidate = async (candidate: LegacySession): Promise<RecoveryResult> => {
        let server: ServerSession;
        try {
          server = await client.rpc<ServerSession>('session_get', { session_id: candidate.binding });
        } catch (error) {
          if (error instanceof AwbHttpError && error.code === 'not_found') return 'unverified';
          throw error;
        }
        if (!isCurrent()) return 'pending';
        if (server.id !== candidate.binding || server.title !== candidate.id.slice(0, 48)
          || !server.resume_id || !server.workspace_name || !['claude', 'codex'].includes(server.engine)) return 'unverified';
        const agent: TranscriptEngine = server.engine === 'codex' ? 'codex' : 'claude-code';
        // session_set_resume accepts a caller-supplied ID. Independently prove
        // that this engine conversation resides in the signed-in operator's home.
        if (!inventories.has(agent)) {
          inventories.set(agent, client.rpc<TranscriptInventory>('transcript_list', { agent }).catch((error: unknown) => {
            inventories.delete(agent);
            throw error;
          }));
        }
        const inventory = await inventories.get(agent);
        if (!isCurrent() || !inventory) return 'pending';
        const suffix = agent === 'codex' ? `-${server.resume_id}.jsonl` : `/${server.resume_id}.jsonl`;
        if (inventory.files.filter(({ path }) => path.endsWith(suffix)).length !== 1) {
          return inventory.truncated ? 'pending' : 'unverified';
        }
        const createdAt = Date.parse(server.created_at);
        if (!Number.isFinite(createdAt)) return 'unverified';
        const verified = ownedLegacyTurns(
          readMessages.all(candidate.id) as LegacyMessage[],
          server.resume_id,
          agent === 'codex' ? 'codex' : 'cc',
          createdAt,
        );
        if (!verified.length) return 'unverified';
        let workingDir = `awb://${server.workspace_name}`;
        const sshWorkdir = reconstructSshProjectWorkingDir(candidate.workingDir, candidate.remoteHostId);
        if (sshWorkdir && sshScratchWorkspaceName(sshWorkdir) === server.workspace_name) {
          sshProjects ??= client.rpc<{ hosts: { id: string; projects: { dir: string }[] }[] }>('ssh_host_list').then(
            ({ hosts }) => new Set(hosts.flatMap(({ id, projects }) =>
              (projects ?? []).map(({ dir }) => buildSshProjectWorkingDir(id, dir)))),
            (error: unknown) => {
              sshProjects = undefined;
              throw error;
            },
          );
          if ((await sshProjects).has(sshWorkdir)) workingDir = sshWorkdir;
        }
        if (!isCurrent()) return 'pending';
        if (existing.has(candidate.id)) {
          const { loadSidebarSettingsSnapshot } = await import('../sidebarSettingsStore.js');
          if (!isCurrent()) return 'pending';
          const sidebar = loadSidebarSettingsSnapshot();
          const mayRestorePin = candidate.pinnedAt !== null && (!sidebar.pinnedOrderIsAuthoritative || sidebar.pinnedOrder.includes(candidate.id));
          // 2.0.2 carried original message IDs across the boundary. Require
          // one of those rows before repairing metadata in a populated destination.
          const db = createBetterSqliteDatabase(targetPath, { fileMustExist: true });
          try {
            db.pragma('busy_timeout = 100');
            const target = drizzle(db);
            const hasOriginalRows = db.prepare(
              'SELECT 1 FROM sessions JOIN messages ON messages.session_id = sessions.id WHERE sessions.id = ? AND awb_session_id = ? AND messages.id = ?',
            ).get(candidate.id, candidate.binding, verified[0].id);
            if (!hasOriginalRows) return 'existing';
            const changed = db.transaction(() => {
              copyVerifiedLegacyConversationState(legacy, db, candidate.id, verified, copyUiState);
              if (!mayRestorePin) return 0;
              return target.update(sessions).set({ pinnedAt: candidate.pinnedAt }).where(and(
                eq(sessions.id, candidate.id),
                eq(sessions.awbSessionId, candidate.binding),
                eq(sessions.status, 'active'),
                isNull(sessions.pinnedAt),
                eq(sessions.updatedAt, verified[verified.length - 1].createdAt),
              )).run().changes;
            })();
            if (changed) {
              const { broadcastSessionPatched } = await import('../localDb/ipc/sessions.js');
              if (isCurrent()) broadcastSessionPatched(candidate.id, { pinnedAt: new Date(candidate.pinnedAt!).toISOString() });
            }
          } finally {
            db.close();
          }
          return 'existing';
        }
        if (!restoreConversation(targetPath, legacy, candidate, server, workingDir, verified, copyUiState)) return 'existing';
        emitSessionCreated(candidate.id);
        return 'restored';
      };
      const counts: Record<RecoveryResult, number> = { restored: 0, unverified: 0, pending: 0, existing: 0 };
      const errors = new Map<string, number>();
      let offset = 0;
      for (; offset < candidates.length && isCurrent() && !isAwbOffline(); offset += RECOVERY_BATCH_SIZE) {
        await Promise.all(candidates.slice(offset, offset + RECOVERY_BATCH_SIZE).map(async (candidate) => {
          try {
            counts[await recoverCandidate(candidate)] += 1;
          } catch (error) {
            const code = recoveryErrorCode(error);
            counts.pending += 1;
            errors.set(code, (errors.get(code) ?? 0) + 1);
          }
        }));
      }
      if (!isCurrent()) return false;
      counts.pending += Math.max(0, candidates.length - offset);
      log.info('legacy conversation recovery pass finished', {
        candidates: candidates.length, ...counts, errors: Object.fromEntries(errors),
      });
      if (counts.pending) return false;
    }
  } finally {
    legacy.close();
  }

  if (!isCurrent()) return false;
  const db = createBetterSqliteDatabase(targetPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 100');
    db.prepare('INSERT OR IGNORE INTO migration_meta (key, value) VALUES (?, ?)').run(recoveryKey, 'done');
  } finally {
    db.close();
  }
  return true;
}

function recoveryErrorCode(error: unknown): string {
  return (error instanceof AwbHttpError ? error.code : (error as NodeJS.ErrnoException | null)?.code) ?? 'unknown';
}

export function startAwbLegacyConversationRecovery(ownerId: string): void {
  startRecoveryPass(ownerId, true);
}

function startRecoveryPass(ownerId: string, allowRetry: boolean): void {
  const credentials = readAwbSessionCredentials();
  if (!credentials || isAwbOffline() || getActiveAppSession().dataOwnerId !== ownerId || isAppSessionBoundaryPending()
    || getCurrentDbClientUserId() !== ownerId || awbDataOwnerId(credentials) !== ownerId
    || recoveredOwners.has(ownerId)) return;
  if (readAwbState().legacyRecoveryControlPlaneUrl !== resolveAwbControlPlaneUrl(credentials)) {
    log.info('legacy conversation recovery skipped because the previous Server address could not be confirmed');
    return;
  }
  const scope = activeOwnerScopeKey();
  if (recoveringScopes.has(scope)) return;
  const isCurrent = () => {
    const current = readAwbSessionCredentials();
    return activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending()
      && getCurrentDbClientUserId() === ownerId && !!current && awbDataOwnerId(current) === ownerId;
  };
  recoveringScopes.add(scope);
  void recoverLegacyConversations(ownerId, isCurrent).catch((error: unknown) => {
    if (isCurrent()) {
      log.warn('legacy conversation recovery will retry on reconnect or next sign-in', {
        code: recoveryErrorCode(error),
      });
    }
    return false;
  }).then((complete) => {
    recoveringScopes.delete(scope);
    if (complete) {
      recoveredOwners.add(ownerId);
    } else if (allowRetry && isCurrent()) {
      setTimeout(() => {
        if (isCurrent()) startRecoveryPass(ownerId, false);
      }, RECOVERY_RETRY_DELAY_MS).unref();
    }
  });
}

onAwbReachabilityChange((offline) => {
  const { dataOwnerId } = getActiveAppSession();
  if (!offline && dataOwnerId) startAwbLegacyConversationRecovery(dataOwnerId);
});
