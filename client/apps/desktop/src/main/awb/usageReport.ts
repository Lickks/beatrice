/**
 * Report one product turn's model usage to AWB Server for admin accounting.
 *
 * Chat no longer goes through Server turn_start (cc-mgr path). Desktop must
 * push usage after each claude-code done so admin_operator_usage has data.
 */

import { createLogger } from '../logger.js';
import { AwbHttpClient } from './httpClient.js';
import { readAwbProfile } from './store.js';

const log = createLogger('awb/usageReport');

export type AwbUsageReportPayload = {
  desktopSessionId: string;
  /** Real Claude SDK session uuid (not awb:sess_* binding marker). */
  sdkSessionId?: string | null;
  /** Optional AWB Server session id (sess_...) when desktop already bound one. */
  awbSessionId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalCostUsd?: number | null;
  model?: string | null;
  source?: string;
};

/** True only for a Claude CLI / SDK session id we can store as resume_id. */
export function isReportableClaudeSessionId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s) return false;
  if (s === '<pending>' || s === 'pending' || s === 'new') return false;
  if (s.startsWith('awb:')) return false;
  if (s.startsWith('resume_')) return false;
  if (s.startsWith('usage:')) return false;
  if (s.startsWith('sess_')) return false;
  return true;
}

/**
 * Fire-and-forget. Never throws to callers.
 * Skips empty reports (all zeros / no cost).
 */
export function reportAwbTurnUsage(payload: AwbUsageReportPayload): void {
  void (async () => {
    try {
      const profile = readAwbProfile();
      if (!profile?.serverUrl || !profile?.accessToken) return;

      const input = Math.max(0, Math.floor(Number(payload.inputTokens) || 0));
      const output = Math.max(0, Math.floor(Number(payload.outputTokens) || 0));
      const cacheRead = Math.max(0, Math.floor(Number(payload.cacheReadTokens) || 0));
      const cacheCreate = Math.max(0, Math.floor(Number(payload.cacheCreationTokens) || 0));
      const cost =
        typeof payload.totalCostUsd === 'number' && Number.isFinite(payload.totalCostUsd)
          ? payload.totalCostUsd
          : null;

      if (input === 0 && output === 0 && cacheRead === 0 && cacheCreate === 0 && cost == null) {
        return;
      }

      const sdkSessionId = isReportableClaudeSessionId(payload.sdkSessionId)
        ? payload.sdkSessionId.trim()
        : undefined;
      const awbSessionId =
        typeof payload.awbSessionId === 'string' && payload.awbSessionId.trim().startsWith('sess_')
          ? payload.awbSessionId.trim()
          : undefined;

      const client = new AwbHttpClient(profile.serverUrl, profile.accessToken);
      await client.rpc('usage_report', {
        desktop_session_id: payload.desktopSessionId,
        session_id: awbSessionId,
        sdk_session_id: sdkSessionId,
        resume_id: sdkSessionId,
        source: payload.source || 'cc-mgr',
        model: payload.model || undefined,
        total_cost_usd: cost ?? undefined,
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreate,
        },
      });
      log.debug('awb usage_report ok', {
        sessionId: payload.desktopSessionId,
        sdkSessionId,
        awbSessionId,
        input,
        output,
        cost,
        model: payload.model,
      });
    } catch (err) {
      log.warn('awb usage_report failed', {
        sessionId: payload.desktopSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
