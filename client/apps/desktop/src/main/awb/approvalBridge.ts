/**
 * AWB approval bridge: Server SSE `approval` / ExitPlanMode → maker:interaction-request UI
 * → RESOLVE_INTERACTION → Server `approval_resolve` (permission) or local plan_review resolve.
 *
 * Parallel to register.ts pendingInteractionResolvers, but for AWB sessions
 * that have no maker-core Session / InteractionRouter.
 */

import { BrowserWindow } from 'electron';

import type { InteractionDecision } from '@cindy/maker-core';

import { createLogger } from '../logger.js';
import {
  onInteractionMessage,
  onInteractionResolved,
} from '../messagePersistBroadcaster.js';
import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { readAwbProfile } from './store.js';

const log = createLogger('awb/approval-bridge');

const PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

type ResolveFn = (decision: InteractionDecision) => void;

interface PendingAwbInteraction {
  sessionId: string;
  requestId: string;
  kind: 'permission' | 'plan_review';
  toolName?: string;
  detail?: string;
  plan?: string;
  planFilePath?: string;
  persistId?: string;
  resolve: ResolveFn;
  timeoutId?: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingAwbInteraction>();

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    try {
      win.webContents.send(channel, payload);
    } catch {
      /* ignore */
    }
  }
}

function client(): AwbHttpClient {
  const p = readAwbProfile();
  if (!p) throw new AwbHttpError('AWB profile not configured', 'not_configured');
  return new AwbHttpClient(p.serverUrl, p.accessToken);
}

/**
 * Push permission card to all renderers and wait for RESOLVE_INTERACTION.
 * Also forwards decision to Workbench Server approval_resolve.
 */
export function requestAwbPermission(opts: {
  desktopSessionId: string;
  approvalId: string;
  toolName: string;
  detail?: string;
}): Promise<InteractionDecision> {
  const { desktopSessionId, approvalId, toolName, detail = '' } = opts;
  if (!approvalId) {
    return Promise.resolve({
      kind: 'permission',
      behavior: 'deny',
      reason: 'missing_approval_id',
    });
  }

  const prev = pending.get(approvalId);
  if (prev?.timeoutId) clearTimeout(prev.timeoutId);

  const request = {
    kind: 'permission' as const,
    requestId: approvalId,
    toolName: toolName || 'tool',
    input: detail ? { detail, awb: true } : { awb: true },
    title: toolName ? `AWB · ${toolName}` : 'AWB permission',
    description: detail || undefined,
    metadata: { awb: true, approvalId },
  };

  broadcast('maker:interaction-request', {
    sessionId: desktopSessionId,
    request,
  });

  return new Promise<InteractionDecision>((resolve) => {
    const entry: PendingAwbInteraction = {
      sessionId: desktopSessionId,
      requestId: approvalId,
      kind: 'permission',
      toolName,
      detail,
      resolve: (decision) => {
        resolve(decision);
      },
    };
    entry.timeoutId = setTimeout(() => {
      const p = pending.get(approvalId);
      if (!p) return;
      pending.delete(approvalId);
      void forwardToServer(approvalId, 'deny').catch(() => {});
      p.resolve({ kind: 'permission', behavior: 'deny', reason: 'timeout' });
      broadcast('maker:interaction-dismissed', {
        sessionId: desktopSessionId,
        requestId: approvalId,
        reason: 'timeout',
        resolvedAs: 'deny',
      });
    }, PERMISSION_TIMEOUT_MS);
    pending.set(approvalId, entry);
  });
}

/**
 * ExitPlanMode → plan_review card (same UI as local Claude canUseTool path).
 * No server approval_resolve: print-mode plan is a client-side review gate;
 * after allow we continue the turn stream (and optionally follow-up).
 */
export function requestAwbPlanReview(opts: {
  desktopSessionId: string;
  requestId: string;
  plan: string;
  planFilePath?: string;
}): Promise<InteractionDecision> {
  const { desktopSessionId, requestId, plan, planFilePath } = opts;
  if (!requestId || !plan.trim()) {
    return Promise.resolve({
      kind: 'plan_review',
      behavior: 'deny',
      reason: 'missing_plan',
      dismissed: true,
    });
  }

  const prev = pending.get(requestId);
  if (prev?.timeoutId) clearTimeout(prev.timeoutId);

  const request = {
    kind: 'plan_review' as const,
    requestId,
    plan,
    ...(planFilePath ? { planFilePath } : {}),
  };

  const persistId = onInteractionMessage(desktopSessionId, request);

  broadcast('maker:interaction-request', {
    sessionId: desktopSessionId,
    request,
    ...(persistId ? { persistId } : {}),
  });

  return new Promise<InteractionDecision>((resolve) => {
    pending.set(requestId, {
      sessionId: desktopSessionId,
      requestId,
      kind: 'plan_review',
      plan,
      planFilePath,
      persistId,
      resolve: (decision) => resolve(decision),
    });
  });
}

