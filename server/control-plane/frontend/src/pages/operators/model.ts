// 账号列表与账号详情共用的纯函数与格式（spec-A 3.8 / 4.x / 0.5）。
import type { ControlPlaneNode, ControlPlaneOperator, ModelGroup } from "../../api";
import type { QuotaView } from "./nodeData";
import type { Tone } from "../../ui";

/** listOperators 每条的字段（契约：lifecycle / last_login_at 不在 api.ts 类型里，这里补上）。 */
export type Operator = ControlPlaneOperator & {
  lifecycle?: "active" | "suspended" | "archived";
  last_login_at?: string | null;
};

export type Life = "active" | "suspended" | "archived";

export const isAi = (op: Operator) => op.kind === "ai";

/**
 * 生命周期（spec-A 3.8 lifecycleOf）。数字员工看档案：档案归档或账号未启用即「已归档」；
 * 其余读账号自身的 lifecycle（契约字段），缺失时由「是否启用」推导。
 */
export function lifeOf(op: Operator): Life {
  if (isAi(op) && op.employee) {
    return op.employee.state === "archived" || !op.active ? "archived" : "active";
  }
  if (op.lifecycle) return op.lifecycle;
  return op.active ? "active" : "suspended";
}

export const LIFE_TEXT: Record<Life, string> = { active: "启用", suspended: "已停用", archived: "已归档" };
export const LIFE_TONE: Record<Life, Tone> = { active: "ok", suspended: "off", archived: "off" };

/** 主标题：数字员工用员工名（档案没了退回显示名）；真人用显示名，没有则登录名。 */
export function displayName(op: Operator): string {
  if (isAi(op)) return op.employee?.name || op.display_name || op.username;
  return op.display_name || op.username;
}

/** 副行：真人是登录名（与主标题不同才显示）；数字员工是所在空间与所有者状态。 */
export function subLine(op: Operator): string {
  if (!isAi(op)) return displayName(op) !== op.username ? op.username : "";
  const e = op.employee;
  if (!e) return "空间已删";
  const parts = [e.space_name];
  if (e.owner_name) parts.push(`所有者 ${e.owner_name}`);
  if (!e.owner_ok) parts.push("所有者已停用");
  return parts.join(" · ");
}

export function lastLoginOf(op: Operator): string | null {
  return op.last_login_at ?? null;
}

/** 运行中会话数（契约 session_count）；未采集为 null。 */
export function sessionsOf(op: Operator): number | null {
  return typeof op.session_count === "number" ? op.session_count : null;
}

export function workspacesOf(op: Operator): number | null {
  return typeof op.workspace_count === "number" ? op.workspace_count : null;
}

/** 节点状态（spec-A 6.6），节点在账号页里的显示口径。 */
export function nodeStatus(status: string | null | undefined): { tone: Tone; label: string } {
  const s = String(status ?? "");
  if (["online", "healthy", "ready"].includes(s)) return { tone: "ok", label: "在线" };
  if (s === "degraded") return { tone: "warn", label: "状态异常" };
  if (s === "offline") return { tone: "bad", label: "离线" };
  if (s === "disabled") return { tone: "off", label: "已停用" };
  return { tone: "off", label: s || "未知" };
}

export function nodeOnline(n: ControlPlaneNode | undefined): boolean {
  return !!n && ["online", "healthy", "ready"].includes(String(n.status));
}

/** 字节：1024 进制；GB 及以上且小于 10 保留一位小数，其余取整。无法解析显示「不可用」。 */
export function fmtBytes(v: unknown): string {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return "不可用";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let x = n;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  const one = i >= 3 && x < 10;
  return `${one ? x.toFixed(1) : Math.round(x)} ${units[i]}`;
}

/** Token（账号详情用量页）：固定两位小数，小于 1 万显示原数。 */
export function fmtTokensFixed(n: number): string {
  if (n < 10_000) return n.toLocaleString("zh-CN");
  if (n < 100_000_000) return `${(n / 1e4).toFixed(2)} 万`;
  return `${(n / 1e8).toFixed(2)} 亿`;
}

