import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

import { drizzle } from 'drizzle-orm/better-sqlite3';

import {
  buildSshProjectWorkingDir,
  deriveRemoteHostIdForWorkingDir,
  reconstructSshProjectWorkingDir,
  sshScratchWorkspaceName,
} from '../../shared/awbProfile.js';
import { parseAwbRemoteCatalog } from '../../shared/awbRemoteCatalog.js';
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
import { messageCreateToRow, sessionCreateToRow } from '../localDb/mapper.js';
import { messages, sessions } from '../localDb/schema.js';
import { extractText } from '../sessionTaskSummary.logic.js';
import { createLogger } from '../logger.js';
import { parseClaudeCodeMessageLine } from '../maker-host/claude-local-sessions.js';
import { parseCodexRolloutMessageLine } from '../maker-host/codex-local-sessions.js';
import { createAwbNodeClient } from './controlPlane.js';
import { AwbHttpError } from './httpClient.js';
import { isAwbOffline, onAwbReachabilityChange } from './reachability.js';
import { awbDataOwnerId, readAwbSessionCredentials, readAwbState, resolveAwbControlPlaneUrl } from './store.js';

const log = createLogger('awb/legacy-conversation-recovery');
const RECOVERY_KEY = 'awb-legacy-conversations-v2';
const RECOVERY_BATCH_SIZE = 4;
const RECOVERY_RETRY_DELAY_MS = 30_000;
const TRANSCRIPT_CHUNK_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_CHUNK_BYTES = 4 * 1024 * 1024;
const recoveredOwners = new Set<string>();
const recoveringScopes = new Set<string>();

type TranscriptEngine = 'claude-code' | 'codex';
type ConversationLine = { role: 'user' | 'assistant'; text: string; createdAt: number };
type LegacySession = {
  id: string;
  binding: string;
  workingDir: string | null;
  remoteHostId: string | null;
  status: 'active' | 'archived';
};
type ServerSession = {
  id: string;
  title: string;
  resume_id: string | null;
  workspace_name: string;
  engine: 'claude' | 'codex';
};
type Rpc = ReturnType<typeof createAwbNodeClient>;
type TranscriptList = { files: { path: string }[]; truncated: boolean };
type LegacyMessage = { role: string; content: string };
type RecoveryResult = 'restored' | 'unverified' | 'pending' | 'existing';

/** Use transcript text as the proof for each restored line. A legacy desktop
 * ID can have been rebound by a different account, even when session_get
 * confirms that its latest Server binding belongs to the current account. */
export function verifyLegacyConversationLines(
  legacy: readonly LegacyMessage[],
  transcript: readonly ConversationLine[],
): ConversationLine[] {
  const key = (role: string, text: string) => JSON.stringify([role, text.trim()]);
  const byContent = new Map<string, number>();
  for (const row of legacy) {
    const content = extractText(row.content, row.role);
    if (!content) continue;
    const identity = key(row.role, content);
    byContent.set(identity, (byContent.get(identity) ?? 0) + 1);
  }
  return transcript.filter((line) => {
    const identity = key(line.role, line.text);
    const count = byContent.get(identity);
    if (!count) return false;
    byContent.set(identity, count - 1);
    return true;
  });
}

async function readTranscript(
  client: Rpc,
  agent: TranscriptEngine,
  filename: string,
  resumeId: string,
  isCurrent: () => boolean,
): Promise<ConversationLine[] | null> {
  const rows: ConversationLine[] = [];
  let offset = 0;
  let lineNo = 0;
  let chunkBytes = TRANSCRIPT_CHUNK_BYTES;
  while (isCurrent()) {
    const { transcript } = await client.rpc<{ transcript: {
      content: string;
      nextOffset: number;
      eof: boolean;
      reset: boolean;
    } | null }>(
      'transcript_read',
      { agent, path: filename, offset, max_bytes: chunkBytes },
      { maxResponseBytes: 6 * chunkBytes + 4_096 },
    );
    if (!transcript || transcript.reset) return null;
    if (!transcript.eof && transcript.nextOffset <= offset) {
      if (chunkBytes === MAX_TRANSCRIPT_CHUNK_BYTES) return null;
      chunkBytes = Math.min(chunkBytes * 2, MAX_TRANSCRIPT_CHUNK_BYTES);
      continue;
    }
    for (const line of transcript.content.split('\n')) {
      if (!line.trim()) continue;
      lineNo += 1;
      if (agent === 'codex') {
        const parsed = parseCodexRolloutMessageLine(line, lineNo);
        if (parsed) rows.push(parsed);
      } else {
        for (const parsed of parseClaudeCodeMessageLine(line, lineNo, resumeId, '')) {
          if ((parsed.role === 'user' || parsed.role === 'assistant') && typeof parsed.content === 'string') {
            rows.push({ role: parsed.role, text: parsed.content, createdAt: parsed.createdAt });
          }
        }
      }
    }
    if (transcript.eof) return rows;
    offset = transcript.nextOffset;
    chunkBytes = TRANSCRIPT_CHUNK_BYTES;
  }
  return null;
}

