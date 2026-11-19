import { and, eq, exists, isNull, lte, notExists, or, sql } from 'drizzle-orm';
import { BrowserWindow } from 'electron';
import { hasSessionAttention } from '../appBadgeService';
import { isAppSessionBoundaryPending } from '../appSessionState';
import { getCurrentDbClientSnapshot } from './client/current';
import type { DbClient } from './client/DbClient';
import {
  agentInputQueueSnapshots, imBindings, messages, schedules, sessionGoals, sessions,
} from './schema';
import { broadcastSessionPatched } from './ipc/sessions';
import { withSessionRouteLock } from './sessionRouteLock';
import type { IdleArchiveDays } from '../../shared/soloTaskPreferences';

/** Keep the predicate identical when selecting candidates and writing status. */
export function soloIdleArchiveCondition(db: DbClient['drizzle'], cutoff: number) {
  return and(
    eq(sessions.status, 'active'),
    eq(sessions.source, 'desktop'),
    isNull(sessions.pinnedAt),
    isNull(sessions.hiddenAt),
    isNull(sessions.orcaRole),
    isNull(sessions.worktreePath),
    isNull(sessions.awbQuotaResumeAt),
    sql`(${sessions.workingDir} LIKE 'awb://%' OR ${sessions.workingDir} LIKE 'ssh://%')`,
    lte(sessions.updatedAt, cutoff),
    sql`COALESCE(${sessions.userSendAt}, 0) <= ${cutoff}`,
    sql`COALESCE(${sessions.lastTurnEndedAt}, 0) <= ${cutoff}`,
    sql`COALESCE(${sessions.activeTurnStartedAt}, 0) <= COALESCE(${sessions.lastTurnEndedAt}, 0)`,
    or(sql`${sessions.userSendAt} IS NOT NULL`, exists(
      db.select({ id: messages.id }).from(messages).where(and(
        eq(messages.sessionId, sessions.id), eq(messages.role, 'user'),
      )),
    )),
    notExists(db.select({ id: schedules.id }).from(schedules).where(eq(schedules.targetSessionId, sessions.id))),
    notExists(db.select({ id: sessionGoals.sessionId }).from(sessionGoals).where(and(
      eq(sessionGoals.sessionId, sessions.id), sql`${sessionGoals.status} != 'complete'`,
    ))),
    notExists(db.select({ id: imBindings.targetSessionId }).from(imBindings)
      .where(eq(imBindings.targetSessionId, sessions.id))),
    notExists(db.select({ id: agentInputQueueSnapshots.sessionId }).from(agentInputQueueSnapshots).where(and(
      eq(agentInputQueueSnapshots.sessionId, sessions.id), sql`${agentInputQueueSnapshots.payload} != '[]'`,
    ))),
  );
}

function isOpenInWindow(sessionId: string): boolean {
  return BrowserWindow.getAllWindows().some((window) => {
    if (window.isDestroyed()) return false;
    try {
      const url = new URL(window.webContents.getURL());
      const path = url.hash.slice(1).split('?')[0];
      return path === `/cc-agent/${sessionId}` || path.startsWith(`/cc-agent/${sessionId}/`);
    } catch {
      return false;
    }
  });
}

export async function archiveIdleSoloTasks(
  days: IdleArchiveDays,
  protectedIds: ReadonlySet<string>,
  isBusy: (sessionId: string) => boolean,
): Promise<number> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || isAppSessionBoundaryPending()) return 0;
  const db = owner.client.drizzle;
  const cutoff = Date.now() - days * 86_400_000;
  const eligibility = soloIdleArchiveCondition(db, cutoff);
  const candidates = await db.select({ id: sessions.id }).from(sessions).where(eligibility);
  const ownerIsCurrent = () => getCurrentDbClientSnapshot() === owner && !isAppSessionBoundaryPending();
  let archived = 0;
  for (const { id } of candidates) {
    if (!ownerIsCurrent()) break;
    if (protectedIds.has(id)) continue;
    const changed = await withSessionRouteLock(id, async () => {
      if (!ownerIsCurrent() || isBusy(id) || isOpenInWindow(id) || hasSessionAttention(id)) return false;
      const result = await db.update(sessions).set({ status: 'archived' })
        .where(and(eq(sessions.id, id), eligibility)).run();
      return result.changes > 0;
    });
    if (changed && ownerIsCurrent()) {
      archived += 1;
      // Silent maintenance keeps the user's last activity timestamp and task data.
      broadcastSessionPatched(id, { status: 'archived' });
    }
  }
  return archived;
}