/** 百万 Token，用于额度展示与自定义值换算。 */
export function fmtM(v: number): string {
  return `${(v / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
}

export function fmtCost(v: number | null | undefined): string {
  return typeof v === "number" ? `$${v.toFixed(4)}` : "-";
}

export function groupCounts(g: ModelGroup | undefined): { claude: number; codex: number } {
  return { claude: g?.model_ids?.claude?.length ?? 0, codex: g?.model_ids?.codex?.length ?? 0 };
}

export function groupEmpty(g: ModelGroup | undefined): boolean {
  const c = groupCounts(g);
  return c.claude === 0 && c.codex === 0;
}

// ---------- 额度（spec-A 4.5）：设定 null = 跟随默认，0 = 不限，正数 = 自定义 ----------
export type QuotaMode = "default" | "unlimited" | "custom";

export function quotaMode(setting: number | null | undefined): QuotaMode {
  if (setting == null) return "default";
  return setting === 0 ? "unlimited" : "custom";
}

export function quotaModeText(q: QuotaView): string {
  const mode = quotaMode(q.setting);
  if (mode === "unlimited") return "不限";
  if (mode === "custom") return `自定义 ${fmtM(q.setting ?? 0)}`;
  return q.limit != null ? `跟随默认 · ${fmtM(q.limit)}` : "跟随默认";
}

/** 额度用量 > 79 警告，> 99 故障（spec-A 4.9 / 3.8；列表「紧张」是 ≥ 80）。 */
export const QUOTA_WARN_AT = 79;
export const QUOTA_BAD_AT = 99;

export function hhmmOf(epochSec: number | null | undefined): string | null {
  if (epochSec == null) return null;
  const d = new Date(epochSec * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// ---------- 迁移（spec-A 4.8） ----------
const PHASE_TEXT: Record<string, string> = {
  preflight: "预检",
  provision: "目标节点准备账号",
  precopy: "预拷贝（用户照常可用）",
  freeze: "冻结账号（断开连接）",
  final: "补传冻结前的改动",
  commit: "落位到目标节点",
  verify: "校验",
  flip: "切换归属",
  evict: "驱逐源连接",
  done: "完成",
};
export const phaseText = (p: string) => PHASE_TEXT[p] ?? (p || "未知");

/** 取消只在「预检 / 目标准备 / 预拷贝」且还没请求过取消时可用。 */
export const CANCELLABLE_PHASES = ["preflight", "provision", "precopy"];

export function nodeNameOf(nodes: ControlPlaneNode[], id: string | null | undefined, fallback?: string | null): string {
  if (!id) return fallback ?? "未分配";
  return nodes.find((n) => n.id === id)?.name ?? fallback ?? id;
}

export const kindText = (op: Operator) => (isAi(op) ? "数字员工" : "真人");

/** 团队阻断（spec-A 4.4）：真人是某空间唯一 owner，或名下有数字员工。 */
export function teamBlock(op: Operator): string[] {
  if (isAi(op) || !op.team) return [];
  const out: string[] = [];
  for (const s of op.team.spaces) {
    if (s.sole_owner) out.push(`他是 ${s.name} 唯一的 owner，先指定新 owner。`);
  }
  if (op.team.employees.length > 0) {
    const names = op.team.employees.map((e) => `${e.name}（${e.space_name}）`).join("、");
    out.push(`名下还有数字员工 ${names}，先转交。`);
  }
  return out;
}

/** 停用 / 归档确认里的团队影响清单（spec-A 4.7 HumanImpact）。 */
export function humanImpact(op: Operator): string[] {
  if (isAi(op) || !op.team) return [];
  const lines: string[] = [];
  const owned = op.team.spaces.filter((s) => s.role === "owner").map((s) => s.name);
  if (owned.length) lines.push(`他是 ${owned.join("、")} 的 owner。`);
  const sole = op.team.spaces.filter((s) => s.sole_owner).map((s) => s.name);
  if (sole.length) lines.push(`${sole.join("、")} 只有他一个 owner，停用后这些空间没有可用 owner。`);
  if (op.team.employees.length) {
    const names = op.team.employees.map((e) => e.name).join("、");
    lines.push(`名下 ${op.team.employees.length} 个数字员工（${names}），停用后谁也唤醒不了，直到转交。`);
  }
  lines.push("团队里的成员关系不会自动变更，到「团队空间」页处理。");
  return lines;
}

export type Dialog =
  | "suspend"
  | "archive"
  | "delete"
  | "stop"
  | "cleanup"
  | "migrate"
  | "assign"
  | "assign-home"
  | "reset"
  | "workspace"
  | "quota-token"
  | "quota-workspace";
