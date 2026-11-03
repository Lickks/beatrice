// 节点页共用的读数、状态与引擎辅助。字段名按 contract.md「节点相关接口的真实返回结构」取。
import type { AdminData, ControlPlaneNode, EngineKey } from "../../api";
import { parseTime } from "../../format";
import { enumLabel } from "../../labels";
import type { Tone } from "../../ui";

export const AUTO_REFRESH_MS = 60_000;
export const SNAPSHOT_STALE_MS = 30_000;

export const ENGINES: EngineKey[] = ["claude", "codex"];
/** 标题用的引擎名 */
export const ENGINE_TITLE: Record<EngineKey, string> = { claude: "Claude Code", codex: "Codex" };
/** 文案里的「{引擎}」用的短名（spec 原文） */
export const ENGINE_SHORT: Record<EngineKey, string> = { claude: "Claude", codex: "Codex" };

/** 节点心跳快照（admin_node_runtime_snapshot）；读取失败时只带 error。 */
export type Snap = { data?: AdminData; error?: string | null };

/** 引擎版本：latest 来自 checkEngineUpdates，nodes 来自 getEngineNodeVersions。 */
export type EngineVersions = {
  latest: Partial<Record<EngineKey, string>>;
  nodes: Record<string, { claude?: string | null; codex?: string | null; error?: string }>;
};

/** 有限数字原样，其余 null。 */
export function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** 后端引擎名（含 claude-code 旧写法）→ EngineKey；认不出返回 null。 */
export function engineKeyOf(v: unknown): EngineKey | null {
  const raw = String(v ?? "").toLowerCase();
  if (raw === "claude" || raw === "claude-code") return "claude";
  if (raw === "codex") return "codex";
  return null;
}

export function operatorsOf(snap: Snap | undefined): AdminData[] {
  const ops = snap?.data?.operators;
  return Array.isArray(ops) ? (ops as AdminData[]) : [];
}

/** 某账号某引擎的 live_sessions。available=false 时 count 为 null（不按 0 算）。 */
export type LiveState = { available: boolean; count: number | null; ids: Set<string> };

function idOf(x: unknown): string | null {
  if (typeof x === "string") return x;
  if (x && typeof x === "object") {
    const o = x as AdminData;
    const v = o.id ?? o.session_id ?? o.resume_id ?? o.thread_id;
    return v == null ? null : String(v);
  }
  return null;
}

export function liveOf(op: AdminData, e: EngineKey): LiveState {
  const ls = ((op[e] ?? {}) as AdminData).live_sessions as AdminData | undefined;
  if (!ls || ls.available === false) return { available: false, count: null, ids: new Set() };
  const list = Array.isArray(ls.sessions) ? (ls.sessions as unknown[]) : [];
  const ids = new Set(list.map(idOf).filter((x): x is string => x != null));
  return { available: true, count: num(ls.count) ?? ids.size, ids };
}

/** 按「账号 ID|引擎」索引的运行中会话清单。 */
export type LiveIndex = Map<string, LiveState>;

export function liveIndex(snap: Snap | undefined): LiveIndex {
  const idx: LiveIndex = new Map();
  for (const op of operatorsOf(snap)) {
    const id = String(op.operator_id ?? "");
    for (const e of ENGINES) idx.set(`${id}|${e}`, liveOf(op, e));
  }
  return idx;
}

/** 会话是否运行中：以它的 id 是否在对应引擎 live_sessions.sessions 里为准。unknown = 引擎不可用或账号未采集。 */
export function sessionLive(
  idx: LiveIndex,
  operatorId: string | null,
  engine: EngineKey | null,
  sessionId: string
): "running" | "idle" | "unknown" {
  if (!operatorId || !engine) return "unknown";
  const ls = idx.get(`${operatorId}|${engine}`);
  if (!ls || !ls.available) return "unknown";
  return ls.ids.has(sessionId) ? "running" : "idle";
}

export type Metrics = {
  cpu: number | null;
  mem: number | null;
  memUsed: number | null;
  memTotal: number | null;
  disk: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  sessions: number | null;
  processes: number | null;
  users: number | null;
  collectedAt: Date | null;
  stale: boolean;
  error: string | null;
};

/** 任一引擎计数不可用时整体返回 null（不把不可用按 0 相加）。 */
function sumEngineCounts(ops: AdminData[], pick: (op: AdminData, e: EngineKey) => number | null): number | null {
  let total: number | null = null;
  for (const op of ops) {
    for (const e of ENGINES) {
      const v = pick(op, e);
      if (v == null) return null;
      total = (total ?? 0) + v;
    }
  }
  return total;
}

