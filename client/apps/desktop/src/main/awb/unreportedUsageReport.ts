/**
 * 补报 `unreported_usage`:provider 进程被关掉、或一轮没走到正常收尾就被终止时,
 * 上一个带用量的 done 之后已经烧掉、再也进不了 done 的那段用量(两个引擎共用)。
 *
 * 与 done 上报同一个入口、同一个产品轮分组号;费用拆不出来,只报 token
 * (Server 的额度按 token 记)。
 */
import type { AgentEvent, UnreportedUsageEventData } from '@cindy/maker-core';

import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { isDeepSeekModelId } from '../usage/turnCostCalculator.js';
import { decodeAwbSdkSessionId } from './chatTransport.js';
import { isReportableClaudeSessionId, reportAwbTurnUsage } from './usageReport.js';
import { peekAwbUsageTurnGroup } from './usageTurnGroup.js';

export interface UnreportedUsageSession {
  id: string;
  workDir: string;
  remoteHostId?: string | null;
  sdkSessionId?: unknown;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function reportUnreportedUsage(session: UnreportedUsageSession, event: AgentEvent): void {
  if (event.type !== 'unreported_usage') return;
  if (!isAwbBackedSession(session.workDir, session.remoteHostId ?? undefined)) return;
  const rows = (event.data as Partial<UnreportedUsageEventData> | undefined)?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return;
  const turnGroup = peekAwbUsageTurnGroup(session.id);
  const liveSdk = typeof session.sdkSessionId === 'string' ? session.sdkSessionId : null;
  for (const row of rows) {
    const model = typeof row?.model === 'string' && row.model ? row.model : null;
    const cacheRead = count(row?.cacheReadTokens);
    let input = count(row?.inputTokens);
    // 与 done 上报同口径:DeepSeek 网关的 input 已含命中,减掉免得按输入价再记一遍。
    if (isDeepSeekModelId(model) && cacheRead > 0 && input > 0) input = Math.max(0, input - cacheRead);
    reportAwbTurnUsage({
      desktopSessionId: session.id,
      sdkSessionId: isReportableClaudeSessionId(liveSdk) ? liveSdk.trim() : null,
      awbSessionId: decodeAwbSdkSessionId(liveSdk),
      inputTokens: input,
      outputTokens: count(row?.outputTokens),
      cacheReadTokens: cacheRead,
      cacheCreationTokens: count(row?.cacheCreateTokens),
      totalCostUsd: null,
      model,
      turnGroup,
    });
  }
}
