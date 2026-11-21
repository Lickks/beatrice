import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { app, BrowserWindow } from 'electron';

import {
  buildSshProjectWorkingDir,
  reconstructSshProjectWorkingDir,
  sshScratchWorkspaceName,
} from '../../shared/awbProfile.js';
import {
  activeOwnerScopeKey,
  dataOwnerStorageKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  LOCAL_DATA_OWNER_ID,
} from '../appSessionState.js';
import { getDbPathForUser } from '../localDb/index.js';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
import { LEGACY_UPGRADE_PROGRESS_CHANNEL, type LegacyUpgradeProgress } from '../../shared/legacyUpgradeProgress.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { confirmLegacyAwbRuntime, hasConfirmedLegacyAwbPreferences, ownsCompleteLegacyAwbData } from './legacyPreferences.js';
import { startLegacyConversationMigrationWorker } from './legacyConversationMigrationClient.js';
import type { LegacySession, MigrationOutcome, ServerSession } from './legacyConversationMigrationDb.js';
import { AwbHttpError } from './httpClient.js';
import { isAwbOffline } from './reachability.js';
import { awbDataOwnerId, readAwbSessionCredentials, readAwbState, resolveAwbControlPlaneUrl } from './store.js';

const log = createLogger('awb/legacy-conversation-recovery');
const RECOVERY_BATCH_SIZE = 4;
const RPC_TIMEOUT = { timeoutMs: 15_000 };

type TranscriptEngine = 'claude-code' | 'codex';
type TranscriptInventory = { files: { path: string }[]; truncated: boolean };
type RecoveryResult = MigrationOutcome | 'pending';

function publishProgress(progress: LegacyUpgradeProgress): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      try {
        window.webContents.send(LEGACY_UPGRADE_PROGRESS_CHANNEL, progress);
      } catch {
        // A closed renderer does not interrupt a durable migration.
      }
    }
  }
}

