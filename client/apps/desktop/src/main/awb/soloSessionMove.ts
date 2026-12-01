import { and, eq, isNull, sql } from 'drizzle-orm';

import {
  awbAttachmentWorkdir,
  awbServerWorkdir,
  buildSshProjectWorkingDir,
  parseAwbWorkdirParts,
  parseSshProjectWorkingDir,
} from '../../shared/awbProfile.js';
import { resolveAwbWorkspaceTarget } from '../../shared/awbWorkspaceTarget.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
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
  'fs_path_escape', 'fs_path_forbidden', 'session_move_unavailable', 'session_move_conflict',
]);

export class SoloSessionMoveError extends Error {
  constructor(readonly reason: 'busy' | 'attached' | 'unavailable' | 'unconfirmed') {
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
  'id' | 'workingDir' | 'remoteHostId' | 'pendingProjectMove' | 'awbSessionId' | 'sdkSessionId'>;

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
export async function finishPendingSoloSessionMove(row: MoveRow, scope = captureMoveScope()) {
  const target = row.pendingProjectMove;
  const serverId = row.awbSessionId ?? decodeAwbSdkSessionId(row.sdkSessionId);
  if (!row.workingDir || !target || !serverId) throw new SoloSessionMoveError('unconfirmed');
  const sourceWorkspace = workspaceName(row.workingDir, row.remoteHostId);
  const targetWorkspace = workspaceName(target);
  const where = and(eq(sessions.id, row.id), eq(sessions.workingDir, row.workingDir),
    eq(sessions.pendingProjectMove, target));
  scope.assertCurrent();
  const client = createAwbNodeClient();
  try {
    const result = await client.rpc<{ id: string; workspace_name: string }>('session_move_workspace', {
      session_id: serverId,
      source: sourceWorkspace,
      target: targetWorkspace,
    });
    if (result.id !== serverId || result.workspace_name !== targetWorkspace) {
      throw new SoloSessionMoveError('unconfirmed');
    }
  } catch (error) {
    // An explicit rejection may follow a previously lost success. Confirm
    // source on the same Server binding before canceling the durable intent.
    if (error instanceof AwbHttpError && definitiveErrors.has(error.code)) {
      scope.assertCurrent();
      const bound = await client.rpc<{ workspace_name: string }>('session_get', {
        session_id: serverId,
      }).catch(() => null);
      scope.assertCurrent();
      if (bound?.workspace_name === sourceWorkspace) {
        await scope.db.update(sessions).set({ pendingProjectMove: null }).where(where).run();
        throw new SoloSessionMoveError('unavailable');
      }
    }
    throw new SoloSessionMoveError('unconfirmed');
  }
  scope.assertCurrent();
  const patch = { workingDir: target, ...resolveAwbWorkspaceTarget(target) };
  // Capture the file origin and commit the new route in a single SQLite statement.
  const [updated] = await scope.db.update(sessions).set({
    ...patch, pendingProjectMove: null, projectMoved: true,
    projectFileHistory: sql`json_insert(
      coalesce(${sessions.projectFileHistory}, '[]'), '$[#]',
      json_object('through', (select max(${messages.createdAt}) from messages where ${messages.sessionId} = ${row.id}),
        'workingDir', ${row.workingDir}, 'remoteHostId', ${row.remoteHostId})
    )`,
  }).where(where).returning({ projectFileHistory: sessions.projectFileHistory });
  if (!updated) throw new SoloSessionMoveError('unconfirmed');
  scope.assertCurrent();
  await clearAwbSessionMap(row.id);
  scope.assertCurrent();
  notifyAgentIslandSessionPatch(row.id, patch);
  broadcastSessionPatched(row.id, { ...patch, projectFileHistory: updated.projectFileHistory }, scope.owner);
  return patch;
}

async function ensureRegisteredTarget(target: string, assertCurrent: () => void) {
  const ssh = parseSshProjectWorkingDir(target);
  const workspace = workspaceName(target);
  if (workspace === 'default') throw new SoloSessionMoveError('unavailable');
  if (!ssh) {
    // AWB URIs must identify the registered root, never a worktree or /rel.
    if (target !== `awb://${workspace}`) throw new SoloSessionMoveError('unavailable');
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
  await awbEnsureWorkspaceNamed(workspace, { createIfMissing: true });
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
    (row.agentKind !== 'cc' && row.agentKind !== 'codex') ||
    (!row.awbSessionId && !decodeAwbSdkSessionId(row.sdkSessionId)) ||
    (row.activeTurnStartedAt ?? 0) > (row.lastTurnEndedAt ?? 0)) {
    throw new SoloSessionMoveError('unavailable');
  }
  if (workspaceName(row.workingDir, row.remoteHostId) === workspaceName(target)) {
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
  assertCurrent();
  await ensureRegisteredTarget(target, assertCurrent);
  assertCurrent();
  await prepareRuntime();
  assertCurrent();
  const written = await db.update(sessions).set({ pendingProjectMove: target }).where(and(
    eq(sessions.id, id), eq(sessions.workingDir, row.workingDir), eq(sessions.status, 'active'),
    isNull(sessions.pendingProjectMove),
  )).run();
  if (!written.changes) throw new SoloSessionMoveError('unavailable');
  return finishPendingSoloSessionMove({ ...row, pendingProjectMove: target }, scope);
}
