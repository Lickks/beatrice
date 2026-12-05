import { and, eq, isNull, sql } from 'drizzle-orm';

import {
  AWB_DEFAULT_WORKDIR,
  awbAttachmentWorkdir,
  awbServerWorkdir,
  buildSshProjectWorkingDir,
  claudeResumeSessionId,
  parseAwbWorkdirParts,
  parseSshProjectWorkingDir,
} from '../../shared/awbProfile.js';
import { resolveAwbWorkspaceTarget } from '../../shared/awbWorkspaceTarget.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { interruptedPendingSessionConditions } from '../localDb/sessionActiveTurn.js';
import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import { notifyAgentIslandSessionPatch } from '../localDb/agentIslandSessionPatch.js';
import { imBindings, messages, schedules, sessionGoals, sessions } from '../localDb/schema.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import { clearAwbSessionMap, decodeAwbSdkSessionId } from './chatTransport.js';
import { createAwbNodeClient } from './controlPlane.js';
import { awbEnsureWorkspaceNamed } from './fsBridge.js';
import { AwbHttpError } from './httpClient.js';

const definitiveErrors = new Set([
  'forbidden', 'bad_params', 'not_found', 'workspace_missing', 'workspace_unavailable',
  'fs_path_escape', 'fs_path_forbidden', 'session_move_unavailable', 'session_move_conflict', 'session_move_identity_changed',
]);

export class SoloSessionMoveError extends Error {
  constructor(readonly reason: 'busy' | 'attached' | 'unavailable' | 'unconfirmed' | 'bindingMissing' | 'historyUnavailable') {
    super(`Solo session project move: ${reason}`);
  }
}

function workspaceName(workingDir: string, remoteHostId?: string | null): string {
  const resolved = awbServerWorkdir(workingDir) ?? awbAttachmentWorkdir(workingDir, remoteHostId);
  if (!resolved) throw new SoloSessionMoveError('unavailable');
  const { workspace, rel } = parseAwbWorkdirParts(resolved);
  if (rel) throw new SoloSessionMoveError('unavailable');
  return workspace;
}

type MoveRow = Pick<typeof sessions.$inferSelect,
  'id' | 'workingDir' | 'remoteHostId' | 'pendingProjectMove' | 'awbSessionId' | 'sdkSessionId' | 'clearedAt'>;

export function captureMoveScope() {
  const snapshot = getCurrentDbClientSnapshot();
  const owner = captureDataOwnerBroadcastScope();
  if (!snapshot || isAppSessionBoundaryPending()) throw new SoloSessionMoveError('unavailable');
  const assertCurrent = () => {
    if (snapshot !== getCurrentDbClientSnapshot() || !isDataOwnerBroadcastScopeCurrent(owner) ||
      isAppSessionBoundaryPending()) throw new SoloSessionMoveError('unconfirmed');
  };
  return { db: snapshot.client.drizzle, assertCurrent, owner };
}