/** 从节点记录 + 心跳快照读出页面要的数。快照缺失或某项 available=false 时对应数为 null。 */
export function readMetrics(node: ControlPlaneNode, snap: Snap | undefined, now: Date): Metrics {
  const d: AdminData = snap?.data ?? {};
  const sys = (d.system ?? {}) as AdminData;
  const cpuOk = sys.cpu?.available !== false;
  const memOk = sys.memory?.available !== false;
  const diskOk = sys.disk?.available !== false;
  const memUsed = memOk ? num(sys.memory?.used_bytes) : null;
  const memTotal = memOk ? num(sys.memory?.total_bytes) : null;
  const diskUsed = diskOk ? num(sys.disk?.used_bytes) : null;
  const diskTotal = diskOk ? num(sys.disk?.total_bytes) : null;
  const ratio = (u: number | null, t: number | null) => (u != null && t ? (u / t) * 100 : null);
  const collectedAt = parseTime(d.cached_at ?? null);
  const stale =
    d.stale === true || (collectedAt != null && now.getTime() - collectedAt.getTime() > SNAPSHOT_STALE_MS);
  const hasData = !!snap?.data;
  const ops = operatorsOf(snap);
  return {
    cpu: cpuOk ? num(sys.cpu?.usage_percent) : null,
    mem: ratio(memUsed, memTotal),
    memUsed,
    memTotal,
    disk: ratio(diskUsed, diskTotal),
    diskUsed,
    diskTotal,
    sessions: hasData ? sumEngineCounts(ops, (op, e) => liveOf(op, e).count) : null,
    processes: hasData ? sumEngineCounts(ops, (op, e) => num(((op[e] ?? {}) as AdminData).process_count)) : null,
    users: hasData ? ops.length : num(node.users_count),
    collectedAt,
    stale,
    error: snap?.error || null,
  };
}

/** 求和：全部未知时返回 null。 */
export function sumOf(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

/** 节点状态（spec 6.6）。 */
export function nodeStatusInfo(status: string | null | undefined): { text: string; tone: Tone } {
  switch (status) {
    case "online":
    case "healthy":
    case "ready":
      return { text: "在线", tone: "ok" };
    case "degraded":
      return { text: "状态异常", tone: "warn" };
    case "offline":
      return { text: "离线", tone: "bad" };
    case "disabled":
      return { text: "已停用", tone: "off" };
    default:
      return { text: enumLabel(status), tone: "off" };
  }
}

/** 在线优先的排序秩。 */
export function statusRank(status: string | null | undefined): number {
  if (status === "online" || status === "healthy" || status === "ready") return 0;
  if (status === "degraded") return 1;
  if (status === "offline") return 2;
  return 3;
}

/** 字节：1024 进制；GB 及以上且小于 10 保留一位小数，其余取整；无法解析「不可用」。 */
export function fmtBytes(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return "不可用";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let x = v;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  const text = i >= 3 && x < 10 ? x.toFixed(1) : String(Math.round(x));
  return `${text} ${units[i]}`;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** 时:分:秒，用于「更新时间」。 */
export function hhmmss(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 引擎版本是否落后于最新版本（版本未知不算可更新）。 */
export function hasUpdate(version: string | null | undefined, latest: string | null | undefined): boolean {
  return !!version && !!latest && version !== latest;
}

/** 设置接口里 engines.<引擎>：认证模式、就绪、订阅、账号池。 */
export function engineState(settings: AdminData | undefined, e: EngineKey): AdminData | undefined {
  const v = settings?.engines?.[e];
  return v && typeof v === "object" ? (v as AdminData) : undefined;
}

export function subOf(state: AdminData | undefined): AdminData {
  return (state?.subscription ?? {}) as AdminData;
}

/** 引擎认证摘要（spec 7.6）。state 为空即「无设置数据」→ 未知。 */
export function authSummary(state: AdminData | undefined) {
  if (!state) return { known: false, ready: false, abnormal: false, mode: "未知", error: null as string | null };
  const ready = state.status === "ready" || state.ready === true;
  return {
    known: true,
    ready,
    abnormal: !ready,
    mode: enumLabel(state.mode, "未知"),
    error: typeof state.error === "string" && state.error ? state.error : null,
  };
}

/** 凭据行文字（spec 7.6）。 */
export function credentialText(state: AdminData): string {
  const configured = !!subOf(state).configured;
  const gateway = state.mode === "gateway";
  if (configured) return gateway ? "已同步，当前未使用（网关模式）" : "已配置";
  return gateway ? "网关凭据就绪" : "未配置";
}

/** 宿主登录目录挂载状态（spec 7.6）。 */
export function hostStoreText(state: AdminData): string {
  const hs = subOf(state).host_store as AdminData | undefined;
  if (!hs?.mounted) return "未挂载";
  return hs.writable ? "已挂载，可写" : "已挂载，不可写";
}
