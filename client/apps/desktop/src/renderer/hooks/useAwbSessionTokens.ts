import { useEffect, useState } from 'react';
import { usageTaskRangeBounds } from '@/components/settings/usage/usageHistoryStats';
import { getAwbUsageGeneration, isAwbUsageConfigured, useAwbUsageGeneration } from './awbUsageIdentity';
import { localDayKey } from './useAwbUsageHistory';

const REFRESH_MS = 30_000;

interface TaskUsage {
  sessionId: string;
  generation: number;
  tokens: number | null;
  failed: boolean;
}

/** Load only the displayed task. The node ledger can advance independently of the desktop turn. */
export function useAwbSessionTokens(sessionId: string | undefined) {
  const generation = useAwbUsageGeneration(Boolean(sessionId));
  const [usage, setUsage] = useState<TaskUsage | null>(null);

  useEffect(() => {
    if (!sessionId || !isAwbUsageConfigured() || !window.electronAPI?.awb?.rpc) return;
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => active && generation === getAwbUsageGeneration();
    const publish = (tokens: number | null, failed: boolean) => {
      if (current()) setUsage({ sessionId, generation, tokens, failed });
    };

    const refresh = async () => {
      clearTimeout(timer);
      if (!current() || reading || document.visibilityState === 'hidden') return;
      reading = true;
      try {
        const { start, end } = usageTaskRangeBounds('30d', localDayKey(new Date()));
        const response = await window.electronAPI.awb.rpc('personal_usage_task_total', {
          session_id: sessionId, start_date: start, end_date: end,
        });
        const result = response.result as { total_tokens?: unknown; errors?: unknown } | null;
        if (result === null) {
          // New tasks are bound to a server session on their first send.
          publish(null, false);
        } else if (
          typeof result.total_tokens === 'number' && Number.isSafeInteger(result.total_tokens) &&
          result.total_tokens >= 0 && Array.isArray(result.errors) && result.errors.length === 0
        ) {
          publish(result.total_tokens, false);
        } else {
          publish(null, true);
        }
      } catch {
        publish(null, true);
      } finally {
        reading = false;
        if (current() && document.visibilityState !== 'hidden') {
          timer = setTimeout(refresh, REFRESH_MS);
        }
      }
    };

    void refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [sessionId, generation]);

  return usage && usage.sessionId === sessionId && usage.generation === generation ? usage : null;
}