/** Called with the per-session send/route lock held. */
export async function finishPendingSoloSessionMove(
  row: MoveRow,
  scope = captureMoveScope(),
) {
  const target = row.pendingProjectMove;
  const serverId = row.awbSessionId ?? decodeAwbSdkSessionId(row.sdkSessionId);
  if (!row.workingDir || !target || !serverId) throw new SoloSessionMoveError('unconfirmed');
  const sourceWorkspace = workspaceName(row.workingDir, row.remoteHostId);
  const targetWorkspace = workspaceName(target);
  const where = and(eq(sessions.id, row.id), eq(sessions.workingDir, row.workingDir),
    eq(sessions.pendingProjectMove, target));
  scope.assertCurrent();
  const client = createAwbNodeClient();
  const readBinding = () => client.rpc<{ id: string; workspace_name: string }>(
    'session_get', { session_id: serverId },
  );
  const reconcile = (observeOnly: boolean) => client.rpc<{ id: string; workspace_name: string }>(
    'session_move_workspace', {
      session_id: serverId, source: sourceWorkspace, target: targetWorkspace, observe_only: observeOnly,
      desktop_id: row.id.slice(0, 48),
      expected_resume_id: row.clearedAt == null ? claudeResumeSessionId(row.sdkSessionId) ?? null : null,
    },
  );
  const clearIntent = async (reason: SoloSessionMoveError['reason'] = 'unavailable', bindingMissing = false) => {
    scope.assertCurrent();
    // A deleted Server binding must not fall through to an empty conversation.
    await scope.db.update(sessions).set({
      pendingProjectMove: null,
      ...(bindingMissing ? { projectMoved: true } : {}),
    }).where(where).run();
    throw new SoloSessionMoveError(reason);
  };
  let binding;
  try {
    binding = await readBinding();
  } catch (error) {
    if (error instanceof AwbHttpError && error.code === 'not_found') return clearIntent('bindingMissing', true);
    throw new SoloSessionMoveError('unconfirmed');
  }
  scope.assertCurrent();
  if (binding.id !== serverId) throw new SoloSessionMoveError('unconfirmed');
  if (binding.workspace_name !== targetWorkspace) {
    if (binding.workspace_name !== sourceWorkspace) throw new SoloSessionMoveError('unconfirmed');
    try {
      // The SSH project catalog may have changed while the intent was pending,
      // even when its scratch workspace is still registered on the node.
      await ensureRegisteredTarget(target, scope.assertCurrent);
      scope.assertCurrent();
      const result = await reconcile(false);
      if (result.id !== serverId || result.workspace_name !== targetWorkspace) {
        throw new SoloSessionMoveError('unconfirmed');
      }
    } catch (error) {
      const definitive = error instanceof SoloSessionMoveError && error.reason === 'unavailable' ||
        error instanceof AwbHttpError && definitiveErrors.has(error.code);
      if (!definitive) throw new SoloSessionMoveError('unconfirmed');
      // A disconnected move may still be committing. Observe under its lock
      // before clearing the only durable record of the pending route change.
      const observed = await reconcile(true).catch(() => null);
      if (observed?.id !== serverId) throw new SoloSessionMoveError('unconfirmed');
      if (observed.workspace_name === sourceWorkspace) {
        if (error instanceof AwbHttpError && error.code === 'session_move_identity_changed') {
          return clearIntent('bindingMissing');
        }
        const reason = error instanceof AwbHttpError && error.code === 'session_move_unavailable'
          ? 'historyUnavailable' : 'unavailable';
        return clearIntent(reason);
      }
      if (observed.workspace_name !== targetWorkspace) throw new SoloSessionMoveError('unconfirmed');
    }
  }
  scope.assertCurrent();
  const patch = { workingDir: target, ...resolveAwbWorkspaceTarget(target) };
  // Capture the file origin and commit the new route in a single SQLite statement.
  const interrupted = and(...interruptedPendingSessionConditions());
  const [updated] = await scope.db.update(sessions).set({
    ...patch, pendingProjectMove: null, projectMoved: true,
    lastTurnEndedAt: sql`CASE WHEN ${interrupted} THEN ${sessions.activeTurnStartedAt} ELSE ${sessions.lastTurnEndedAt} END`,
    projectFileHistory: sql`json_insert(
      coalesce(${sessions.projectFileHistory}, '[]'), '$[#]',
      json_object('through', (select max(${messages.createdAt}) from messages where ${messages.sessionId} = ${row.id}),
        'workingDir', ${row.workingDir}, 'remoteHostId', ${row.remoteHostId})
    )`,
  }).where(where).returning({
    projectFileHistory: sessions.projectFileHistory,
    lastTurnEndedAt: sessions.lastTurnEndedAt,
  });
  if (!updated) throw new SoloSessionMoveError('unconfirmed');
  scope.assertCurrent();
  await clearAwbSessionMap(row.id);
  scope.assertCurrent();
  notifyAgentIslandSessionPatch(row.id, patch);
  broadcastSessionPatched(row.id, { ...patch, ...updated }, scope.owner);
  return patch;
}

async function ensureRegisteredTarget(target: string, assertCurrent: () => void, prepare = true) {
  const ssh = parseSshProjectWorkingDir(target);
  const workspace = workspaceName(target);
  if (!ssh) {
    // AWB URIs must identify the registered root, never a worktree or /rel.
    if (target !== `awb://${workspace}`) throw new SoloSessionMoveError('unavailable');
    if (prepare && target === AWB_DEFAULT_WORKDIR) {
      assertCurrent();
      await awbEnsureWorkspaceNamed(workspace, { createIfMissing: true });
    }
    return;
  }

  const { hosts } = await createAwbNodeClient().rpc<{
    hosts: Array<{ id: string; projects?: Array<{ dir: string }> }>;
  }>('ssh_host_list', {});
  const projects = hosts.flatMap(host => (host.projects ?? [])
    .map(project => buildSshProjectWorkingDir(host.id, project.dir)));
  if (!projects.includes(target) || projects.filter(project => workspaceName(project) === workspace).length !== 1) {
    throw new SoloSessionMoveError('unavailable');
  }
  assertCurrent();
  // The catalog registers the SSH target before any conversation needs its scratch root.
  if (prepare) await awbEnsureWorkspaceNamed(workspace, { createIfMissing: true });
}

