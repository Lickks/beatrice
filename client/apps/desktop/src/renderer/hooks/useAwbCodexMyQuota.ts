/**
 * useAwbCodexMyQuota — AWB Codex 订阅会话的个人额度(每人 5 小时 token 份额,两个引擎共用)。
 *
 * Codex 的订阅余量随 daemon 每轮推送更新,个人额度却是平台自己的账本,只能问节点
 * (`codex_subscription_usage` 的 myQuota)。进会话读一次,之后每收尾一轮再读一次。
 */

import { useEffect, useState } from 'react';

import type { ClaudeMyQuotaWindow } from '../../shared/claudeSubscriptionUsage';
import { parseMyQuota } from './useAwbClaudeSubscriptionUsage';
import { getAwbUsageGeneration, useAwbUsageGeneration } from './awbUsageIdentity';

export function useAwbCodexMyQuota(
  enabled: boolean,
  turnKey: string | null,
): ClaudeMyQuotaWindow | null {
  const generation = useAwbUsageGeneration(enabled);
  const [state, setState] = useState<{ generation: number; quota: ClaudeMyQuotaWindow | null }>(
    { generation, quota: null },
  );
  const setMyQuota = (quota: ClaudeMyQuotaWindow | null) => setState({ generation, quota });

  useEffect(() => {
    if (!enabled) {
      setMyQuota(null);
      return undefined;
    }
    const api = window.electronAPI?.awb;
    if (!api?.rpc) return undefined;
    let cancelled = false;
    api
      .rpc('codex_subscription_usage', {})
      .then((res) => {
        if (cancelled || generation !== getAwbUsageGeneration()) return;
        const raw = (res as { result?: unknown })?.result ?? res;
        setMyQuota(parseMyQuota((raw as { myQuota?: unknown } | null)?.myQuota));
      })
      .catch(() => {
        /* 读不到保留上一份;下一轮再试。 */
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, turnKey, generation]);

  return enabled && state.generation === generation ? state.quota : null;
}
