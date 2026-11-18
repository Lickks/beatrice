import { formatCompactTokens } from '@/lib/usageFormat';

export const usageTokens = (v: number | null | undefined) =>
  v == null ? '—' : (v < 0 ? '−' : '') + formatCompactTokens(Math.abs(v));

export type NodeRef = { id: string; name: string };
export type QuotaMember = {
  user_id: string;
  name: string;
  username: string;
  available: boolean;
  token_quota_used: number | null;
  token_quota_limit: number | null;
  token_quota_used_percent: number | null;
  token_quota_resets_at: number | null;
};
export type Quotas = { node: NodeRef; updated_at: string; members: QuotaMember[] };
export type Totals = {
  total_tokens?: number;
  total_cost_usd?: number;
  turns?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
};
export type Point = Totals & { day: string };
export type Member = Totals & {
  account_key: string;
  user_id: string | null;
  name: string;
  kind: string;
  current: boolean;
  daily: Point[];
};
export type Model = Totals & { engine: string; model: string };
export type Report = { totals: Totals; daily: Point[]; members: Member[]; models: Model[] };
export type History = {
  node: NodeRef;
  updated_at: string;
  start_date: string;
  end_date: string;
  granularity: 'day' | 'hour';
  member_count: number;
  current: Report;
  previous: Report | null;
  member_history: { daily_by_engine_model: unknown[] } | null;
};
export type QuotaState = 'unavailable' | 'unlimited' | 'exhausted' | 'near' | 'available';
export function quotaState(q: QuotaMember): QuotaState {
  if (!q.available || q.token_quota_limit == null || q.token_quota_used == null)
    return 'unavailable';
  if (q.token_quota_limit === 0) return 'unlimited';
  if (q.token_quota_resets_at == null) return 'unavailable';
  if (q.token_quota_used >= q.token_quota_limit) return 'exhausted';
  return q.token_quota_used / q.token_quota_limit >= 0.8 ? 'near' : 'available';
}
export function percentChange(current: number, previous: number | undefined): number | null {
  return previous == null || previous === 0 ? null : ((current - previous) / previous) * 100;
}
export function quotaRemaining(q: QuotaMember): number | null {
  return quotaState(q) !== 'unavailable' &&
    q.available &&
    q.token_quota_limit != null &&
    q.token_quota_limit > 0 &&
    q.token_quota_used != null
    ? Math.max(0, q.token_quota_limit - q.token_quota_used)
    : null;
}
export async function nodeUsageRequest<T>(params: Record<string, unknown>): Promise<T> {
  const api = window.electronAPI?.awb;
  if (!api) throw new Error('AWB unavailable');
  const response = await api.rpc('node_usage', params);
  return ((response as { result?: T })?.result ?? response) as T;
}

/** 报表与节点账本统一按 Asia/Shanghai 切日；重置时刻仍按用户本地时区显示。 */
export function nodeUsageDay(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}