async function forwardToServer(
  approvalId: string,
  decision: 'approve' | 'deny',
): Promise<void> {
  try {
    await client().rpc('approval_resolve', {
      approval_id: approvalId,
      decision,
    });
  } catch (err) {
    log.warn('approval_resolve failed', {
      approvalId,
      decision,
      err: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Hook for MAKER_INVOKE.RESOLVE_INTERACTION. Returns true if this was an AWB interaction.
 */
export function resolveAwbApproval(
  requestId: string,
  decision: unknown,
): boolean {
  const entry = pending.get(requestId);
  if (!entry) return false;
  if (entry.timeoutId) clearTimeout(entry.timeoutId);
  pending.delete(requestId);

  const d = decision as InteractionDecision | null;

  if (entry.kind === 'plan_review') {
    const planDecision =
      d && typeof d === 'object' && d.kind === 'plan_review'
        ? d
        : ({
            kind: 'plan_review',
            behavior: 'deny',
            reason: 'invalid_decision',
            dismissed: true,
          } as InteractionDecision);
    if (entry.persistId) {
      onInteractionResolved(
        entry.sessionId,
        entry.persistId,
        'plan_review',
        {
          requestId,
          plan: entry.plan,
          planFilePath: entry.planFilePath,
        },
        planDecision as unknown as Record<string, unknown>,
      );
    }
    entry.resolve(planDecision);
    const allow =
      planDecision.kind === 'plan_review' && planDecision.behavior === 'allow';
    broadcast('maker:interaction-dismissed', {
      sessionId: entry.sessionId,
      requestId,
      reason: 'resolved',
      resolvedAs: allow ? 'allow' : 'deny',
      decision: planDecision,
    });
    // After plan approve, leave plan mode (local Claude emits plan_mode_changed).
    if (allow) {
      broadcast('maker:event', {
        sessionId: entry.sessionId,
        event: {
          type: 'plan_mode_changed',
          data: { enabled: false },
          source: 'claude-code',
        },
      });
    }
    return true;
  }

  // permission path
  const allow =
    d &&
    typeof d === 'object' &&
    d.kind === 'permission' &&
    d.behavior === 'allow';
  const serverDecision: 'approve' | 'deny' = allow ? 'approve' : 'deny';

  void forwardToServer(requestId, serverDecision)
    .then(() => {
      entry.resolve(
        (d && typeof d === 'object' && d.kind === 'permission'
          ? d
          : {
              kind: 'permission',
              behavior: serverDecision === 'approve' ? 'allow' : 'deny',
            }) as InteractionDecision,
      );
    })
    .catch(() => {
      entry.resolve({
        kind: 'permission',
        behavior: 'deny',
        reason: 'server_resolve_failed',
      });
    });

  broadcast('maker:interaction-dismissed', {
    sessionId: entry.sessionId,
    requestId,
    reason: 'resolved',
    resolvedAs: allow ? 'allow' : 'deny',
    decision: d,
  });
  return true;
}

export function hasAwbPendingApproval(requestId: string): boolean {
  return pending.has(requestId);
}

export function clearAwbApprovalsForSession(desktopSessionId: string): void {
  for (const [id, entry] of [...pending.entries()]) {
    if (entry.sessionId !== desktopSessionId) continue;
    if (entry.timeoutId) clearTimeout(entry.timeoutId);
    pending.delete(id);
    if (entry.kind === 'plan_review') {
      entry.resolve({
        kind: 'plan_review',
        behavior: 'deny',
        reason: 'session_cleared',
        dismissed: true,
      });
    } else {
      entry.resolve({
        kind: 'permission',
        behavior: 'deny',
        reason: 'session_cleared',
      });
    }
  }
}

/** Test helper */
export function __testing() {
  return { pendingSize: () => pending.size, clearAll: () => pending.clear() };
}
