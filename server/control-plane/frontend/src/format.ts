// 时间与数字格式（spec-A 0.5 / spec-B 0.2）。时间只走 fmtTime / fmtDateTime 两个口径。

/** 时间戳：数值小于 1e12 视为秒，否则毫秒；字符串按 ISO 解析。无法解析返回 null。 */
export function parseTime(v: string | number | Date | null | undefined): Date | null {
  if (v == null || v === "") return null;
  let d: Date;
  if (v instanceof Date) d = v;
  else if (typeof v === "number") d = new Date(v < 1e12 ? v * 1000 : v);
  else d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** HH:mm，浏览器本地时区。 */
export function hhmm(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 普通时间口径（列表、概览、悬停以外的所有相对展示）：
 * 1 分钟内「刚刚」，1 小时内「N 分钟前」，今天「今天 HH:mm」，昨天「昨天 HH:mm」，
 * 今年其余「MM-DD HH:mm」，往年「YYYY-MM-DD HH:mm」。空值「—」。
 * 未来的时间不用相对说法，按日期规则显示。
 */
export function fmtTime(v: string | number | Date | null | undefined, now = new Date()): string {
  const d = parseTime(v);
  if (!d) return "—";
  const diff = now.getTime() - d.getTime();
  if (diff >= 0) {
    if (diff < 60_000) return "刚刚";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (d >= today) return `今天 ${hhmm(d)}`;
  if (d >= yesterday && d < today) return `昨天 ${hhmm(d)}`;
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm(d)}`;
  if (d.getFullYear() === now.getFullYear()) return md;
  return `${d.getFullYear()}-${md}`;
}

/**
 * 精确时间口径（日志文件、审计、悬停提示）：固定「YYYY-MM-DD HH:mm:ss」，不随现在时间变化。空值「—」。
 */
export function fmtDateTime(v: string | number | Date | null | undefined): string {
  const d = parseTime(v);
  if (!d) return "—";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm(d)}:${pad(d.getSeconds())}`;
}


/** 百分比：小于 10 保留一位小数，否则取整。 */
export function fmtPercent(v: number): string {
  return `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
}
