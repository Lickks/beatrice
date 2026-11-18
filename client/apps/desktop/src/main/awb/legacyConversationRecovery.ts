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
import { onAwbReachabilityChange } from './reachability.js';
import { awbDataOwnerId, readAwbSessionCredentials, readAwbState, resolveAwbControlPlaneUrl } from './store.js';

const log = createLogger('awb/legacy-conversation-recovery');
const RECOVERY_KEY = 'awb-legacy-conversations-v1';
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

/** Use transcript text as the proof for each restored line. A legacy desktop
 * ID can have been rebound by a different account, even when session_get
 * confirms that its latest Server binding belongs to the current account. */
export function verifyLegacyConversationLines(
  legacy: readonly { role: string; content: string }[],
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

  let incomplete = false;
  const legacy = createBetterSqliteDatabase(legacyPath, { readonly: true, fileMustExist: true });
  try {
    const columns = legacy.pragma('table_info(sessions)') as { name: string }[];
    if (!columns.length) return true;
    const sdkBinding = "CASE WHEN sdk_session_id LIKE 'awb:sess_%' THEN substr(sdk_session_id, 5) END";
    const binding = columns.some(({ name }) => name === 'awb_session_id')
      ? `coalesce(awb_session_id, ${sdkBinding})` : sdkBinding;
    const candidates = (legacy.prepare(`
      SELECT id, ${binding} AS binding, working_dir AS workingDir, remote_host_id AS remoteHostId, status
      FROM sessions WHERE status IN ('active', 'archived') AND source = 'desktop' AND binding IS NOT NULL
    `).all() as LegacySession[]).filter((row) => !existingIds.has(row.id));
    if (!isCurrent()) return false;
    if (candidates.length) {
      const client = createAwbNodeClient();
      const transcriptLists = new Map<TranscriptEngine, { files: { path: string }[]; truncated: boolean }>();
      let sshProjects: Set<string> | undefined;
      const models = new Map<TranscriptEngine, string>();
      const readMessages = legacy.prepare(`
        SELECT m.role, m.content FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ? AND m.role IN ('user', 'assistant') AND m.rewind_at IS NULL
          AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
      `);
      for (const candidate of candidates) {
        if (!isCurrent()) return false;
        let server: ServerSession;
        try {
          server = await client.rpc<ServerSession>('session_get', { session_id: candidate.binding });
        } catch (error) {
          if (error instanceof AwbHttpError && error.code === 'not_found') continue;
          throw error;
        }
        if (!isCurrent()) return false;
        if (server.id !== candidate.binding || server.title !== candidate.id.slice(0, 48)
          || !server.resume_id || !server.workspace_name || !['claude', 'codex'].includes(server.engine)) continue;
        const agent: TranscriptEngine = server.engine === 'codex' ? 'codex' : 'claude-code';
        if (!transcriptLists.has(agent)) {
          const result = await client.rpc<{ files: { path: string }[]; truncated: boolean }>('transcript_list', { agent });
          transcriptLists.set(agent, result);
          if (!isCurrent()) return false;
        }
        const suffix = agent === 'codex' ? `-${server.resume_id}.jsonl` : `/${server.resume_id}.jsonl`;
        const list = transcriptLists.get(agent);
        const transcript = list?.files.filter((file) => file.path.endsWith(suffix));
        if (transcript?.length !== 1) {
          incomplete ||= list?.truncated === true;
          continue;
        }
        const lines = await readTranscript(client, agent, transcript[0].path, server.resume_id, isCurrent);
        if (!isCurrent()) return false;
        if (!lines) {
          incomplete = true;
          continue;
        }
        const verified = verifyLegacyConversationLines(
          readMessages.all(candidate.id) as { role: string; content: string }[], lines,
        );
        if (!verified.some((line) => line.role === 'user')) continue;
        let workingDir = `awb://${server.workspace_name}`;
        const sshWorkdir = reconstructSshProjectWorkingDir(candidate.workingDir, candidate.remoteHostId);
        if (sshWorkdir && sshScratchWorkspaceName(sshWorkdir) === server.workspace_name) {
          if (!sshProjects) {
            const { hosts } = await client.rpc<{ hosts: { id: string; projects: { dir: string }[] }[] }>('ssh_host_list');
            sshProjects = new Set(hosts.flatMap(({ id, projects }) =>
              (projects ?? []).map(({ dir }) => buildSshProjectWorkingDir(id, dir))));
          }
          if (sshProjects.has(sshWorkdir)) workingDir = sshWorkdir;
        }
        if (!isCurrent()) return false;
        let model = models.get(agent);
        if (!model) {
          const capabilities = await client.rpc('agent_capabilities', { agent });
          if (!isCurrent()) return false;
          model = parseAwbRemoteCatalog(capabilities, agent).startModel ?? undefined;
          if (!model) return false;
          models.set(agent, model);
        }
        if (restoreConversation(targetPath, candidate, server, workingDir, model, verified)) {
          emitSessionCreated(candidate.id);
        }
      }
    }
  } finally {
    legacy.close();
  }

  if (incomplete || !isCurrent()) return false;
  const db = createBetterSqliteDatabase(targetPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 100');
    db.prepare('INSERT OR IGNORE INTO migration_meta (key, value) VALUES (?, ?)').run(RECOVERY_KEY, 'done');
  } finally {
    db.close();
  }
  return true;
}

export function startAwbLegacyConversationRecovery(ownerId: string): void {
  const credentials = readAwbSessionCredentials();
  if (!credentials || getActiveAppSession().dataOwnerId !== ownerId || isAppSessionBoundaryPending()
    || getCurrentDbClientUserId() !== ownerId || awbDataOwnerId(credentials) !== ownerId
    || recoveredOwners.has(ownerId)) return;
  if (readAwbState().legacyRecoveryControlPlaneUrl !== resolveAwbControlPlaneUrl(credentials)) return;
  const scope = activeOwnerScopeKey();
  if (recoveringScopes.has(scope)) return;
  const isCurrent = () => {
    const current = readAwbSessionCredentials();
    return activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending()
      && getCurrentDbClientUserId() === ownerId && !!current && awbDataOwnerId(current) === ownerId;
  };
  recoveringScopes.add(scope);
  void recoverLegacyConversations(ownerId, isCurrent).then((complete) => {
    if (complete) recoveredOwners.add(ownerId);
  }).catch((error: unknown) => {
    if (isCurrent()) {
      log.warn('legacy conversation recovery will retry on reconnect or next sign-in', {
        code: error instanceof AwbHttpError ? error.code : (error as NodeJS.ErrnoException)?.code,
      });
    }
  }).finally(() => recoveringScopes.delete(scope));
}

onAwbReachabilityChange((offline) => {
  const { dataOwnerId } = getActiveAppSession();
  if (!offline && dataOwnerId) startAwbLegacyConversationRecovery(dataOwnerId);
});
