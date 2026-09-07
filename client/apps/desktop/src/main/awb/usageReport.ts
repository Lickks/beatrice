/**
 * Report one product turn's model usage to AWB Server for admin accounting.
 *
 * Chat no longer goes through Server turn_start (cc-mgr path). Desktop must
 * push usage after each claude-code done so admin_operator_usage has data.
 */

import { claudeResumeSessionId } from '../../shared/awbProfile.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/usageReport');

export type AwbUsageReportPayload = {
  desktopSessionId: string;
  /**
   * 会话的 resume 标识:Claude 是 SDK session uuid,codex 是 app-server threadId。
   * 不收 `awb:sess_*` 绑定标记。Server 按会话行的 engine 归一化后写 resume_id。
   */
  sdkSessionId?: string | null;
  /** Optional AWB Server session id (sess_...) when desktop already bound one. */
  awbSessionId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalCostUsd?: number | null;
  model?: string | null;
  /** 同一轮拆出的多条模型行共用的标记, Server 按它去重数轮次。 */
  turnGroup?: string | null;
};

/** 429 / 网络抖动的补报间隔 (上报是 fire-and-forget, 丢了就再也补不回来)。 */
const RETRY_DELAY_MS = 5_000;

/**
 * True only for a real engine session id we can store as resume_id。过滤的是
 * AWB 会话桥自己的占位与绑定标记(`awb:` / `resume_` / `usage:` / `<pending>`),
 * 两个引擎共用 —— 与服务端 `awb_common/resume_id.py` 同一份口径。
 */
export function isReportableClaudeSessionId(value: unknown): value is string {
  return claudeResumeSessionId(value) !== undefined;
}

/**
 * Fire-and-forget. Never throws to callers.
 * Skips empty reports (all zeros / no cost).
 */
export function reportAwbTurnUsage(payload: AwbUsageReportPayload): void {
  void (async () => {
    try {
      const credentials = readAwbSessionCredentials();
      if (!credentials) return;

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

      const params = {
        desktop_session_id: payload.desktopSessionId,
        session_id: awbSessionId,
        sdk_session_id: sdkSessionId,
        resume_id: sdkSessionId,
        model: payload.model || undefined,
        turn_group: payload.turnGroup || undefined,
        total_cost_usd: cost ?? undefined,
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreate,
        },
      };
      // 上报跟文件浏览 / git 状态共用节点的通用限流桶, 忙时会被 429 打回。
      // 之前打回就直接丢, 用量对不上账; 补报一次吃掉突发。
      for (let attempt = 0; ; attempt += 1) {
        try {
          await createAwbNodeClient().rpc('usage_report', params);
          log.debug('awb usage_report ok', {
            sessionId: payload.desktopSessionId,
            sdkSessionId,
            awbSessionId,
            input,
            output,
            cost,
            model: payload.model,
          });
          return;
        } catch (err) {
          if (attempt >= 1) {
            log.warn('awb usage_report failed', {
              sessionId: payload.desktopSessionId,
              model: payload.model,
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }
      }
    } catch (err) {
      log.warn('awb usage_report failed', {
        sessionId: payload.desktopSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
