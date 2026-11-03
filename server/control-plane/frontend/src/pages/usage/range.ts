// 时间范围：URL 参数（range/from/to）优先，没有时用浏览器本地存储的上一次选择。
import { addDays, ISO_RE, localISO } from "./format";

export type RangeState = { range: string; from?: string; to?: string };

export type ResolvedRange = {
  /** 起日；「全部时间」为 undefined */
  from?: string;
  to: string;
  label: string;
  custom: boolean;
  /** 起止为同一天 */
  single: boolean;
  /** 实际生效的范围键（不在允许列表里的回落为 7） */
  key: string;
};

export function readRangeState(sp: URLSearchParams, stored: RangeState): RangeState {
  if (!sp.has("range")) return stored;
  return {
    range: sp.get("range") ?? "",
    from: sp.get("from") ?? undefined,
    to: sp.get("to") ?? undefined,
  };
}

export function resolveRange(s: RangeState, allowed: readonly string[]): ResolvedRange {
  const today = localISO();
  const key = allowed.includes(s.range) ? s.range : "7";
  if (key === "today") return { from: today, to: today, label: "今天", custom: false, single: true, key };
  if (key === "all") return { from: undefined, to: today, label: "全部时间", custom: false, single: false, key };
  if (key === "custom") {
    const ok = ISO_RE.test(s.from ?? "") && ISO_RE.test(s.to ?? "") && (s.from ?? "") <= (s.to ?? "");
    const from = ok && s.from ? s.from : addDays(today, -6);
    const to = ok && s.to ? s.to : today;
    return { from, to, label: `${from} 至 ${to}`, custom: true, single: from === to, key };
  }
  const n = Number(key);
  return { from: addDays(today, -(n - 1)), to: today, label: `近 ${n} 天`, custom: false, single: false, key };
}
