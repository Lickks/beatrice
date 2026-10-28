// 账号列表与账号详情共用：生命周期取值 / RPC / 确认文案 / 账号行取值。
import { rpc, type ControlPlaneOperator } from "../api";
import type { Tone } from "../components/ui";

export type LifecycleTarget = "active" | "suspended" | "archived";

export function lifecycleOf(operator: ControlPlaneOperator): string {
  return String((operator as { lifecycle?: unknown }).lifecycle || (operator.active ? "active" : "suspended"));
}

export function lifecycleLabel(lifecycle: string): string {
  return lifecycle === "active" ? "启用" : lifecycle === "archived" ? "已归档" : "已停用";
}

export function lifecycleTone(lifecycle: string): Tone {
  return lifecycle === "active" ? "ok" : lifecycle === "archived" ? "warn" : "off";
}

const LIFECYCLE_RPC: Record<LifecycleTarget, string> = {
  suspended: "admin_operator_suspend",
  archived: "admin_operator_archive",
  active: "admin_operator_resume",
};

export const LIFECYCLE_DONE: Record<LifecycleTarget, string> = {
  suspended: "账号已停用",
  archived: "账号已归档，磁盘数据已保留。",
  active: "账号已恢复启用",
};

export function setOperatorLifecycle(token: string, userId: string, target: LifecycleTarget) {
  return rpc(token, LIFECYCLE_RPC[target], { user_id: userId });
}

export const CONFIRM_BODY = {
  reset: "新密码只显示一次，旧的登录凭证立即失效。",
  suspend: "停用后禁止登录和节点票刷新，可随时恢复启用。",
  archive: "归档后禁止登录，磁盘数据保留。",
} as const;

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function operatorPath(id: string, tab?: string): string {
  return `/operators/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`;
}

// ── 账号行（列表 + 详情共用）
export type OperatorRow = ControlPlaneOperator & {
  lifecycle?: string;
  workspaces?: number;
  sessions?: number;
  last_login_at?: string | null;
};

export const isAi = (row: ControlPlaneOperator) => row.kind === "ai";

/** 额度用到这个百分比以上，列表上标「额度紧张」。 */
export const QUOTA_TIGHT_PERCENT = 80;

export function workspaceCount(row: OperatorRow): number {
  for (const key of ["workspaces", "workspace_count"] as const) {
    const raw = row[key];
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

/**
 * 活会话数单独取值：心跳不再逐个 operator 探测 daemon，未采集时后端发 null。
 * 「不知道」要显示成「-」，不能塌成 0 —— 那会把「没采集」谎报成「一个会话都没有」。
 */
export function sessionCountOf(row: OperatorRow): number | null {
  for (const key of ["sessions", "session_count"] as const) {
    const raw = row[key];
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

/** 会话合计：任一账号未采集（null）整个合计就显示「-」，不把「没采集」当 0 求和。 */
export function sessionCountTotal(rows: OperatorRow[]): string {
  const counts = rows.map(sessionCountOf);
  if (counts.some((value) => value === null)) return "-";
  return String(counts.reduce((sum: number, value) => sum + (value ?? 0), 0));
}

export const unixLabel = (row: OperatorRow) => (row.unix_user ? `${row.unix_user}(${row.unix_uid ?? "?"})` : "未 provision");
