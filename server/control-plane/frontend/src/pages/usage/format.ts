// 用量、合规、日志共用的数字与日期口径（spec-B 0.2）。
import { parseTime } from "../../format";

const pad = (n: number) => String(n).padStart(2, "0");
const DAY_MS = 86_400_000;

export const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 浏览器本地日期 YYYY-MM-DD。 */
export function localISO(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 日期字符串加减天数（本地日历）。 */
export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return localISO(new Date(y, m - 1, d + n));
}

/** 起止日（含两端）之间的天数。 */
export function spanDays(from: string, to: string): number {
  const [y1, m1, d1] = from.split("-").map(Number);
  const [y2, m2, d2] = to.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY_MS) + 1;
}

/** 北京日期 YYYY-MM-DD（日志页的「今天」口径）。 */
export function bjISO(d: Date = new Date()): string {
  return d.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
}

/** 北京时间 YYYY-MM-DD HH:mm:ss。 */
export function bjDateTime(v: string | number | Date | null | undefined): string {
  const d = parseTime(v);
  return d ? d.toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }) : "—";
}

/** 去掉多余尾零的两位小数。 */
const trim2 = (x: number) => x.toFixed(2).replace(/\.?0+$/, "");

/** 用量页 Token：绝对值 ≥ 1 亿按「亿」，否则按「万」，两位小数。0 → 0万。 */
export function fmtTokensWan(n: number): string {
  const v = Number(n) || 0;
  return Math.abs(v) >= 1e8 ? `${trim2(v / 1e8)}亿` : `${trim2(v / 1e4)}万`;
}

/** Token 完整数，千分位。 */
export function fmtTokensExact(n: number): string {
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

/** 费用：美元，四位小数。 */
export function fmtCost(n: number | undefined): string {
  return `$${(Number(n) || 0).toFixed(4)}`;
}

/** 缓存命中率 = cache_read / (cache_read + cache_creation + input)，一位小数；分母为 0 → —。 */
export function fmtCacheHit(t: {
  input_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
}): string {
  const read = Number(t.cache_read_tokens) || 0;
  const create = Number(t.cache_creation_tokens) || 0;
  const input = Number(t.input_tokens) || 0;
  const denom = read + create + input;
  return denom > 0 ? `${((read / denom) * 100).toFixed(1)}%` : "—";
}

/** 日志文件大小：1024 进制；B、KB 取整，MB、GB 小于 10 时保留一位小数。 */
export function fmtBytesLog(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "不可用";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  const [unit, base]: [string, number] = n < 1024 ** 3 ? ["MB", 1024 ** 2] : ["GB", 1024 ** 3];
  const v = n / base;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${unit}`;
}

/** 数字安全取值。 */
export const num = (x: number | null | undefined): number => Number(x) || 0;

/** 占比文字，分母为 0 → —。 */
export function fmtShare(v: number, sum: number): string {
  return sum > 0 ? `${((v / sum) * 100).toFixed(1)}%` : "—";
}
