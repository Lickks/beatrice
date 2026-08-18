import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconChevron, IconPause, IconPlay, IconRefresh } from "../icons";

type Data = Record<string, any>;
type SortKey = "name" | "cpu" | "memory" | "processes" | "sessions" | "disk" | "daemon" | "activity";
type UserResource = {
  id: string;
  name: string;
  displayName: string;
  cpu: number | null;
  memoryBytes: number | null;
  memoryPercent: number | null;
  processes: number | null;
  sessionsCount: number | null;
  diskUsed: number | null;
  diskLimit: number | null;
  diskPercent: number | null;
  daemon: string | null;
  lastActivity: string | null;
  sessions: Data[];
  workspaces: Data[];
};

const POLL_MS = 2000;

function obj(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Data) : {};
}

function get(root: Data, paths: string[]): unknown {
  for (const path of paths) {
    let value: unknown = root;
    for (const part of path.split(".")) value = obj(value)[part];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function num(root: Data, paths: string[]): number | null {
  const value = get(root, paths);
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(root: Data, paths: string[]): string | null {
  const value = get(root, paths);
  return typeof value === "string" && value.trim() ? value : null;
}

function list(root: Data, paths: string[]): Data[] {
  const value = get(root, paths);
  return Array.isArray(value) ? value.map(obj) : [];
}

function fmtPercent(value: number | null) {
  return value === null ? "不可用" : `${value.toFixed(value >= 10 ? 0 : 1)}%`;
}

function fmtBytes(value: number | null) {
  if (value === null) return "不可用";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Math.max(0, value);
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit > 1 && size < 10 ? 1 : 0)} ${units[unit]}`;
}

function fmtCount(value: number | null) {
  return value === null ? "不可用" : value.toLocaleString("zh-CN");
}

function fmtTime(value: string | null) {
  if (!value) return "不可用";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function daemonTone(value: string | null) {
  const status = (value || "").toLowerCase();
  if (["running", "ready", "active", "healthy", "online"].some((item) => status.includes(item))) return "ok";
  if (["starting", "idle", "degraded", "unknown"].some((item) => status.includes(item))) return "warn";
  if (["stopped", "failed", "error", "offline"].some((item) => status.includes(item))) return "danger";
  return "neutral";
}

function daemonLabel(value: string | null) {
  if (!value) return "不可用";
  const labels: Record<string, string> = {
    active: "运行中", running: "运行中", ready: "就绪", idle: "空闲", starting: "启动中",
    stopped: "已停止", failed: "异常", offline: "离线", degraded: "降级",
  };
  return labels[value.toLowerCase()] || value;
}

function normalizeUser(raw: Data, index: number): UserResource {
  const sessions = list(raw, ["claude.live_sessions.sessions"]);
  const workspaces = list(raw, ["disk.workspaces"]);
  const name = text(raw, ["name"]) || `用户 ${index + 1}`;
  return {
    id: String(get(raw, ["operator_id", "name"]) ?? index),
    name,
    displayName: text(raw, ["display_name"]) || name,
    cpu: num(raw, ["claude.cpu_percent"]),
    memoryBytes: num(raw, ["claude.rss_bytes"]),
    memoryPercent: null,
    processes: num(raw, ["claude.process_count"]),
    sessionsCount: num(raw, ["claude.live_sessions.count"]),
    diskUsed: num(raw, ["disk.total_usage_bytes"]),
    diskLimit: num(raw, ["disk.quota_bytes"]),
    diskPercent: num(raw, ["disk.quota_used_percent"]),
    daemon: get(raw, ["claude.daemon_pid"]) != null ? "running" : "stopped",
    lastActivity: text(raw, ["last_activity_at"]),
    sessions,
    workspaces,
  };
}

function SessionDetails({ rows }: { rows: Data[] }) {
  return (
    <section className="resource-detail-section">
      <h4>Claude Sessions</h4>
      {rows.length ? (
        <div className="resource-detail-list">
          {rows.map((item, index) => {
            const sessionId = text(item, ["sessionId"]) || `Session ${index + 1}`;
            const model = text(item, ["model"]);
            const cwd = text(item, ["cwd"]);
            const activity = text(item, ["lastEventAt", "startedAt"]);
            return (
              <div className="resource-detail-item" key={sessionId}>
                <strong>{sessionId}</strong>
                <span>{[model, cwd, activity && fmtTime(activity)].filter(Boolean).join(" · ") || "无更多信息"}</span>
              </div>
            );
          })}
        </div>
      ) : <div className="resource-detail-empty">当前没有活跃 Session</div>}
    </section>
  );
}

function WorkspaceDetails({ rows }: { rows: Data[] }) {
  return (
    <section className="resource-detail-section resource-workspaces">
      <h4>工作区磁盘占用</h4>
      {rows.length ? (
        <div className="table-wrap resource-workspace-table-wrap">
          <table className="resource-workspace-table">
            <thead><tr><th>工作区</th><th>路径</th><th>磁盘占用</th></tr></thead>
            <tbody>
              {rows.map((item, index) => {
                const name = text(item, ["name"]) || `工作区 ${index + 1}`;
                const path = text(item, ["path"]) || "不可用";
                const usage = num(item, ["usage_bytes"]);
                return (
                  <tr key={String(get(item, ["id", "path", "name"]) ?? index)}>
                    <td><strong>{name}</strong></td>
                    <td className="resource-workspace-path" title={path}>{path}</td>
                    <td>{fmtBytes(usage)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <div className="resource-detail-empty">当前没有工作区</div>}
    </section>
  );
}

export default function ResourcesPage() {
  const { token } = useAuth();
  const [snapshot, setSnapshot] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [paused, setPaused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ key: SortKey; direction: "asc" | "desc" }>({ key: "cpu", direction: "desc" });
  const inFlight = useRef(false);
  const timer = useRef<number | null>(null);

  const load = useCallback(async (refresh = false) => {
    if (!token || inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      setSnapshot(obj(await rpc<Data>(token, "admin_resource_snapshot", refresh ? { refresh: true } : {})));
      setLastUpdated(new Date());
      setError("");
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    const clear = () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
    const schedule = () => {
      clear();
      if (paused || document.hidden) return;
      timer.current = window.setTimeout(async () => {
        await load();
        schedule();
      }, POLL_MS);
    };
    const onVisibility = () => {
      const visible = !document.hidden;
      setPageVisible(visible);
      if (!visible) clear();
      else void load().finally(schedule);
    };
    if (!paused && !document.hidden) void load().finally(schedule);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clear();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load, paused]);

  const root = snapshot || {};
  const system = obj(get(root, ["server", "system", "host"]));
  const claude = obj(get(root, ["claude", "runtime", "claude_runtime"]));
  const source = { ...root, system, claude };
  const cpu = num(source, ["system.cpu.usage_percent", "system.cpu_percent", "cpu_percent", "cpu.percent"]);
  const memoryUsed = num(source, ["system.memory.used_bytes", "system.memory_used_bytes", "memory_used_bytes", "memory.used_bytes"]);
  const memoryTotal = num(source, ["system.memory.total_bytes", "system.memory_total_bytes", "memory_total_bytes", "memory.total_bytes"]);
  const memoryPercent = num(source, ["system.memory.usage_percent", "system.memory_percent", "memory_percent", "memory.percent"])
    ?? (memoryUsed !== null && memoryTotal ? memoryUsed / memoryTotal * 100 : null);
  const diskUsed = num(source, ["system.disk.used_bytes", "system.disk_used_bytes", "disk_used_bytes", "disk.used_bytes"]);
  const diskTotal = num(source, ["system.disk.total_bytes", "system.disk_total_bytes", "disk_total_bytes", "disk.total_bytes"]);
  const diskPercent = num(source, ["system.disk.usage_percent", "system.disk_percent", "disk_percent", "disk.percent"])
    ?? (diskUsed !== null && diskTotal ? diskUsed / diskTotal * 100 : null);
  const collectedAt = text(root, ["cached_at", "collected_at", "generated_at", "timestamp"]);
  const degraded = get(root, ["degraded", "collection_errors", "warnings"]);
  const rawUsers = list(root, ["users", "operators", "per_operator", "claude.users"]);
  const normalizedUsers = rawUsers.map(normalizeUser);
  const collectionDegraded = (Array.isArray(degraded) ? degraded.length > 0 : Boolean(degraded))
    || ["system.cpu.available", "system.memory.available", "system.disk.available"].some((path) => get(source, [path]) === false)
    || rawUsers.some((row) => get(row, ["claude.live_sessions.available"]) === false);
  const activeUsers = num(source, ["claude.active_users", "active_users", "claude_users"])
    ?? normalizedUsers.filter((row) => (row.sessionsCount || 0) > 0 || row.daemon === "running").length;
  const activeSessions = num(source, ["claude.active_sessions", "active_sessions", "claude_sessions"])
    ?? normalizedUsers.reduce((total, row) => total + (row.sessionsCount || 0), 0);
  const processCount = num(source, ["claude.processes", "claude.process_count", "claude_processes", "process_count"])
    ?? normalizedUsers.reduce((total, row) => total + (row.processes || 0), 0);

  const rows = useMemo(() => {
    const value = (row: UserResource): string | number => {
      if (sort.key === "name") return row.displayName.toLocaleLowerCase();
      if (sort.key === "memory") return row.memoryBytes ?? row.memoryPercent ?? -1;
      if (sort.key === "disk") return row.diskUsed ?? row.diskPercent ?? -1;
      if (sort.key === "daemon") return row.daemon || "";
      if (sort.key === "activity") return row.lastActivity ? new Date(row.lastActivity).getTime() || 0 : 0;
      if (sort.key === "cpu") return row.cpu ?? -1;
      if (sort.key === "processes") return row.processes ?? -1;
      return row.sessionsCount ?? row.sessions.length ?? -1;
    };
    return normalizedUsers.sort((a, b) => {
      const av = value(a);
      const bv = value(b);
      const compared = typeof av === "string" ? av.localeCompare(String(bv), "zh-CN") : Number(av) - Number(bv);
      return sort.direction === "asc" ? compared : -compared;
    });
  }, [normalizedUsers, sort]);

  const changeSort = (key: SortKey) => setSort((current) => ({
    key,
    direction: current.key === key && current.direction === "desc" ? "asc" : "desc",
  }));
  const sortButton = (label: string, key: SortKey) => (
    <button className="resource-sort" onClick={() => changeSort(key)} aria-label={`按${label}排序`}>
      {label}<span aria-hidden="true">{sort.key === key ? (sort.direction === "asc" ? "↑" : "↓") : ""}</span>
    </button>
  );
  const metrics: Array<[string, string, number | null]> = [
    ["服务器 CPU", fmtPercent(cpu), cpu],
    ["服务器内存", memoryUsed !== null && memoryTotal !== null ? `${fmtBytes(memoryUsed)} / ${fmtBytes(memoryTotal)}` : fmtPercent(memoryPercent), memoryPercent],
    ["服务器磁盘", diskUsed !== null && diskTotal !== null ? `${fmtBytes(diskUsed)} / ${fmtBytes(diskTotal)}` : fmtPercent(diskPercent), diskPercent],
    ["Claude 活跃用户", fmtCount(activeUsers), null],
    ["Claude 活跃会话", fmtCount(activeSessions), null],
    ["Claude 进程", fmtCount(processCount), null],
  ];

  return (
    <div>
      <div className="page-head resource-page-head">
        <div>
          <h1 className="page-title">资源</h1>
          <p className="page-desc">服务器与 Claude 运行时资源快照，自动每 2 秒更新。</p>
        </div>
        <div className="resource-toolbar">
          <span className="resource-update-state">
            {paused ? "已暂停" : !pageVisible ? "页面不可见，已停止" : loading ? "更新中" : "自动更新"}
            {lastUpdated ? ` · ${lastUpdated.toLocaleTimeString("zh-CN", { hour12: false })}` : ""}
          </span>
          <button className="icon-btn" title={paused ? "继续自动更新" : "暂停自动更新"} aria-label={paused ? "继续自动更新" : "暂停自动更新"} onClick={() => setPaused((value) => !value)}>
            {paused ? <IconPlay /> : <IconPause />}
          </button>
          <button className="icon-btn" title="立即刷新" aria-label="立即刷新" onClick={() => void load(true)} disabled={loading}><IconRefresh /></button>
        </div>
      </div>

      {error && <p className="err">资源快照更新失败：{error}</p>}
      {collectionDegraded && <p className="resource-warning">部分资源采集已降级，未取得的数据会显示为“不可用”。</p>}

      <div className="resource-metrics">
        {metrics.map(([label, value, percent]) => (
          <div className="resource-metric" key={label}>
            <div className="resource-metric-head"><span>{label}</span><strong>{value}</strong></div>
            {percent !== null && <div className="resource-meter"><span style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} /></div>}
          </div>
        ))}
      </div>

      <div className="resource-section-head">
        <div><h2>按用户</h2><span>{rows.length} 个用户{collectedAt ? ` · 快照 ${fmtTime(collectedAt)}` : ""}</span></div>
      </div>
      <div className="table-wrap resource-table-wrap">
        <table className="resource-table">
          <thead><tr>
            <th>{sortButton("用户", "name")}</th><th>{sortButton("CPU", "cpu")}</th><th>{sortButton("内存", "memory")}</th>
            <th>{sortButton("进程", "processes")}</th><th>{sortButton("会话", "sessions")}</th><th>{sortButton("磁盘 / 配额", "disk")}</th>
            <th>{sortButton("daemon", "daemon")}</th><th>{sortButton("最近活动", "activity")}</th>
          </tr></thead>
          <tbody>
            {rows.map((row) => {
              const open = expanded.has(row.id);
              const diskText = row.diskUsed === null ? fmtPercent(row.diskPercent) : `${fmtBytes(row.diskUsed)}${row.diskLimit !== null && row.diskLimit > 0 ? ` / ${fmtBytes(row.diskLimit)}` : " / 不限"}`;
              return [
                <tr key={row.id} className={open ? "resource-row-open" : undefined}>
                  <td><strong>{row.displayName}</strong>{row.displayName !== row.name && <span className="resource-sub">{row.name}</span>}</td>
                  <td>{fmtPercent(row.cpu)}</td>
                  <td>{row.memoryBytes !== null ? fmtBytes(row.memoryBytes) : fmtPercent(row.memoryPercent)}</td>
                  <td>{fmtCount(row.processes)}</td>
                  <td>{fmtCount(row.sessionsCount ?? (row.sessions.length || null))}</td>
                  <td>
                    <div>{diskText}</div>
                    <button
                      className="resource-workspace-toggle"
                      aria-expanded={open}
                      onClick={() => setExpanded((current) => {
                        const next = new Set(current);
                        if (next.has(row.id)) next.delete(row.id);
                        else next.add(row.id);
                        return next;
                      })}
                    >
                      {open ? "收起明细" : `查看 ${row.workspaces.length} 个工作区`}
                      <IconChevron className={open ? "open" : undefined} />
                    </button>
                  </td>
                  <td><span className={`badge ${daemonTone(row.daemon)}`}>{daemonLabel(row.daemon)}</span></td><td>{fmtTime(row.lastActivity)}</td>
                </tr>,
                open && <tr className="resource-detail-row" key={`${row.id}-detail`}><td colSpan={8}><div className="resource-details"><WorkspaceDetails rows={row.workspaces} /><SessionDetails rows={row.sessions} /></div></td></tr>,
              ];
            })}
            {!rows.length && <tr><td colSpan={8}><div className="empty">{snapshot ? "快照中暂无用户资源数据" : "正在加载资源快照…"}</div></td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
