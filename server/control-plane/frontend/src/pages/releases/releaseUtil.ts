// 客户端发版共用的常量、版本排序与展示口径。

export const PLATFORMS = ["win32-x64", "win32-arm64", "darwin-arm64", "darwin-x64"] as const;
export type Platform = (typeof PLATFORMS)[number];

export type Asset = { file?: string; filename?: string; name?: string; size?: number; sha256?: string };
export type Assets = Partial<Record<string, Asset>>;

export type Locale = "zh-CN" | "en";
export const LOCALES: { key: Locale; label: string }[] = [
  { key: "zh-CN", label: "简体中文" },
  { key: "en", label: "English" },
];

export type Category = "feature" | "improvement" | "fix";
export const CATEGORY_ORDER: Category[] = ["feature", "improvement", "fix"];
export const CATEGORY_LABEL: Record<Category, string> = { feature: "新功能", improvement: "改进", fix: "问题修复" };

export type ReleaseStatus = "draft" | "current" | "published" | "withdrawn";
const STATUS_LABEL: Record<ReleaseStatus, string> = {
  draft: "草稿",
  current: "当前版本",
  published: "已发布",
  withdrawn: "已撤回",
};
export const STATUS_TONE: Record<ReleaseStatus, "ok" | "warn" | "off"> = {
  draft: "off",
  current: "ok",
  published: "off",
  withdrawn: "off",
};

/** 版本状态：已撤回 / 当前分发版本 / 其他已发布 / 草稿（其余都按草稿）。 */
export function releaseStatus(r: { status?: string; version: string }, current: string | null): ReleaseStatus {
  if (r.status === "withdrawn") return "withdrawn";
  if (r.status === "published") return r.version === current ? "current" : "published";
  return "draft";
}
export const statusLabel = (s: ReleaseStatus) => STATUS_LABEL[s];

/** 版本号按数字段比较（1.10.0 > 1.9.0）。 */
export function compareVersion(a: string, b: string): number {
  const pa = a.split(/[.\-]/);
  const pb = b.split(/[.\-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0";
    const y = pb[i] ?? "0";
    const nx = Number(x);
    const ny = Number(y);
    const r = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x.localeCompare(y, "en");
    if (r !== 0) return r < 0 ? -1 : 1;
  }
  return 0;
}

/** 草稿在最前；然后当前版本；其余按日期降序，同日期按版本号降序。 */
export function sortReleases<R extends { version: string; status?: string; date?: string }>(
  items: R[],
  current: string | null
): R[] {
  const rank = (r: R) => {
    const s = releaseStatus(r, current);
    return s === "draft" ? 0 : s === "current" ? 1 : 2;
  };
  return [...items].sort((a, b) => {
    const d = rank(a) - rank(b);
    if (d) return d;
    const dd = (b.date ?? "").localeCompare(a.date ?? "");
    if (dd) return dd;
    return compareVersion(b.version, a.version);
  });
}

/** 已上传的平台数（只统计四个平台）。 */
export function countUploaded(assets: Assets | Record<string, unknown> | undefined): number {
  return PLATFORMS.filter((p) => !!(assets as Assets | undefined)?.[p]).length;
}

export function assetName(a: Asset): string {
  return a.filename ?? a.file ?? a.name ?? "未命名";
}

/** 安装包大小：B、KB（一位小数）、MB（一位小数）、GB（两位小数）。 */
export function fmtReleaseBytes(n: number | undefined): string {
  if (n == null || !Number.isFinite(n)) return "不可用";
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** 浏览器下载一个文本文件。 */
export function saveText(name: string, text: string) {
  const href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
