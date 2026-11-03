// 账号相关节点接口的读取口径，字段名按 contract.md「账号相关接口的真实返回结构」（取自 lab）。
// 读不到一律返回 null / 空数组（界面显示「—」或「不可用」），不编造数值。
import type { AdminData } from "../../api";

type Obj = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const rows = (v: unknown): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

/**
 * 归属节点详情（getOperatorNodeDetail）。配额三态：null = 跟随默认、0 = 不限、正数 = 自定义。
 * workspaceQuotaBytes 是设定值；workspaceQuotaShown 是界面要显示的上限（跟随默认时取生效上限）。
 */
export function nodeInfo(d: AdminData | undefined) {
  const setting = num(d?.workspace_quota_bytes);
  const limit = num(d?.workspace_quota_limit);
  return {
    homeDir: str(d?.home_dir),
    workspaceQuotaBytes: setting,
    workspaceQuotaShown: setting === null ? limit : setting === 0 ? null : setting,
    workspaceUsedBytes: num(d?.workspace_usage_bytes),
    workspaceUsedPct: num(d?.workspace_quota_used_percent),
  };
}

/** 5 小时额度（节点详情的 token_quota_*）。setting 三态同上。 */
export type QuotaView = {
  setting: number | null;
  limit: number | null;
  used: number;
  pct: number | null;
  resetsAt: number | null;
};

export function tokenQuotaOf(d: AdminData | undefined): QuotaView | null {
  if (!d) return null;
  return {
    setting: num(d.token_quota_5h),
    limit: num(d.token_quota_limit),
    used: num(d.token_quota_used) ?? 0,
    pct: num(d.token_quota_used_percent),
    resetsAt: num(d.token_quota_resets_at),
  };
}

/** 工作区列表（节点详情的 workspaces）。 */
export type WorkspaceRow = { name: string; path: string; usage: number | null; created_at: string | null };
export function nodeWorkspaces(d: AdminData | undefined): WorkspaceRow[] {
  return rows(d?.workspaces).map((x) => ({
    name: str(x.name) ?? "",
    path: str(x.path) ?? "",
    usage: num(x.usage_bytes),
    created_at: str(x.created_at),
  }));
}

/** 用量（getOperatorNodeUsage）：totals / daily / recent_turns。 */
export function usageOf(d: AdminData | undefined) {
  const t = obj(d?.totals);
  return {
    totalTokens: num(t.total_tokens),
    cost: num(t.total_cost_usd),
    turns: num(t.turns),
    turnsWithUsage: num(t.turns_with_usage),
    input: num(t.input_tokens),
    output: num(t.output_tokens),
    cacheRead: num(t.cache_read_tokens),
    cacheWrite: num(t.cache_creation_tokens),
    daily: rows(d?.daily).map((x) => ({ day: str(x.day) ?? "", total: num(x.total_tokens) ?? 0 })),
    recentTurns: rows(d?.recent_turns).map((x) => ({
      id: str(x.id) ?? str(x.session_id) ?? "",
      created_at: str(x.created_at),
      status: str(x.status),
      model: str(x.model),
      input: num(x.input_tokens),
      output: num(x.output_tokens),
      cacheRead: num(x.cache_read_tokens),
      cacheWrite: num(x.cache_creation_tokens),
      cost: num(x.total_cost_usd),
    })),
  };
}

export type SessionRow = {
  resume_id: string | null;
  engine: string;
  workspace: string;
  status: string;
  updated_at: string | null;
};

/**
 * 账号会话列表（admin_operator_node_session_list）：{ sessions, total }。
 * ponytail: contract 没写这个接口的响应，沿用 spec 的字段名；确认后只改这里。
 */
export function sessionPage(d: AdminData | undefined): { list: SessionRow[]; total: number | null } {
  const list = rows(d?.sessions).map((x) => ({
    resume_id: str(x.resume_id),
    engine: str(x.engine) ?? "",
    workspace: str(x.workspace_name) ?? str(x.workspace_path) ?? str(x.cwd) ?? "",
    status: str(x.status) ?? "",
    updated_at: str(x.updated_at),
  }));
  return { list, total: num(d?.total) };
}

export type DoctorCheck = { name: string; ok: boolean; detail: string };

/** Doctor 检查结果：checks 数组，每项 { name, ok, detail }。 */
export function doctorOf(d: AdminData | undefined): DoctorCheck[] {
  const src = Array.isArray(d?.checks) ? d?.checks : obj(d?.doctor).checks;
  return rows(src).map((x) => ({
    name: str(x.name) ?? "检查项",
    ok: x.ok === true,
    detail: str(x.detail) ?? (x.ok === true ? "通过" : "失败"),
  }));
}

/**
 * 某账号在节点快照里的运行中会话数（契约：operators[].claude/codex.live_sessions.count 之和）。
 * 任一引擎 available === false 返回 null（不按 0 算）。快照里没有该账号 = 0。
 */
export function accountLiveCount(snap: AdminData | null | undefined, userId: string): number | null {
  const op = rows(snap?.operators).find((o) => o.operator_id === userId);
  if (!op) return 0;
  let total = 0;
  for (const eng of ["claude", "codex"]) {
    const ls = obj(obj(op[eng]).live_sessions);
    if (ls.available === false) return null;
    total += num(ls.count) ?? 0;
  }
  return total;
}

/** 节点的剩余磁盘（listNodes 返回的节点对象 metadata.resources.system.disk.free_bytes）。 */
export function freeDiskBytes(node: unknown): number | null {
  const disk = obj(obj(obj(obj(obj(node).metadata).resources).system).disk);
  return num(disk.free_bytes);
}
