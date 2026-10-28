// 账号列表属性栏与账号详情页共用：生命周期取值 / RPC / 确认文案，两处走同一套。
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
