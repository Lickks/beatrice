// 团队空间页的数字写法（spec 0.5）：Token 用「去掉末尾多余 0」的两位小数；费用四位小数。

function trimZeros(s: string): string {
  return s.replace(/\.?0+$/, "");
}

/** Token：小于 1 万原数（千分位）；1 万到 1 亿「X 万」；1 亿以上「X 亿」。 */
export function tokenText(n: number): string {
  if (n < 10_000) return n.toLocaleString("zh-CN");
  if (n < 100_000_000) return `${trimZeros((n / 10_000).toFixed(2))} 万`;
  return `${trimZeros((n / 100_000_000).toFixed(2))} 亿`;
}

/** 费用：美元，四位小数。 */
export function costText(n: number): string {
  return `$${n.toFixed(4)}`;
}

/** 生命周期（spec 5.3 账号状态）。后端原值未给全，未登记的原样显示。 */
export function lifecycleText(v: string | null | undefined): string {
  const map: Record<string, string> = {
    active: "启用",
    enabled: "启用",
    suspended: "已停用",
    disabled: "已停用",
    archived: "已归档",
  };
  const raw = String(v ?? "");
  return map[raw] ?? (raw || "未知");
}

/** 数字员工 Access（spec 5.3 / 9）。 */
export function accessText(v: string): string {
  if (v === "private") return "仅自己";
  if (v === "members") return "指定成员";
  if (v === "space") return "整个团队空间";
  return v;
}
