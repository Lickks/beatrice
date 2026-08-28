/** Read-only renderer IPC for Beatrice-owned durable Subagent records. */

import { createHash } from 'node:crypto';
import path from 'node:path';

import { app, BrowserWindow, ipcMain } from 'electron';
import {
  SUBAGENT_RUNS_CHANGED_CHANNEL,
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentRunDetailResponse,
  type SubagentRunStatus,
  type SubagentRunsChangedPayload,
  type SubagentTranscriptPageResponse,
  type SubagentRunsListResponse,
} from '@cindy/maker-shared/subagent-workspace';

import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import {
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../../device-link/broadcast-tap.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../../security/trustedAppRenderer.js';
import {
  requireEnum,
  requireNonNegativeInt,
  requireObject,
  requireString,
} from '../../utils/ipcValidate.js';
import {
  getSubagentRunDetail,
  listSubagentRuns,
  persistSubagentTaskUpdate,
} from '../subagentRuns.js';

const RUN_DIRECTORY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Write-skip cache for reconciliation.
 *
 * Both the list and the detail IPC reconcile, and the remote detail view polls
 * both once a second, so a session with N historical runs produced ~2N SQLite
 * writes per second with nothing changing — every readable run re-wrote its
 * alias rows and main row on each poll, and several controllers multiplied that
 * into write-lock contention.
 *
 * The fingerprint is taken over the *exact payload* that would be persisted
 * rather than a hand-picked field list, so it cannot drift from what the UI
 * renders: a terminal run whose truncated output is later backfilled changes
 * the payload, therefore changes the fingerprint, therefore still writes.
 *
 * Scoped by owner key so a stale entry can never suppress the first write into
 * a replaced database, and bounded so a long-lived process cannot grow it
 * without limit.
 */
const RECONCILE_FINGERPRINT_SESSION_LIMIT = 64;
let reconcileFingerprintOwnerKey: string | null = null;
const reconcileFingerprints = new Map<string, Map<string, string>>();

/** The two projections of one task; a write under either invalidates the other. */
const RUN_FINGERPRINT_PREFIX = 'run:';
const DIAGNOSTIC_FINGERPRINT_PREFIX = 'diagnostic:';

function reconcileFingerprintsFor(sessionId: string, ownerKey: string): Map<string, string> {
  if (reconcileFingerprintOwnerKey !== ownerKey) {
    reconcileFingerprintOwnerKey = ownerKey;
    reconcileFingerprints.clear();
  }
  let perSession = reconcileFingerprints.get(sessionId);
  if (!perSession) {
    if (reconcileFingerprints.size >= RECONCILE_FINGERPRINT_SESSION_LIMIT) {
      const oldest = reconcileFingerprints.keys().next();
      if (!oldest.done) reconcileFingerprints.delete(oldest.value);
    }
    perSession = new Map();
    reconcileFingerprints.set(sessionId, perSession);
  }
  return perSession;
}

function reconcileFingerprint(update: unknown, observedAt: number): string {
  return createHash('sha1').update(JSON.stringify([update, observedAt])).digest('base64');
}

/** Test-only: forget every cached fingerprint. */
export function __resetSubagentReconcileFingerprintsForTests(): void {
  reconcileFingerprintOwnerKey = null;
  reconcileFingerprints.clear();
}

/**
 * Serialiser for durable Subagent projection writes.
 *
 * The agent event path writes this projection through the main-process durable
 * FIFO (`enqueueDurableWrite`). Reconciliation used to call
 * `persistSubagentTaskUpdate` directly, so the first sighting of a run could be
 * projected twice: both writers read "no matching row" and both inserted, and
 * no unique constraint stops a duplicate at that visible generation — the
 * sidebar then shows the same Subagent twice and later updates land on only one
 * of the rows.
 *
 * Injected rather than imported: `messagePersistBroadcaster` (which owns the
 * FIFO) already imports `localDb/client` and `localDb/schema`, so importing it
 * back from here would close a module cycle and invert the storage layering.
 * The composition root (`localDb/ipc/registerAll.ts`) already depends upward on
 * main-level modules, so it is the clean place to supply it.
 *
 * An atomic select-then-insert inside one SQLite transaction was the other
 * candidate. It is not reachable cheaply: `DbClient.drizzle` is a
 * `createDrizzleProxy` over a worker transport, so better-sqlite3's synchronous
 * transaction is not available in this process and a transactional op would
 * have to be added to the worker protocol first.
 */
type DurableWriteEnqueue = <T>(label: string, fn: () => Promise<T> | T) => Promise<T>;

/** No queue injected (unit tests): run inline, preserving the previous shape. */
const runProjectionWriteDirectly: DurableWriteEnqueue = (_label, fn) =>
  Promise.resolve().then(fn);

let enqueueProjectionWrite: DurableWriteEnqueue = runProjectionWriteDirectly;


const SUBAGENT_PROVIDERS = [
  'claude-code',
  'codex',
  'pi',
] as const satisfies readonly SubagentProvider[];

export function broadcastSubagentRunsChanged(
  payload: SubagentRunsChangedPayload,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  if (ownerScope && !isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
  const hasCapturedScope = ownerScope !== undefined && ownerScope !== null;
  const ownerStamp = hasCapturedScope
    ? ownerScope.ownerStamp
    : getActiveDataOwnerPushStamp();
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && isTrustedAppRendererWindow(window)) {
      try {
        window.webContents.send(SUBAGENT_RUNS_CHANGED_CHANNEL, payload, ownerStamp);
      } catch {
        // One closing renderer must not prevent invalidation of the others.
      }
    }
  }
}