export async function prepareLegacyAwbDatabase(ownerId: string): Promise<void> {
  if (!ownsCompleteLegacyAwbData(ownerId)) return;
  const source = getDbPathForUser(LOCAL_DATA_OWNER_ID);
  const target = getDbPathForUser(ownerId);
  if (!fs.existsSync(source) || fs.existsSync(target)) return;
  const scope = activeOwnerScopeKey();
  const current = () => activeOwnerScopeKey() === scope && getActiveAppSession().dataOwnerId === ownerId
    && !isAppSessionBoundaryPending();
  if (!current()) return;
  const staging = target + '.upgrade-' + randomUUID();
  const worker = startLegacyConversationMigrationWorker(source, target, true, current, staging);
  try {
    publishProgress({ ownerId, checked: 0, total: 0 });
    await worker.stageSnapshot();
    if (!current()) return;
    try {
      fs.linkSync(staging, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    await worker.close();
    fs.rmSync(staging, { force: true });
  }
}

async function recoverLegacyConversations(ownerId: string, isCurrent: () => boolean): Promise<boolean> {
  const legacyPath = getDbPathForUser(LOCAL_DATA_OWNER_ID);
  if (!fs.existsSync(legacyPath)) return true;

  const copyUiState = hasConfirmedLegacyAwbPreferences(ownerId);
  const worker = startLegacyConversationMigrationWorker(
    legacyPath, getDbPathForUser(ownerId), copyUiState, isCurrent,
  );
  let changedSessionId: string | undefined;
  try {
    if (ownsCompleteLegacyAwbData(ownerId)) {
      await worker.configureExclusive();
      if (!await worker.needsMigration() || !isCurrent()) return isCurrent();
      publishProgress({ ownerId, checked: 0, total: 0 });
      const root = path.join(app.getPath('userData'), 'owners');
      await worker.copyOwnerFiles(path.join(root, dataOwnerStorageKey(LOCAL_DATA_OWNER_ID)), path.join(root, dataOwnerStorageKey(ownerId)));
      if (!isCurrent()) return false;
      if (await worker.adopted()) await worker.suspendAdoptedRuntime();
      else await worker.mergeExclusive();
      if (!isCurrent()) return false;
      const report = await worker.complete();
      if (isCurrent()) publishProgress({ ownerId, checked: report.presentSessions, total: report.sourceSessions, report });
      return isCurrent();
    }
    if (copyUiState && await worker.hasRuntimeData()) {
      const credentials = readAwbSessionCredentials();
      if (!credentials || !isCurrent()) return false;
      await worker.configureRuntimeState(confirmLegacyAwbRuntime(credentials));
    }
    if (!await worker.needsMigration()) return true;
    if (!isCurrent()) return false;
    publishProgress({ ownerId, checked: 0, total: 0 });
    await worker.prepare();
    const candidates = await worker.list();
    if (!isCurrent()) return false;
    publishProgress({ ownerId, checked: 0, total: candidates.length });
    let lastProgressAt = 0;
    if (!isCurrent()) return false;
    if (candidates.length) {
      const client = createAwbNodeClient();
      let sshProjects: Promise<Set<string>> | undefined;
      const inventories = new Map<TranscriptEngine, Promise<TranscriptInventory>>();
      const recoverCandidate = async (candidate: LegacySession): Promise<RecoveryResult> => {
        let server: ServerSession;
        try {
          server = await client.rpc<ServerSession>('session_get', { session_id: candidate.binding }, RPC_TIMEOUT);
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
          inventories.set(agent, client.rpc<TranscriptInventory>('transcript_list', { agent }, RPC_TIMEOUT).catch((error: unknown) => {
            inventories.delete(agent);
            throw error;
          }));
        }
        const inventory = await inventories.get(agent);
        if (!isCurrent() || !inventory) return 'pending';
        const suffix = agent === 'codex' ? `-${server.resume_id}.jsonl` : `/${server.resume_id}.jsonl`;
        if (inventory.files.filter(({ path }) => path.endsWith(suffix)).length !== 1) {
          return 'unverified';
        }
        let workingDir = `awb://${server.workspace_name}`;
        const sshWorkdir = reconstructSshProjectWorkingDir(candidate.workingDir, candidate.remoteHostId);
        if (sshWorkdir && sshScratchWorkspaceName(sshWorkdir) === server.workspace_name) {
          sshProjects ??= client.rpc<{ hosts: { id: string; projects: { dir: string }[] }[] }>('ssh_host_list', {}, RPC_TIMEOUT).then(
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
        let mayRestorePin = false;
        if (candidate.pinnedAt !== null) {
          const { loadSidebarSettingsSnapshot } = await import('../sidebarSettingsStore.js');
          if (!isCurrent()) return 'pending';
          const sidebar = loadSidebarSettingsSnapshot();
          mayRestorePin = !sidebar.pinnedOrderIsAuthoritative || sidebar.pinnedOrder.includes(candidate.id);
        }
        const result = await worker.apply(candidate, server, workingDir, mayRestorePin);
        if (result === 'restored' || result === 'updated') changedSessionId = candidate.id;
        return result;
      };
      const counts: Record<RecoveryResult, number> = { restored: 0, updated: 0, unverified: 0, pending: 0, existing: 0 };
      const errors = new Map<string, number>();
      let offset = 0;
      let failedBatches = 0;
      for (; offset < candidates.length && isCurrent() && !isAwbOffline(); offset += RECOVERY_BATCH_SIZE) {
        const batch = candidates.slice(offset, offset + RECOVERY_BATCH_SIZE);
        const before = counts.pending;
        await Promise.all(batch.map(async (candidate) => {
          try {
            counts[await recoverCandidate(candidate)] += 1;
          } catch (error) {
            const code = recoveryErrorCode(error);
            counts.pending += 1;
            errors.set(code, (errors.get(code) ?? 0) + 1);
          }
        }));
        failedBatches = counts.pending - before === batch.length ? failedBatches + 1 : 0;
        if (failedBatches >= 3) {
          offset += batch.length;
          break;
        }
        if (isCurrent() && Date.now() - lastProgressAt >= 250) {
          lastProgressAt = Date.now();
          publishProgress({ ownerId, checked: Math.min(candidates.length, offset + RECOVERY_BATCH_SIZE), total: candidates.length });
        }
      }
      if (!isCurrent()) return false;
      counts.pending += Math.max(0, candidates.length - offset);
      log.info('legacy conversation recovery pass finished', {
        candidates: candidates.length, ...counts, errors: Object.fromEntries(errors),
      });
      if (counts.pending) return false;
    }
    if (!isCurrent()) return false;
    const report = await worker.complete();
    if (isCurrent()) publishProgress({ ownerId, checked: candidates.length, total: candidates.length, report });
    return true;
  } finally {
    await worker.close();
    if (changedSessionId && isCurrent()) emitSessionCreated(changedSessionId, true);
  }
}

function recoveryErrorCode(error: unknown): string {
  return (error instanceof AwbHttpError ? error.code : (error as NodeJS.ErrnoException | null)?.code) ?? 'unknown';
}

export async function startAwbLegacyConversationRecovery(ownerId: string): Promise<void> {
  const credentials = readAwbSessionCredentials();
  if (!credentials || getActiveAppSession().dataOwnerId !== ownerId || isAppSessionBoundaryPending()
    || awbDataOwnerId(credentials) !== ownerId) return;
  if (readAwbState().legacyRecoveryControlPlaneUrl !== resolveAwbControlPlaneUrl(credentials)) {
    log.info('legacy conversation recovery skipped because the previous Server address could not be confirmed');
    return;
  }
  const scope = activeOwnerScopeKey();
  const isCurrent = () => {
    const current = readAwbSessionCredentials();
    return activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending()
      && !!current && awbDataOwnerId(current) === ownerId;
  };
  if (!await recoverLegacyConversations(ownerId, isCurrent) && isCurrent()) {
    throw new Error('旧数据迁移暂未完成，请确认服务器连接后重试。');
  }
}
