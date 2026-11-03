// 概览的纯函数：节点快照读取、待处理推导、消耗排行、格式。页面组件只管排版。
// 唯一主角：待处理清单。主动作：点一条直达处理处。
import { getNodeRuntimeSnapshot, listNodes, type AdminData, type ControlPlaneNode, type NodeRegistration, type TeamSpaceSummary } from "../../api";
import { enumLabel } from "../../labels";
import { friendlyError } from "../../errors";
import { fmtPercent } from "../../format";
import type { Tone } from "../../ui";

export type Range = "1" | "7" | "30";
export const RANGE_LABEL: Record<Range, string> = { "1": "今天", "7": "近 7 天", "30": "近 30 天" };
/** usage 页的 range 参数（contract.md usage.range）。 */
export const RANGE_PARAM: Record<Range, string> = { "1": "today", "7": "7", "30": "30" };

const ONLINE = ["online", "healthy", "ready"];
export const isOnline = (n: ControlPlaneNode) => ONLINE.includes(String(n.status));
export const isOffline = (n: ControlPlaneNode) => String(n.status) === "offline";

/** 节点状态（spec-A 6.6），概览与节点页共用口径。 */
export function nodeStatus(status: string): { tone: Tone; label: string } {
  if (ONLINE.includes(status)) return { tone: "ok", label: "在线" };
  if (status === "degraded") return { tone: "warn", label: "状态异常" };
  if (status === "offline") return { tone: "bad", label: "离线" };
  if (status === "disabled") return { tone: "off", label: "已停用" };
  return { tone: "off", label: enumLabel(status) };
}

/** Token：小于 1 万原数；万 / 亿两位小数，去掉末尾多余的 0。 */
export function fmtTokens(n: number): string {
  if (n < 10_000) return n.toLocaleString("zh-CN");
  const [unit, base] = n >= 100_000_000 ? ["亿", 1e8] : ["万", 1e4];
  return `${(n / base).toFixed(2).replace(/\.?0+$/, "")} ${unit}`;
}

export function engineName(e: string): string {
  if (e === "claude" || e === "cc-mgr") return "Claude Code";
  if (e === "codex") return "Codex";
  if (e === "oneshot") return "记账";
  return e || "未知";
}

/** usage 时间范围：今天 = 当天一天；近 N 天 = 含今天的 N 天。 */
export function rangeParams(days: number) {
  const end = new Date();
  const start = new Date(end);
  start.setDate(end.getDate() - (days - 1));
  const ymd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { days, start_date: ymd(start), end_date: ymd(end) };
}

// ---------- 节点会话（心跳快照，不触发节点探测） ----------
export type SnapEntry = { snap: AdminData | null; ok: boolean };
export type SessMap = Record<string, SnapEntry>;

/** 逐台在线节点读心跳快照。单台读不到只记 ok=false，不让整块失败。 */
export async function readSessions(token: string): Promise<SessMap> {
  const nodes = await listNodes(token);
  const online = nodes.filter(isOnline);
  const entries = await Promise.all(
    online.map(async (n) => {
      try {
        const snap = await getNodeRuntimeSnapshot(token, n.id);
        return [n.id, { snap: snap ?? null, ok: !!snap }] as const;
      } catch {
        return [n.id, { snap: null, ok: false }] as const;
      }
    })
  );
  return Object.fromEntries(entries);
}

export type EngineCounts = { claude: number | null; codex: number | null };

/**
 * 节点快照的运行中会话（契约）：operators[].claude / codex.live_sessions.count 之和。
 * 某引擎任一账号 live_sessions.available === false（或缺失）时该引擎为 null，界面显示「不可用」，不按 0 算。
 */
export function engineCounts(snap: AdminData | null): EngineCounts {
  if (!snap) return { claude: null, codex: null };
  const ops = Array.isArray(snap.operators) ? (snap.operators as Record<string, unknown>[]) : [];
  const sum = (eng: "claude" | "codex"): number | null => {
    let total = 0;
    for (const op of ops) {
      const ls = (op[eng] as { live_sessions?: { count?: unknown; available?: unknown } } | undefined)?.live_sessions;
      if (!ls || ls.available === false) return null;
      total += typeof ls.count === "number" ? ls.count : 0;
    }
    return total;
  };
  return { claude: sum("claude"), codex: sum("codex") };
}

// ---------- 待处理 ----------
export type PendingItem = {
  key: string;
  tone: "bad" | "warn" | "off";
  text: string;
  to?: string;
  action: string;
  retry?: () => void;
};

export type PendingInput = {
  nodes?: ControlPlaneNode[];
  sess?: SessMap;
  regs?: NodeRegistration[];
  teams?: TeamSpaceSummary[];
  errors: { nodes: unknown; teams: unknown; regs: unknown; comp: unknown };
  retry: { nodes: () => void; teams: () => void; regs: () => void; comp: () => void };
};

const TONE_RANK = { bad: 0, warn: 1, off: 2 } as const;

/**
 * 待处理：只放能被处理消掉的事（spec-A 2.3 + direction「待处理」）。
 * 7 天统计（团队任务失败、合规命中）不在这里，见 observedWeek。
 */
