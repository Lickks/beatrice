/**
 * useAwbCodexMyQuota — AWB Codex 订阅会话的个人额度(每人 5 小时 token 份额,两个引擎共用)。
 *
 * Codex 的订阅余量随 daemon 每轮推送更新,个人额度却是平台自己的账本,只能问节点
 * (`codex_subscription_usage` 的 myQuota)。进会话读一次,之后每收尾一轮再读一次。
 */

import { useCallback, useEffect, useState } from 'react';

import type { ClaudeMyQuotaWindow } from '../../shared/claudeSubscriptionUsage';
import { parseMyQuota } from './useAwbClaudeSubscriptionUsage';
import { getAwbUsageGeneration, useAwbUsageGeneration } from './awbUsageIdentity';

export function useAwbCodexMyQuota(
  enabled: boolean,
  turnKey: string | null,
): ClaudeMyQuotaWindow | null {
  return useAwbCodexMyQuotaState(enabled, turnKey).quota;
}

export function useAwbCodexMyQuotaState(enabled: boolean, turnKey: string | null) {
  const generation = useAwbUsageGeneration(enabled);
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  const [state, setState] = useState<{
    generation: number;
    quota: ClaudeMyQuotaWindow | null;
    failed: boolean;
    refreshing: boolean;
  }>({ generation, quota: null, failed: false, refreshing: false });

  useEffect(() => {
    const api = window.electronAPI?.awb;
    if (!enabled || !api?.rpc) return;
    let cancelled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const current = () => !cancelled && generation === getAwbUsageGeneration();
    setState((old) => old.generation === generation
      ? { ...old, refreshing: true }
      : { generation, quota: null, failed: false, refreshing: true });
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Quota refresh timed out')), 15_000);
    });
    void Promise.race([api.rpc('codex_subscription_usage', {}), deadline])
      .then((res) => {
        if (!current()) return;
        const raw = (res as { result?: unknown })?.result ?? res;
        setState({ generation, quota: parseMyQuota((raw as { myQuota?: unknown } | null)?.myQuota),
          failed: false, refreshing: false });
      })
      .catch(() => {
        if (current()) setState((old) => ({
          generation, quota: old.generation === generation ? old.quota : null,
          failed: true, refreshing: false,
        }));
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [enabled, turnKey, generation, attempt]);

  return enabled && state.generation === generation
    ? { quota: state.quota, failed: state.failed, refreshing: state.refreshing, refresh }
    : { quota: null, failed: false, refreshing: false, refresh };
}