/** Run only from a trusted Solo renderer, under the session send/route lock. */
export async function moveSoloSessionProject(
  id: string,
  expected: string,
  requestedTarget: string,
  prepareRuntime: () => Promise<void>,
  scope = captureMoveScope(),
) {
  scope.assertCurrent();
  const { db, assertCurrent } = scope;
  const ssh = parseSshProjectWorkingDir(requestedTarget.trim());
  const target = ssh
    ? buildSshProjectWorkingDir(ssh.host, ssh.dir)
    : normalizeWorkingDirForStorage(requestedTarget);
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
  if (!row || !target || !row.workingDir ||
    (row.workingDir !== expected && row.workingDir !== target)) {
    throw new SoloSessionMoveError('unavailable');
  }
  if (row.workingDir === target && !row.pendingProjectMove) {
    if (!row.projectMoved) throw new SoloSessionMoveError('unavailable');
    return { workingDir: target, ...resolveAwbWorkspaceTarget(target) };
  }
  if (row.pendingProjectMove) {
    if (row.pendingProjectMove !== target) throw new SoloSessionMoveError('unconfirmed');
    return finishPendingSoloSessionMove(row, scope);
  }
  if (row.status !== 'active' || row.source !== 'desktop' || row.orcaRole ||
    row.worktreePath || row.hiddenAt !== null || row.awbQuotaResumeAt !== null ||
    (row.agentKind !== 'cc' && row.agentKind !== 'codex')) {
    throw new SoloSessionMoveError('unavailable');
  }
  const sourceWorkspace = workspaceName(row.workingDir, row.remoteHostId);
  if (sourceWorkspace === workspaceName(target)) {
    throw new SoloSessionMoveError('unavailable');
  }
  const [automations, bindings, goals] = await Promise.all([
    db.select({ id: schedules.id }).from(schedules).where(eq(schedules.targetSessionId, id)).limit(1),
    db.select({ id: imBindings.targetSessionId }).from(imBindings).where(eq(imBindings.targetSessionId, id)).limit(1),
    db.select({ status: sessionGoals.status }).from(sessionGoals).where(eq(sessionGoals.sessionId, id)).limit(1),
  ]);
  if (bindings.length) throw new SoloSessionMoveError('attached');
  if (automations.length || (goals[0] && goals[0].status !== 'complete')) {
    throw new SoloSessionMoveError('busy');
  }
  let serverId = row.awbSessionId ?? decodeAwbSdkSessionId(row.sdkSessionId);
  const interrupted = (row.activeTurnStartedAt ?? 0) > (row.lastTurnEndedAt ?? 0);
  const staleStartedAt = interrupted ? row.activeTurnStartedAt : null;
  if (!serverId) {
    const resumeId = claudeResumeSessionId(row.sdkSessionId);
    if (!resumeId || row.clearedAt != null || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(resumeId) || row.projectMoved) throw new SoloSessionMoveError('bindingMissing');
    assertCurrent();
    const { binding } = await createAwbNodeClient().rpc<{ binding: { id: string; idle: boolean } | null }>(
      'session_move_find_binding', {
        desktop_id: row.id.slice(0, 48), source: sourceWorkspace,
        engine: row.agentKind === 'cc' ? 'claude' : 'codex', resume_id: resumeId,
      },
    );
    assertCurrent();
    if (!binding) throw new SoloSessionMoveError('bindingMissing');
    if (!binding.id || !binding.id.startsWith('sess_')) throw new SoloSessionMoveError('unconfirmed');
    if (!binding.idle) throw new SoloSessionMoveError('busy');
    serverId = binding.id;
  } else if (staleStartedAt != null) {
    const binding = await createAwbNodeClient().rpc<{ id: string; status: string; workspace_name: string }>(
      'session_get', { session_id: serverId },
    );
    assertCurrent();
    if (binding.id !== serverId || binding.workspace_name !== sourceWorkspace) {
      throw new SoloSessionMoveError('unconfirmed');
    }
    if (binding.status !== 'idle') throw new SoloSessionMoveError('busy');
  }
  assertCurrent();
  await ensureRegisteredTarget(target, assertCurrent, false);
  assertCurrent();
  await prepareRuntime();
  assertCurrent();
  const written = await db.update(sessions).set({
    pendingProjectMove: target,
    awbSessionId: serverId,
  }).where(and(
    eq(sessions.id, id), eq(sessions.workingDir, row.workingDir), eq(sessions.status, 'active'),
    isNull(sessions.pendingProjectMove),
    row.awbSessionId == null ? isNull(sessions.awbSessionId) : eq(sessions.awbSessionId, row.awbSessionId),
    row.sdkSessionId == null ? isNull(sessions.sdkSessionId) : eq(sessions.sdkSessionId, row.sdkSessionId),
    row.clearedAt == null ? isNull(sessions.clearedAt) : eq(sessions.clearedAt, row.clearedAt),
    staleStartedAt == null ? undefined : and(
      eq(sessions.activeTurnStartedAt, staleStartedAt), ...interruptedPendingSessionConditions(),
    ),
  )).run();
  if (!written.changes) throw new SoloSessionMoveError('unconfirmed');
  return finishPendingSoloSessionMove({ ...row, awbSessionId: serverId, pendingProjectMove: target }, scope);
}
