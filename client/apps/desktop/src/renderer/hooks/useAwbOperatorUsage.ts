/**
 * useAwbOperatorUsage — 读回 AWB Server 的 operator 个人模型用量。
 *
 * Server 侧 `operator_usage` RPC（require_operator，登录 operator 只读自己）
 * 返回 { totals, series, recent }：30 天汇总 + 日序列（缺失日补零）+ 近期 turn。
 * 桌面端每 turn 的 usage_report 已推上去（main/awb/usageReport.ts），这里把
 * 汇总拉回来，展示在设置页「用量和计费」tab（用户个人口径，非会话口径）。
 *
 * rpc 返回经 preload 包成 { result }（main/awb/ipc.ts 的 awb:rpc handler），
 * 这里按 useAwbRemoteCatalog 同款范式解包：先取 result，取不到回退原始值。
 */

import { useEffect, useRef, useState } from 'react';

export type AwbOperatorUsageTotals = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_cost_usd: number;
  turns: number;
  turns_with_usage: number;
};

export type AwbOperatorUsageSeriesPoint = {
  day: string;
  input_tokens: number;
  output_tokens: number;
  total_cost_usd: number;
  turns: number;
};

export type AwbOperatorUsageRecentTurn = {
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

export type AwbOperatorUsage = {
  totals: AwbOperatorUsageTotals;
  series: AwbOperatorUsageSeriesPoint[];
  recent: AwbOperatorUsageRecentTurn[];
};

export type AwbOperatorUsageState = {
  data: AwbOperatorUsage | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
};

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function nullableNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function nullableStr(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export function parseAwbOperatorUsage(result: unknown): AwbOperatorUsage | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  const totals = r.totals as Record<string, unknown> | undefined;
  if (!totals || typeof totals !== 'object') return null;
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
    series: Array.isArray(r.daily)
      ? (r.daily as unknown[]).flatMap((p) => {
          if (!p || typeof p !== 'object') return [];
          const pt = p as Record<string, unknown>;
          const day = typeof pt.day === 'string' ? pt.day : '';
          if (!day) return [];
          return [
            {
              day,
              input_tokens: num(pt.input_tokens),
              output_tokens: num(pt.output_tokens),
              total_cost_usd: num(pt.total_cost_usd),
              turns: num(pt.turns),
            },
          ];
        })
      : [],
    recent: Array.isArray(r.recent_turns)
      ? (r.recent_turns as unknown[]).flatMap((t) => {
          if (!t || typeof t !== 'object') return [];
          const turn = t as Record<string, unknown>;
          const id = typeof turn.id === 'string' ? turn.id : '';
          if (!id) return [];
          return [
            {
              id,
              session_id: nullableStr(turn.session_id),
              status: nullableStr(turn.status),
              created_at: nullableStr(turn.created_at),
              finished_at: nullableStr(turn.finished_at),
              input_tokens: nullableNum(turn.input_tokens),
              output_tokens: nullableNum(turn.output_tokens),
              cache_read_tokens: nullableNum(turn.cache_read_tokens),
              cache_creation_tokens: nullableNum(turn.cache_creation_tokens),
              total_cost_usd: nullableNum(turn.total_cost_usd),
              model: nullableStr(turn.model),
            },
          ];
        })
      : [],
  };
}

export function useAwbOperatorUsage(
  enabled = true,
  days = 30,
): AwbOperatorUsageState & { refetch: () => void } {
  const [state, setState] = useState<AwbOperatorUsageState>({
    data: null,
    status: 'idle',
    error: null,
  });
  const requestIdRef = useRef(0);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setState({ data: null, status: 'idle', error: null });
      return undefined;
    }
    const requestId = ++requestIdRef.current;
    let cancelled = false;
    setState((prev) => ({
      data: prev.data,
      status: prev.data ? 'ready' : 'loading',
      error: null,
    }));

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
        // awb:rpc 返回 { result }；解包范式与 useAwbRemoteCatalog 一致。
        const raw = (res as { result?: unknown })?.result ?? res;
        if (cancelled || requestId !== requestIdRef.current) return;
        const data = parseAwbOperatorUsage(raw);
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
  }, [enabled, days, tick]);

  const refetch = () => {
    setTick((v) => v + 1);
  };

  return { ...state, refetch };
}
