/**
 * useAwbUsage — 读回 AWB Server 的 operator 模型用量（P1 用量面板）。
 *
 * Server 侧 `operator_usage` RPC（require_operator，登录 operator 只读自己）
 * 返回 { totals, series, recent }：汇总 + 日序列 + 近期 turn。桌面端每 turn 的
 * usage_report 已经推上去（main/awb/usageReport.ts），这里把汇总拉回来展示，
 * 替代 AWB 会话里无意义的本地订阅额度条。
 *
 * 只在 AWB 已配置（profile configured）且 active 时发请求；失败降级为 idle，
 * 不影响会话正常使用（用量是展示性的，读不到不该挡用户）。
 */

import { useEffect, useRef, useState } from 'react';

export type AwbUsageTotals = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_cost_usd: number;
  turns: number;
  turns_with_usage: number;
};

export type AwbUsageSeriesPoint = {
  day: string;
  input_tokens: number;
  output_tokens: number;
  total_cost_usd: number;
  turns: number;
};

export type AwbUsageRecentTurn = {
  id: string;
  session_id: string | null;
  status: string | null;
  created_at: string | null;
  finished_at: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  total_cost_usd: number | null;
  model: string | null;
};

export type AwbUsage = {
  totals: AwbUsageTotals;
  series: AwbUsageSeriesPoint[];
  recent: AwbUsageRecentTurn[];
};

type AwbUsageState = {
  data: AwbUsage | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
};

export function parseAwbUsageResult(result: unknown): AwbUsage | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  const totals = r.totals as Partial<AwbUsageTotals> | undefined;
  if (!totals || typeof totals !== 'object') return null;
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return {
    totals: {
      input_tokens: num(totals.input_tokens),
      output_tokens: num(totals.output_tokens),
      cache_read_tokens: num(totals.cache_read_tokens),
      cache_creation_tokens: num(totals.cache_creation_tokens),
      total_cost_usd: num(totals.total_cost_usd),
      turns: num(totals.turns),
      turns_with_usage: num(totals.turns_with_usage),
    },
    series: Array.isArray(r.series)
      ? (r.series as AwbUsageSeriesPoint[]).filter(
          (p): p is AwbUsageSeriesPoint =>
            !!p && typeof p === 'object' && typeof (p as AwbUsageSeriesPoint).day === 'string',
        )
      : [],
    recent: Array.isArray(r.recent) ? (r.recent as AwbUsageRecentTurn[]) : [],
  };
}

export function useAwbUsage(enabled = true, days = 30): AwbUsageState {
  const [state, setState] = useState<AwbUsageState>({ data: null, status: 'idle', error: null });
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!enabled) {
      setState({ data: null, status: 'idle', error: null });
      return undefined;
    }
    const requestId = ++requestIdRef.current;
    let cancelled = false;
    setState((prev) => ({ data: prev.data, status: prev.data ? 'ready' : 'loading', error: null }));

    void (async () => {
      try {
        const api = window.electronAPI?.awb;
        if (!api?.rpc) {
          throw new Error('AWB bridge unavailable');
        }
        const snap = await api.get();
        if (!snap?.configured) {
          if (cancelled || requestId !== requestIdRef.current) return;
          setState({ data: null, status: 'idle', error: null });
          return;
        }
        const res = await api.rpc('operator_usage', { days });
        if (cancelled || requestId !== requestIdRef.current) return;
        const data = parseAwbUsageResult(res);
        if (!data) {
          setState({ data: null, status: 'error', error: 'bad usage payload' });
          return;
        }
        setState({ data, status: 'ready', error: null });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (cancelled || requestId !== requestIdRef.current) return;
        setState({ data: null, status: 'error', error: msg });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, days]);

  return state;
}