export function broadcastSubagentRunsInvalidated(
  sessionId: string,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  broadcastSubagentRunsChanged(
    {
      sessionId,
      runId: null,
      created: false,
      firstForSession: false,
    },
    ownerScope,
  );
}

/**
 * Is the parent task loaded as a live PI session right now?
 *
 * Injected from the composition root rather than imported, because the storage
 * layer must not reach back into the Maker (see the durable-write note below).
 * Absent means "assume it is" — the pre-existing behaviour, so a caller that
 * does not wire this up is unchanged.
 */
type ParentPiSessionLivePredicate = (sessionId: string) => boolean;

let isParentPiSessionLive: ParentPiSessionLivePredicate = () => true;

/**
 * `resume` is only actually available while the parent task is a loaded PI
 * session: the handler resolves `maker.getSession(sessionId)` and refuses
 * otherwise. After a Desktop restart a user can browse a finished run's detail
 * without that session ever being loaded, and the stored projection still
 * advertised `resume: true` — so the sidebar offered a follow-up composer whose
 * every send was guaranteed to fail with UNSUPPORTED_CAPABILITY.
 *
 * Masked on the way out, never in the row: the capability is a property of the
 * current runtime, not of the run, and it comes back by itself on the next
 * detail poll once the task is opened.
 */
function maskUnavailableResume<T extends { status: SubagentRunStatus; capabilities: SubagentCapabilities }>(
  run: T,
  sessionId: string,
): T {
  if (!run.capabilities.resume) return run;
  if (isParentPiSessionLive(sessionId)) return run;
  return { ...run, capabilities: { ...run.capabilities, resume: false } };
}

export function registerSubagentRunsIpc(
  options: {
    enqueueDurableWrite?: DurableWriteEnqueue;
    isParentPiSessionLive?: ParentPiSessionLivePredicate;
  } = {},
): void {
  enqueueProjectionWrite = options.enqueueDurableWrite ?? runProjectionWriteDirectly;
  isParentPiSessionLive = options.isParentPiSessionLive ?? (() => true);
  const assertTrustedCaller = (event: Electron.IpcMainInvokeEvent): void => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
  };
  ipcMain.handle('local-db:subagent-runs:list', async (event, input: unknown) => {
    assertTrustedCaller(event);
    const body = requireObject(input, 'subagent runs list input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const cursor = body.cursor === undefined ? undefined : requireString(body.cursor, 'cursor');
    const limit = body.limit === undefined ? undefined : requireNonNegativeInt(body.limit, 'limit');
    const page = await listSubagentRuns(sessionId, {
      cursor,
      limit,
      ...(isDeviceLinkInvoke() ? { provider: 'pi' as const } : {}),
    });
    return {
      supported: page !== null,
      runs: (page?.runs ?? []).map((run) => maskUnavailableResume(run, sessionId)),
      ...(page?.nextCursor ? { nextCursor: page.nextCursor } : {}),
    } satisfies SubagentRunsListResponse;
  });

  ipcMain.handle('local-db:subagent-runs:detail', async (event, input: unknown) => {
    assertTrustedCaller(event);
    const body = requireObject(input, 'subagent run detail input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const provider = requireEnum(body.provider, SUBAGENT_PROVIDERS, 'provider');
    if (isDeviceLinkInvoke() && provider !== 'pi') {
      return { supported: false, run: null } satisfies SubagentRunDetailResponse;
    }
    const runIdOrAlias = requireString(body.runIdOrAlias, 'runIdOrAlias');
    const run = await getSubagentRunDetail(sessionId, provider, runIdOrAlias);
    let projectedRun = run;
    return {
      supported: projectedRun !== undefined,
      run: projectedRun ? maskUnavailableResume(projectedRun, sessionId) : null,
    } satisfies SubagentRunDetailResponse;
  });

  ipcMain.handle('local-db:subagent-runs:transcript', async (event, input: unknown) => {
    assertTrustedCaller(event);
    const body = requireObject(input, 'subagent transcript input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const provider = requireEnum(body.provider, SUBAGENT_PROVIDERS, 'provider');
    if (isDeviceLinkInvoke() && provider !== 'pi') {
      return { supported: false, entries: [] } satisfies SubagentTranscriptPageResponse;
    }
    const runIdOrAlias = requireString(body.runIdOrAlias, 'runIdOrAlias');
    const cursor = body.cursor === undefined ? undefined : requireString(body.cursor, 'cursor');
    const requestedLimit = body.limit === undefined ? undefined : requireNonNegativeInt(body.limit, 'limit');
    const limit = isDeviceLinkInvoke()
      ? Math.min(requestedLimit ?? 25, 25)
      : requestedLimit;
    const run = await getSubagentRunDetail(sessionId, provider, runIdOrAlias);
    // 全文子对话由 Pi durable runner 提供逐代次 transcript。AWB 不装载 Pi
    // (本仓无 maker-pi-manager),provider 恒非 'pi',能力门禁直接判不支持。
    void run;
    void cursor;
    void limit;
    return { supported: false, entries: [] } satisfies SubagentTranscriptPageResponse;
  });
}