function restoreConversation(
  targetPath: string,
  legacy: LegacySession,
  server: ServerSession,
  workingDir: string,
  model: string,
  lines: readonly ConversationLine[],
): boolean {
  const firstUser = lines.find((line) => line.role === 'user');
  if (!firstUser) return false;
  const agentKind = server.engine === 'codex' ? 'codex' : 'cc';
  const db = createBetterSqliteDatabase(targetPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 100');
    const target = drizzle(db);
    return target.transaction((tx) => {
      const inserted = tx.insert(sessions).values({
        ...sessionCreateToRow(legacy.id, { agentKind, model, workingDir, remoteHostId: deriveRemoteHostIdForWorkingDir(workingDir, null) }, lines[0].createdAt),
        awbSessionId: server.id,
        sdkSessionId: server.engine === 'codex' ? server.resume_id : `awb:${server.id}`,
        title: firstUser.text.trim().replace(/\s+/g, ' ').slice(0, 80),
        status: legacy.status,
        userSendAt: firstUser.createdAt,
        updatedAt: lines[lines.length - 1].createdAt,
      }).onConflictDoNothing().run();
      if (!inserted.changes) return false;
      for (const line of lines) {
        const id = randomUUID();
        tx.insert(messages).values(messageCreateToRow(id, legacy.id, {
          clientId: id, role: line.role, content: line.text, agentKind,
        }, line.createdAt)).run();
      }
      return true;
    });
  } finally {
    db.close();
  }
}

async function recoverLegacyConversations(ownerId: string, isCurrent: () => boolean): Promise<boolean> {
  const legacyPath = getDbPathForUser(LOCAL_DATA_OWNER_ID);
  if (!fs.existsSync(legacyPath)) return true;

  const targetPath = getDbPathForUser(ownerId);
  const target = createBetterSqliteDatabase(targetPath, { readonly: true, fileMustExist: true });
  let existingIds: Set<string>;
  try {
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(RECOVERY_KEY)) return true;
    existingIds = new Set((target.prepare('SELECT id FROM sessions').pluck().all() as string[]));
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
      SELECT id, ${binding} AS binding, working_dir AS workingDir, remote_host_id AS remoteHostId, status
      FROM sessions WHERE status IN ('active', 'archived') AND source = 'desktop' AND binding IS NOT NULL
      ORDER BY updated_at DESC, id
    `).all() as LegacySession[]).filter((row) => !existingIds.has(row.id));
    if (!isCurrent()) return false;
    if (candidates.length) {
      const client = createAwbNodeClient();
      const transcriptLists = new Map<TranscriptEngine, Promise<TranscriptList>>();
      const recentTranscriptLists = new Map<TranscriptEngine, Promise<TranscriptList>>();
      let sshProjects: Promise<Set<string>> | undefined;
      const models = new Map<TranscriptEngine, Promise<string | null>>();
      const readMessages = legacy.prepare(`
        SELECT m.role, m.content FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ? AND m.role IN ('user', 'assistant') AND m.rewind_at IS NULL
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
        const suffix = agent === 'codex' ? `-${server.resume_id}.jsonl` : `/${server.resume_id}.jsonl`;
        const list = await getTranscriptList(transcriptLists, client, agent);
        if (!isCurrent()) return 'pending';
        let paths = list.files.filter((file) => file.path.endsWith(suffix));
        if (!paths.length && list.truncated) {
          // The existing Server API caps the inventory while traversing the
          // directory. A recent-only inventory can find files past that cap.
          const sinceMs = Math.max(0, Date.now() - 30 * 24 * 60 * 60 * 1000);
          const recent = await getTranscriptList(recentTranscriptLists, client, agent, sinceMs);
          if (!isCurrent()) return 'pending';
          paths = recent.files.filter((file) => file.path.endsWith(suffix));
        }
        if (paths.length !== 1) return list.truncated ? 'pending' : 'unverified';
        const lines = await readTranscript(client, agent, paths[0].path, server.resume_id, isCurrent);
        if (!isCurrent() || !lines) return 'pending';
        const verified = verifyLegacyConversationLines(readMessages.all(candidate.id) as LegacyMessage[], lines);
        if (!verified.some((line) => line.role === 'user')) return 'unverified';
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
        if (!models.has(agent)) {
          models.set(agent, client.rpc('agent_capabilities', { agent }).then(
            (capabilities) => parseAwbRemoteCatalog(capabilities, agent).startModel,
            (error: unknown) => {
              models.delete(agent);
              throw error;
            },
          ));
        }
        const model = await models.get(agent);
        if (!model || !isCurrent()) return 'pending';
        if (!restoreConversation(targetPath, candidate, server, workingDir, model, verified)) return 'existing';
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
    db.prepare('INSERT OR IGNORE INTO migration_meta (key, value) VALUES (?, ?)').run(RECOVERY_KEY, 'done');
  } finally {
    db.close();
  }
  return true;
}

function getTranscriptList(
  lists: Map<TranscriptEngine, Promise<TranscriptList>>,
  client: Rpc,
  agent: TranscriptEngine,
  sinceMs?: number,
): Promise<TranscriptList> {
  const existing = lists.get(agent);
  if (existing) return existing;
  const request = client.rpc<TranscriptList>('transcript_list', { agent, since_ms: sinceMs }).catch((error: unknown) => {
    lists.delete(agent);
    throw error;
  });
  lists.set(agent, request);
  return request;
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
