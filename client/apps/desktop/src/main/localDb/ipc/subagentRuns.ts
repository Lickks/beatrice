/** Read-only renderer IPC for Beatrice-owned durable Subagent records. */

import { createHash } from 'node:crypto';
import path from 'node:path';

import { app, BrowserWindow, ipcMain } from 'electron';
import {
  SUBAGENT_RUNS_CHANGED_CHANNEL,
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentRunDetail,
  type SubagentRunDetailResponse,
  type SubagentRunStatus,
  type SubagentRunsChangedPayload,
  type SubagentTranscriptPageResponse,
  type SubagentRunsListResponse,
} from '@cindy/maker-shared/subagent-workspace';

import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import { isAwbBackedSession } from '../../../shared/awbProfile.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import {
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../../device-link/broadcast-tap.js';
import { createLogger } from '../../logger.js';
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
  getSubagentRunSessionTransport,
  listSubagentRuns,
  persistSubagentTaskUpdate,
} from '../subagentRuns.js';

const log = createLogger('subagent-runs-ipc');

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

/**
 * 取一条 Codex 子代理的 harness 原件(任务说明 / 回传结果)。
 *
 * 注入而不是 import:AWB 记录在 Server 上,读它要走 `awb/*` 那条链路,而本层是存储
 * 投影 —— 与上面 `enqueueDurableWrite` 同一条理由,向上依赖由组合根
 * (`registerAll.ts`)提供。没有注入时保持原样(取不到就是取不到),不报错。
 */
export type CodexSubagentRecordResolver = (input: {
  providerRunIds: readonly string[];
  agentPath?: string;
}) => Promise<{ assignment?: string; returnedResult?: string } | null>;

let resolveCodexSubagentRecord: CodexSubagentRecordResolver | null = null;

/**
 * 用 harness 原件补上 Codex 详情页缺的那两段。
 *
 * Codex 的 Multi-Agent V2 只把子代理活动(四字段)推上协议面,任务说明与回传结果都
 * 不在里面 —— 但它们就在子线程 rollout 的明文记录里,按 threadId 读得到。**只在库里
 * 的值为空时填**:V1 的富卡自带 `description`,不该被回读的记录改写。
 *
 * 读失败一律保持原样:详情页是每秒轮询的读路径,一次取数失败不能把整个详情读判错。
 */
async function fillCodexRecord(
  run: SubagentRunDetail,
  sessionId: string,
): Promise<SubagentRunDetail> {
  if (run.provider !== 'codex') return run;
  if (run.description && run.returnedResult) return run;
  const resolver = resolveCodexSubagentRecord;
  if (!resolver) return run;
  try {
    const transport = await getSubagentRunSessionTransport(sessionId);
    // 记录在 Server 上才谈得上回读。`awb://` 与 `ssh://` 都是 Beatrice 托管的项目,
    // 判据用 isAwbBackedSession,不是只看 remoteHostId。
    if (!transport || !isAwbBackedSession(transport.workingDir, transport.remoteHostId)) {
      return run;
    }
    const record = await resolver({
      providerRunIds: run.providerRunIds,
      // 只有 agent path 才配得上收件人(形如 `/root/<name>`)。V1 的 title 是工具名,
      // 拿它去匹配收件人只会白试一次,不如不传、直接走「第一条 agent 消息」。
      ...(run.title?.startsWith('/') ? { agentPath: run.title } : {}),
    });
    if (!record) return run;
    const description = run.description ?? record.assignment;
    // 答复只在子代理收口后才有;运行中读到的那条不算「回传结果」。
    const returnedResult =
      run.returnedResult ?? (run.status === 'running' ? undefined : record.returnedResult);
    if (description === run.description && returnedResult === run.returnedResult) return run;
    return {
      ...run,
      ...(description ? { description } : {}),
      ...(returnedResult ? { returnedResult } : {}),
    };
  } catch (error) {
    log.debug('codex subagent record fill failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return run;
  }
}

export function registerSubagentRunsIpc(
  options: {
    enqueueDurableWrite?: DurableWriteEnqueue;
    isParentPiSessionLive?: ParentPiSessionLivePredicate;
    readCodexSubagentRecord?: CodexSubagentRecordResolver;
  } = {},
): void {
  enqueueProjectionWrite = options.enqueueDurableWrite ?? runProjectionWriteDirectly;
  isParentPiSessionLive = options.isParentPiSessionLive ?? (() => true);
  resolveCodexSubagentRecord = options.readCodexSubagentRecord ?? null;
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
    let projectedRun = run ? await fillCodexRecord(run, sessionId) : run;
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
