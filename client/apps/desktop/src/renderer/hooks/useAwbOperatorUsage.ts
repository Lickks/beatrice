/**
 * useAwbOperatorUsage — 读回 AWB Server 的 operator 个人模型用量。
 *
 * 走 `operator_usage` 的 slim 口径：只要用量页真正渲染的 daily / daily_by_model /
 * hourly / hourly_by_model 四组序列。totals、models、recent_turns 是管理端口径，
 * 页面一个都不读，别再要回来——那三条要扫满 280 天。
 * rpc 经 preload 包成 { result }，解包范式与 useAwbRemoteCatalog 一致。
 */

import { useEffect, useRef, useState } from 'react';

export type AwbUsageTokenBuckets = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
};

export type AwbOperatorUsageSeriesPoint = AwbUsageTokenBuckets & {
  day: string;
  total_cost_usd: number;
  turns: number;
  sessions: number;
};

export type AwbOperatorUsageDailyModelPoint = AwbUsageTokenBuckets & {
  day: string;
  model: string;
  total_tokens: number;
  total_cost_usd: number;
  turns: number;
};

export type AwbOperatorUsage = {
  series: AwbOperatorUsageSeriesPoint[];
  /** 当天 24 小时桶，day 形如 "2026-08-28 09"。 */
  hourly: AwbOperatorUsageSeriesPoint[];
  dailyByModel: AwbOperatorUsageDailyModelPoint[];
  hourlyByModel: AwbOperatorUsageDailyModelPoint[];
};

export type AwbOperatorUsageState = {
  data: AwbOperatorUsage | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
};

/** 手动刷新按钮最短转圈时间，避免 RPC 过快看起来像没点到。 */
const MIN_REFRESH_FEEDBACK_MS = 400;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function tokenBuckets(pt: Record<string, unknown>): AwbUsageTokenBuckets {
  return {
    input_tokens: num(pt.input_tokens),
    output_tokens: num(pt.output_tokens),
    cache_read_tokens: num(pt.cache_read_tokens),
    cache_creation_tokens: num(pt.cache_creation_tokens),
  };
}

export function usageTokenTotal(p: AwbUsageTokenBuckets): number {
  return p.input_tokens + p.output_tokens + p.cache_read_tokens + p.cache_creation_tokens;
}

function dayKey(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/**
 * 读不到 Server 用量时的零值快照：totals 全 0，series 补齐"截止今天往前 days 天"
 * 的零点，好让趋势图/统计卡照常渲染出 0，而不是整页空白。
 */
export function emptyAwbOperatorUsage(days: number): AwbOperatorUsage {
  const span = Math.max(1, Math.floor(days));
  const today = new Date();
  const series: AwbOperatorUsageSeriesPoint[] = [];
  for (let i = span - 1; i >= 0; i -= 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    series.push({
      day: dayKey(d),
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      total_cost_usd: 0,
      turns: 0,
      sessions: 0,
    });
  }
  const todayKey = dayKey(today);
  const hourly: AwbOperatorUsageSeriesPoint[] = Array.from({ length: 24 }, (_, h) => ({
    day: `${todayKey} ${String(h).padStart(2, '0')}`,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    total_cost_usd: 0,
    turns: 0,
    sessions: 0,
  }));
  return { series, hourly, dailyByModel: [], hourlyByModel: [] };
}

function parseSeries(v: unknown): AwbOperatorUsageSeriesPoint[] {
  if (!Array.isArray(v)) return [];
  return (v as unknown[]).flatMap((p) => {
    if (!p || typeof p !== 'object') return [];
    const pt = p as Record<string, unknown>;
    const day = typeof pt.day === 'string' ? pt.day : '';
    if (!day) return [];
    return [
      {
        day,
        ...tokenBuckets(pt),
        total_cost_usd: num(pt.total_cost_usd),
        turns: num(pt.turns),
        sessions: num(pt.sessions),
      },
    ];
  });
}

function parseByModel(v: unknown): AwbOperatorUsageDailyModelPoint[] {
  if (!Array.isArray(v)) return [];
  return (v as unknown[]).flatMap((p) => {
    if (!p || typeof p !== 'object') return [];
    const pt = p as Record<string, unknown>;
    const day = typeof pt.day === 'string' ? pt.day : '';
    if (!day) return [];
    const buckets = tokenBuckets(pt);
    return [
      {
        day,
        model: typeof pt.model === 'string' && pt.model ? pt.model : 'unknown',
        ...buckets,
        total_tokens: num(pt.total_tokens) || usageTokenTotal(buckets),
        total_cost_usd: num(pt.total_cost_usd),
        turns: num(pt.turns),
      },
    ];
  });
}

export function parseAwbOperatorUsage(result: unknown): AwbOperatorUsage | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  // daily 是 slim 口径的必备字段；缺了说明不是一份用量载荷。
  if (!Array.isArray(r.daily)) return null;
  return {
    series: parseSeries(r.daily),
    hourly: parseSeries(r.hourly),
    dailyByModel: parseByModel(r.daily_by_model),
    hourlyByModel: parseByModel(r.hourly_by_model),
  };
}

export function useAwbOperatorUsage(
  enabled = true,
  days = 30,
): AwbOperatorUsageState & { refetch: () => void; isRefreshing: boolean } {
  const [state, setState] = useState<AwbOperatorUsageState>({
    data: null,
    status: 'idle',
    error: null,
  });
  const requestIdRef = useRef(0);
  const refreshGenRef = useRef(0);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);

  useEffect(() => {
    if (!enabled) {
      refreshGenRef.current = 0;
      setIsRefreshing(false);
      setState({ data: null, status: 'idle', error: null });
      return undefined;
    }
    const requestId = ++requestIdRef.current;
    const refreshGen = refreshGenRef.current;
    const startedAt = Date.now();
    let cancelled = false;
    // 手动 refetch 不清空当前页（含 error / idle 骨架），只转按钮。
    setState((prev) =>
      refreshGen > 0
        ? prev
        : {
            data: prev.data,
            status: prev.data ? 'ready' : 'loading',
            error: null,
          },
    );

    const finishRefreshFeedback = () => {
      if (refreshGen === 0) {
        setIsRefreshing(false);
        return;
      }
      const wait = Math.max(0, MIN_REFRESH_FEEDBACK_MS - (Date.now() - startedAt));
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = undefined;
        if (cancelled || requestId !== requestIdRef.current) return;
        if (refreshGenRef.current !== refreshGen) return;
        setIsRefreshing(false);
      }, wait);
    };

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
        const res = await api.rpc('operator_usage', { days, slim: true });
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
      } finally {
        if (!cancelled && requestId === requestIdRef.current) {
          finishRefreshFeedback();
        }
      }
    })();

    return () => {
      cancelled = true;
      if (settleTimerRef.current !== undefined) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = undefined;
      }
    };
  }, [enabled, days, tick]);

  const refetch = () => {
    refreshGenRef.current += 1;
    setIsRefreshing(true);
    setTick((v) => v + 1);
  };

  return { ...state, refetch, isRefreshing };
}