export function buildPending(p: PendingInput): PendingItem[] {
  const items: PendingItem[] = [];
  const { nodes, sess, regs, teams } = p;

  if (regs && regs.length > 0) {
    items.push({ key: "reg", tone: "warn", text: `${regs.length} 个节点等待批准接入`, to: "/nodes", action: "去批准" });
  }
  for (const n of nodes ?? []) {
    if (isOffline(n)) {
      items.push({ key: `off-${n.id}`, tone: "bad", text: `${n.name} 离线`, to: `/nodes/${n.id}`, action: "查看" });
    }
    const disk = n.resource?.disk_percent;
    if (typeof disk === "number" && disk > 75) {
      items.push({
        key: `disk-${n.id}`,
        tone: disk > 90 ? "bad" : "warn",
        text: `${n.name} 磁盘已用 ${Math.round(disk)}%`,
        to: `/nodes/${n.id}`,
        action: "查看",
      });
    }
    const mem = n.resource?.memory_percent;
    if (typeof mem === "number" && mem > 90) {
      items.push({ key: `mem-${n.id}`, tone: "bad", text: `${n.name} 内存已用 ${Math.round(mem)}%`, to: `/nodes/${n.id}`, action: "查看" });
    }
  }
  if (sess && nodes) {
    const unreadable = nodes.filter((n) => isOnline(n) && !sess[n.id]?.ok).length;
    if (unreadable > 0) {
      items.push({ key: "unreadable", tone: "warn", text: `${unreadable} 台在线节点读不到运行状态`, to: "/nodes", action: "查看" });
    }
  }
  if (teams) {
    const stuck = teams.filter((t) => t.no_active_owner || t.stuck_employee_count > 0).length;
    if (stuck > 0) {
      items.push({
        key: "stuck-teams",
        tone: "warn",
        text: `${stuck} 个团队空间没有在职负责人或有卡住的数字员工`,
        to: "/teams",
        action: "查看",
      });
    }
  }
  const failed: [string, string, unknown, boolean, () => void][] = [
    ["节点", "nodes", p.errors.nodes, !nodes, p.retry.nodes],
    ["团队空间", "teams", p.errors.teams, !teams, p.retry.teams],
    ["节点注册", "regs", p.errors.regs, !regs, p.retry.regs],
    ["合规审查", "comp", p.errors.comp, true, p.retry.comp],
  ];
  for (const [name, key, error, noData, retry] of failed) {
    if (error && noData && key !== "comp") {
      items.push({ key: `fail-${key}`, tone: "off", text: `${name}读取失败：${friendlyError(error)}`, action: "重试", retry });
    }
    if (key === "comp" && error) {
      items.push({ key: "fail-comp", tone: "off", text: `合规审查读取失败：${friendlyError(error)}`, action: "重试", retry });
    }
  }
  return items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => TONE_RANK[a.it.tone] - TONE_RANK[b.it.tone] || a.i - b.i)
    .map((x) => x.it);
}

// ---------- 用量排行 ----------
export type UsageRow = { operator: string; operator_id?: string | null; total_tokens?: number };
export type ModelRow = { engine: string; model: string; total_tokens?: number };
export type UsageOverview = {
  totals?: { total_tokens?: number };
  daily?: { day: string; total_tokens?: number }[];
  per_operator?: UsageRow[];
  models?: ModelRow[];
};
export type ComplianceOverview = { per_operator?: { recent_hits?: number }[] };

export type RankRow = {
  key: string;
  name: string;
  sub?: string;
  /** 条的长度，0–1 */
  bar: number;
  text: string;
  /** 账号排行有 Token 数；模型排行只显示占比。 */
  tokens?: number;
  full: string;
  to?: string;
};

/**
 * 账号显示名（spec-A 0.3 / 3.8）：数字员工「员工名 · 空间名」（档案没了退回显示名）；真人显示名，没有则登录名。
 */
export function accountLabel(op: { username: string; display_name?: string | null; kind?: string; employee?: { name: string; space_name: string } | null }): string {
  if (op.kind === "ai") {
    if (op.employee) return `${op.employee.name} · ${op.employee.space_name}`;
    return op.display_name || op.username;
  }
  return op.display_name || op.username;
}

export function accountRank(rows: UsageRow[], labelOf: (r: UsageRow) => string): RankRow[] {
  const sorted = [...rows].sort((a, b) => (b.total_tokens ?? 0) - (a.total_tokens ?? 0)).slice(0, 8);
  const max = sorted[0]?.total_tokens ?? 0;
  return sorted.map((r) => {
    const t = r.total_tokens ?? 0;
    const ratio = max > 0 ? t / max : 0;
    return {
      key: r.operator_id ?? r.operator,
      name: labelOf(r),
      bar: ratio,
      text: fmtPercent(ratio * 100),
      tokens: t,
      full: t.toLocaleString("zh-CN"),
      to: r.operator_id ? `/operators/${r.operator_id}` : undefined,
    };
  });
}

/** 同名模型跨引擎合并，取前 8，其余合并为「其他」。占比按全部模型的总量算。 */
export function modelRank(rows: ModelRow[]): RankRow[] {
  const map = new Map<string, { tokens: number; engines: string[] }>();
  let total = 0;
  for (const r of rows) {
    const t = r.total_tokens ?? 0;
    total += t;
    const cur = map.get(r.model) ?? { tokens: 0, engines: [] };
    cur.tokens += t;
    if (!cur.engines.includes(r.engine)) cur.engines.push(r.engine);
    map.set(r.model, cur);
  }
  const sorted = [...map.entries()].sort((a, b) => b[1].tokens - a[1].tokens);
  const row = (key: string, name: string, tokens: number, sub?: string): RankRow => {
    const share = total > 0 ? (tokens / total) * 100 : 0;
    return { key, name, sub, bar: share / 100, text: `${share.toFixed(1)}%`, full: tokens.toLocaleString("zh-CN") };
  };
  const out = sorted.slice(0, 8).map(([name, v]) => row(name, name, v.tokens, v.engines.map(engineName).join("、")));
  const rest = sorted.slice(8);
  if (rest.length > 0) out.push(row("__other", "其他", rest.reduce((s, [, v]) => s + v.tokens, 0)));
  return out;
}
