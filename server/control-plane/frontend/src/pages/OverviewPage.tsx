/**
 * 概览：最上面是「平台健康」大卡（节点在线环、账号活跃分段条、待处理事项胶囊、在线节点平均资源），下面 4 张指标卡、节点健康表和消耗排行卡。没有任何写操作。
 *
 * 每个数据块独立加载、独立失败：一块读不到只在那一块里显示原因，不连累别的块。
 * 时间范围只影响 Token 相关的块（Token 总量与迷你趋势、消耗排行、模型占比）。
 * 只用只读 RPC：admin_node_list / admin_operator_list / admin_team_space_list / admin_usage_overview / admin_node_runtime_snapshot（不带 refresh）
 * / admin_node_registration_list / admin_compliance_overview。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getNodeRuntimeSnapshot, listNodeRegistrations, listNodes, listOperators, listTeamSpaces, listTokenQuotas, rpc, type ControlPlaneNode, type TokenQuotaRow } from "../api";
import { useAuth } from "../auth";
import { list, normalizeUser } from "../components/nodeResources";
import { EmptyState, Meter, PageBody, PageHeader, RelTime, Ring, SegBar, Section, Segmented, Stat, Stats, StatusDot, usePersistedState, type Tone } from "../components/ui";
import { IconLayers, IconRefresh, IconSpark, IconUsage, IconUsers } from "../icons";
import "../styles/insights.css";
import { DataGrid, type Col } from "./insights/DataGrid";
import { addDaysISO, engineLabel, errText, fmt, fmtCost, fmtExact, fmtParts, todayISO } from "./insights/format";
import { type DailyRow } from "./insights/parts";
import { cacheRate, Delta, IcoAlert, IcoBolt, InsightCard, pctChange, prevWindow, TrendPanel, usageInsights, type Insight } from "./insights/trend";

// UsagePage 曾经导出这些，保持从概览入口也能拿到。
export { addDaysISO, fmt, fmtExact, fmtParts, todayISO } from "./insights/format";

type Block<T> = { data: T | null; err: string; loading: boolean; at: number };

/** 独立数据块：依赖或 tick 变化就重取；失败只记 err（保留上次成功的数据），不抛。 */
function useBlock<T>(load: () => Promise<T>, deps: unknown[], tick: number): Block<T> {
  const [state, setState] = useState<Block<T>>({ data: null, err: "", loading: true, at: 0 });
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    load().then(
      (data) => alive && setState({ data, err: "", loading: false, at: Date.now() }),
      (e) => alive && setState((s) => ({ ...s, err: errText(e), loading: false })),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return state;
}

type UsageData = {
  start_date?: string;
  end_date?: string;
  granularity?: "day" | "hour";
  totals?: {
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
    total_cost_usd?: number;
    turns?: number;
    sessions?: number;
    operators?: number;
  };
  daily?: DailyRow[];
  models?: { engine: string; model: string; total_tokens: number }[];
  per_operator?: { operator: string; operator_id?: string; total_tokens: number; total_cost_usd?: number; turns?: number }[];
};

/** 额度水位：按 5 小时额度用掉的比例分 10 档，看有多少账号挤在高位。 */
function QuotaLevels({ rows }: { rows: TokenQuotaRow[] }) {
  const ratios = rows
    .filter((r) => !r.node_missing && r.token_quota_limit)
    .map((r) => (r.token_quota_used_percent != null ? r.token_quota_used_percent : (r.token_quota_used / (r.token_quota_limit || 1)) * 100));
  const buckets = Array.from({ length: 10 }, (_, i) => ratios.filter((v) => Math.min(9, Math.floor(Math.max(0, v) / 10)) === i).length);
  const max = Math.max(1, ...buckets);
  const high = ratios.filter((v) => v >= 80).length;
  const avg = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0;
  const unlimited = rows.filter((r) => !r.node_missing && !r.token_quota_limit).length;
  const resets = rows.map((r) => r.token_quota_resets_at).filter((v): v is number => !!v && v * 1000 > Date.now());
  const soon = resets.length ? Math.min(...resets) * 1000 - Date.now() : null;
  return (
    <div className="ql">
      <div className="ql-head">
        <div>
          <span className="ql-k">有上限的账号</span>
          <b>{ratios.length}</b>
        </div>
        <div>
          <span className="ql-k">平均已用</span>
          <b>{Math.round(avg)}%</b>
        </div>
        <div>
          <span className="ql-k">80% 以上</span>
          <b className={high ? "warn" : ""}>{high}</b>
        </div>
      </div>
      {ratios.length < 6 ? (
        <ul className="ql-list">
          {rows
            .filter((r) => !r.node_missing && r.token_quota_limit)
            .map((r) => ({ r, v: r.token_quota_used_percent != null ? r.token_quota_used_percent : (r.token_quota_used / (r.token_quota_limit || 1)) * 100 }))
            .sort((a, b) => b.v - a.v)
            .map(({ r, v }) => (
              <li key={r.user_id}>
                <span className="ql-name">{r.username}</span>
                <Meter value={v} fill warnAt={79} badAt={99} />
              </li>
            ))}
          {!ratios.length && <li className="faint">没有设了上限的账号</li>}
        </ul>
      ) : (<>
      <div className="ql-bars" role="img" aria-label="额度使用分布">
        {buckets.map((c, i) => (
          <span key={i} className={`ql-bar ${i >= 9 ? "bad" : i >= 7 ? "warn" : "ok"}${c ? "" : " empty"}`} title={`已用 ${i * 10}%–${i * 10 + 10}%：${c} 个账号`}>
            <i style={{ height: c ? `${Math.max(12, (c / max) * 100)}%` : "18%" }} />
            {c > 0 && <em>{c}</em>}
          </span>
        ))}
      </div>
      <div className="ql-axis"><span>0%</span><span>50%</span><span>100%</span></div>
      </>)}
      <p className="ql-note">{soon !== null ? `最早一档 ${soon >= 3600000 ? `${Math.floor(soon / 3600000)} 小时 ` : ""}${Math.max(1, Math.round((soon % 3600000) / 60000))} 分钟后重置` : "当前没有正在计时的额度窗口"}{unlimited ? `；另有 ${unlimited} 个账号不限额` : ""}</p>
    </div>
  );
}

type SessionData = { claude: number; codex: number; codexKnown: boolean; failed: number; byNode: Record<string, number | null> };

const RANGES = [
  { value: "1", label: "今天" },
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
];
const RANGE_QUERY: Record<string, string> = { "1": "today", "7": "7", "30": "30" };

const nodeTone = (s: string): Tone => (s === "online" ? "ok" : s === "offline" ? "bad" : "off");
const nodeLabel = (s: string) => (s === "online" ? "在线" : s === "offline" ? "离线" : s === "disabled" ? "已停用" : s);

/** 块没数据时的占位：读取失败显示原因，否则加载中。 */
function blockState<T>(b: Block<T>) {
  return b.data ? null : b.err ? <EmptyState>读取失败：{b.err}</EmptyState> : <EmptyState loading />;
}

type Attention = { key: string; tone: Tone; text: string; to: string; action: string };
const DISK_WARN = 75;
const DISK_BAD = 90;
const MEM_BAD = 90;

const pctOf = (v?: number | null) => (v === null || v === undefined ? null : v);
function ResMeter({ v }: { v?: number | null }) {
  const p = pctOf(v);
  return p === null ? <span className="faint">—</span> : <Meter value={p} fill />;
}

export default function OverviewPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const t = token || "";
  const [days, setDays] = usePersistedState("overview.days", "7");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    // 页面可见时每分钟自动刷新一次
    const auto = window.setInterval(() => {
      if (!document.hidden) setTick((x) => x + 1);
    }, 60000);
    return () => window.clearInterval(auto);
  }, []);

  const n = Number(days) || 7;
  const start = addDaysISO(todayISO(), -(n - 1));
  const end = todayISO();
  const rangeLabel = RANGES.find((r) => r.value === days)?.label || "";

  const nodes = useBlock(() => listNodes(t), [t], tick);
  const operators = useBlock(() => listOperators(t), [t], tick);
  const teams = useBlock(() => listTeamSpaces(t), [t], tick);
  const usage = useBlock(() => rpc<UsageData>(t, "admin_usage_overview", { days: n, start_date: start, end_date: end }), [t, n], tick);
  const pw = prevWindow(start, end);
  const prevUsage = useBlock(() => rpc<UsageData>(t, "admin_usage_overview", { days: pw.days, start_date: pw.start, end_date: pw.end }), [t, n], tick);
  const quotas = useBlock(() => listTokenQuotas(t), [t], tick);
  // 运行中会话：只读各在线节点的心跳快照（不传 refresh，零节点 probe）。
  const sessions = useBlock<SessionData>(
    async () => {
      const online = (await listNodes(t)).filter((x) => x.status === "online");
      const snaps = await Promise.allSettled(online.map((x) => getNodeRuntimeSnapshot(t, x.id)));
      const out: SessionData = { claude: 0, codex: 0, codexKnown: false, failed: 0, byNode: {} };
      snaps.forEach((s, idx) => {
        const id = online[idx].id;
        if (s.status !== "fulfilled") {
          out.failed += 1;
          out.byNode[id] = null;
          return;
        }
        let count = 0;
        for (const [i, raw] of list(s.value, "operators").entries()) {
          for (const e of normalizeUser(raw, i).engines) {
            if (e.key !== "claude" && e.key !== "codex") continue;
            if (e.key === "codex" && e.sessionsAvailable) out.codexKnown = true;
            out[e.key] += e.sessionCount ?? 0;
            count += e.sessionCount ?? 0;
          }
        }
        out.byNode[id] = count;
      });
      return out;
    },
    [t],
    tick,
  );

  const registrations = useBlock(() => listNodeRegistrations(t), [t], tick);
  const compliance = useBlock(
    () => rpc<{ per_operator?: { recent_hits: number }[] }>(t, "admin_compliance_overview", { days: 7 }).then((d) => (d.per_operator || []).reduce((a, r) => a + (r.recent_hits || 0), 0)),
    [t],
    tick,
  );

  const blocks = [nodes, operators, teams, usage, sessions, registrations, compliance];
  const lastAt = Math.max(0, ...blocks.map((b) => b.at));
  const refresh = useCallback(() => setTick((x) => x + 1), []);

  const nodeList = nodes.data || [];
  const onlineCount = nodeList.filter((x) => x.status === "online").length;
  const offlineCount = nodeList.filter((x) => x.status === "offline").length;
  // 数字员工的启停以团队侧为准：users 行没停，但团队里归档了的不算活跃；档案已随空间删除的也不算。
  const activeHumans = (operators.data || []).filter((x) => x.kind !== "ai" && x.active).length;
  const activeAi = (operators.data || []).filter((x) => x.kind === "ai" && x.active && x.employee?.state === "active").length;
  const spaceList = teams.data || [];
  const spaceTotals = {
    employees: spaceList.reduce((a, s) => a + s.employee_count, 0),
    runs: spaceList.reduce((a, s) => a + s.runs_7d, 0),
    failed: spaceList.reduce((a, s) => a + s.failed_runs_7d, 0),
    risky: spaceList.filter((s) => s.no_active_owner || s.stuck_employee_count > 0).length,
  };
  // 待处理：只列要管理员动手的事；严重的排前面。读不到的块单独列一条，免得「一切正常」是假的。
  const attention = useMemo(() => {
    const out: Attention[] = [];
    const pending = registrations.data?.length || 0;
    if (pending) out.push({ key: "reg", tone: "warn", text: `${pending} 个节点等待批准接入`, to: "/nodes", action: "去批准" });
    for (const nd of nodes.data || []) {
      const to = `/nodes/${encodeURIComponent(nd.id)}`;
      if (nd.status === "offline") out.push({ key: `off:${nd.id}`, tone: "bad", text: `${nd.name} 离线`, to, action: "查看" });
      const disk = nd.resource?.disk_percent;
      if (disk != null && disk > DISK_WARN)
        out.push({ key: `disk:${nd.id}`, tone: disk > DISK_BAD ? "bad" : "warn", text: `${nd.name} 磁盘已用 ${Math.round(disk)}%`, to, action: "查看" });
      const mem = nd.resource?.memory_percent;
      if (mem != null && mem > MEM_BAD) out.push({ key: `mem:${nd.id}`, tone: "bad", text: `${nd.name} 内存已用 ${Math.round(mem)}%`, to, action: "查看" });
    }
    if (sessions.data?.failed) out.push({ key: "snap", tone: "warn", text: `${sessions.data.failed} 台在线节点读不到运行状态`, to: "/nodes", action: "查看" });
    const failed = (teams.data || []).reduce((a, s) => a + s.failed_runs_7d, 0);
    if (failed) out.push({ key: "runs", tone: "bad", text: `近 7 天团队任务运行失败 ${failed} 次`, to: "/teams", action: "查看" });
    const risky = (teams.data || []).filter((s) => s.no_active_owner || s.stuck_employee_count > 0).length;
    if (risky) out.push({ key: "risky", tone: "warn", text: `${risky} 个团队空间没有在职负责人或有卡住的数字员工`, to: "/teams", action: "查看" });
    if (compliance.data) out.push({ key: "comp", tone: "warn", text: `近 7 天合规规则命中 ${compliance.data} 次`, to: "/compliance", action: "去审查" });
    const unread = [
      [nodes, "节点"],
      [teams, "团队空间"],
      [registrations, "节点注册"],
      [compliance, "合规审查"],
    ] as const;
    for (const [b, name] of unread) if (!b.data && b.err) out.push({ key: `err:${name}`, tone: "off", text: `${name}读取失败：${b.err}`, to: "", action: "" });
    const rank: Record<Tone, number> = { bad: 0, warn: 1, info: 2, off: 3, ok: 4 };
    return out.sort((a, b) => rank[a.tone] - rank[b.tone]);
  }, [registrations, nodes, sessions, teams, compliance]);
  const attentionLoading = [registrations, nodes, teams, compliance].some((b) => b.loading && !b.data && !b.err);
  const [focus, setFocus] = useState<string | null>(null);
  const [rankTab, setRankTab] = usePersistedState<"account" | "model">("overview.rank", "account");

  const usageTo = (tab: string) => `/usage?range=${RANGE_QUERY[days] || "7"}&tab=${tab}`;
  const opIndex = useMemo(() => new Map((operators.data || []).flatMap((o) => [[o.id, o], [o.username, o]] as const)), [operators.data]);
  const insights = useMemo(() => {
    const out: Insight[] = [];
    if (spaceTotals.runs > 0) {
      const rate = ((spaceTotals.runs - spaceTotals.failed) / spaceTotals.runs) * 100;
      if (spaceTotals.failed)
        out.push({ key: "runs", tone: rate < 90 ? "bad" : rate < 97 ? "warn" : "info", icon: <IcoAlert />, title: <>团队任务成功率 <b>{rate.toFixed(rate >= 99 ? 1 : 0)}%</b></>, detail: `近 7 天 ${spaceTotals.runs} 次运行里失败 ${spaceTotals.failed} 次`, to: "/teams" });
    }
    const high = (quotas.data?.operators || []).filter((r) => !r.node_missing && (r.token_quota_used_percent ?? 0) >= 80);
    if (high.length) out.push({ key: "quota", tone: "warn", icon: <IcoBolt />, title: `${high.length} 个账号的 5 小时额度用到 80% 以上`, detail: high.slice(0, 3).map((r) => r.username).join("、"), to: "/quotas" });
    out.push(
      ...usageInsights(usage.data, prevUsage.data, {
        nameOf: (u) => u,
        isAi: (r) => {
          const o = opIndex.get(r.operator_id || r.operator);
          return o ? o.kind === "ai" : undefined;
        },
        usageTo: (tab) => usageTo(tab),
      }),
    );
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usage.data, prevUsage.data, quotas.data, opIndex, spaceTotals.runs, spaceTotals.failed, days]);

  const cur = usage.data?.totals;
  const old = prevUsage.data?.totals;
  const perTurn = (x?: UsageData["totals"]) => (x?.turns ? (x.total_tokens || 0) / x.turns : null);
  const costTurn = (x?: UsageData["totals"]) => (x?.turns ? (x.total_cost_usd || 0) / x.turns : null);
  const outShare = (x?: UsageData["totals"]) => (x?.total_tokens ? ((x.output_tokens || 0) / x.total_tokens) * 100 : null);
  const perHead = (x?: UsageData["totals"]) => (x?.operators ? (x.total_tokens || 0) / x.operators : null);
  const ch = (a: number | null, b: number | null) => (a === null || b === null ? null : pctChange(a, b));
  const pt = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);
  const allAccounts = (operators.data || []).length;
  const noPrev = "上一周期没有数据";
  const dl = (v: number | null, o: { pt?: boolean; invert?: boolean } = {}) => (v === null ? noPrev : <Delta pt={o.pt} invert={o.invert} value={v} />);
  const quality: { k: string; l: string; v: string; sub?: React.ReactNode; tone?: Tone; g: "eff" | "scale" }[] = [
    {
      g: "eff",
      k: "runs",
      l: "团队任务成功率 · 7 天",
      v: spaceTotals.runs ? `${(((spaceTotals.runs - spaceTotals.failed) / spaceTotals.runs) * 100).toFixed(1)}%` : "—",
      sub: spaceTotals.runs ? `${spaceTotals.runs} 次运行，失败 ${spaceTotals.failed} · 固定看近 7 天，不比上期` : "近 7 天没有运行",
      tone: spaceTotals.failed ? (spaceTotals.failed / Math.max(1, spaceTotals.runs) > 0.1 ? "bad" : "warn") : undefined,
    },
    { g: "eff", k: "cache", l: "缓存命中率", v: cacheRate(cur) === null ? "—" : `${cacheRate(cur)!.toFixed(1)}%`, sub: dl(pt(cacheRate(cur), cacheRate(old)), { pt: true }), tone: cacheRate(cur) !== null && cacheRate(cur)! < 30 ? "warn" : undefined },
    { g: "eff", k: "cost", l: "平均每轮费用", v: costTurn(cur) === null ? "—" : fmtCost(costTurn(cur)!), sub: dl(ch(costTurn(cur), costTurn(old)), { invert: true }) },
    { g: "eff", k: "turn", l: "平均每轮 Token", v: perTurn(cur) === null ? "—" : fmt(perTurn(cur)!), sub: dl(ch(perTurn(cur), perTurn(old)), { invert: true }) },
    { g: "scale", k: "spend", l: "总费用", v: cur ? fmtCost(cur.total_cost_usd || 0) : "—", sub: dl(cur ? pctChange(cur.total_cost_usd || 0, old?.total_cost_usd) : null, { invert: true }) },
    { g: "scale", k: "sess", l: "会话数", v: cur ? fmtExact(cur.sessions || 0) : "—", sub: dl(cur ? pctChange(cur.sessions || 0, old?.sessions) : null) },
    { g: "scale", k: "users", l: "有用量的账号", v: cur ? `${cur.operators || 0}${allAccounts ? ` / ${allAccounts}` : ""}` : "—", sub: dl(cur ? pctChange(cur.operators || 0, old?.operators) : null) },
    { g: "scale", k: "head", l: "人均 Token", v: perHead(cur) === null ? "—" : fmt(perHead(cur)!), sub: dl(ch(perHead(cur), perHead(old))) },
  ];


  const tokenTotal = fmtParts(usage.data?.totals?.total_tokens || 0);

  const top = useMemo(() => [...(usage.data?.per_operator || [])].sort((a, b) => (b.total_tokens || 0) - (a.total_tokens || 0)).slice(0, 8), [usage.data]);
  const maxTop = Math.max(1, ...top.map((r) => r.total_tokens || 0));

  // 模型占比：同名模型合并（跨引擎），前 8 个 + 其他
  const modelShare = useMemo(() => {
    const byName = new Map<string, { name: string; engine: string; tokens: number }>();
    for (const m of usage.data?.models || []) {
      const cur = byName.get(m.model) || { name: m.model, engine: m.engine, tokens: 0 };
      cur.tokens += m.total_tokens || 0;
      byName.set(m.model, cur);
    }
    const rows = [...byName.values()].sort((a, b) => b.tokens - a.tokens);
    const total = rows.reduce((s, r) => s + r.tokens, 0);
    const head = rows.slice(0, 8);
    const rest = rows.slice(8).reduce((s, r) => s + r.tokens, 0);
    return { total, rows: rest > 0 ? [...head, { name: "其他", engine: "", tokens: rest }] : head };
  }, [usage.data]);

  const cols: Col<ControlPlaneNode>[] = [
    { key: "name", label: "节点", w: "0.9fr", render: (n) => <div className="name"><div className="t"><b>{n.name}</b></div></div> },
    { key: "status", label: "状态", w: "72px", render: (n) => <StatusDot tone={nodeTone(n.status)}>{nodeLabel(n.status)}</StatusDot> },
    { key: "cpu", label: "CPU", w: "1fr", render: (n) => <ResMeter v={n.resource?.cpu_percent} /> },
    { key: "mem", label: "内存", w: "1fr", render: (n) => <ResMeter v={n.resource?.memory_percent} /> },
    { key: "disk", label: "磁盘", w: "1fr", render: (n) => <ResMeter v={n.resource?.disk_percent} /> },
    { key: "users", label: "账号", w: "44px", align: "r", render: (n) => <span className="c r num">{n.users_count ?? "—"}</span> },
    {
      key: "sess",
      label: "会话",
      w: "44px",
      align: "r",
      render: (n) => {
        const v = sessions.data?.byNode[n.id];
        return <span className="c r num">{v === undefined || v === null ? "—" : v}</span>;
      },
    },
    { key: "hb", label: "心跳", w: "64px", align: "r", render: (n) => <span className="c r"><RelTime value={n.last_heartbeat_at} /></span> },
  ];

  const rankBody =
    rankTab === "account"
      ? blockState(usage) ||
        (top.length ? (
          <div className="ins-rank">
            {top.map((r) => {
              const body = (
                <>
                  <span className="n">{r.operator}</span>
                  <span className="track"><i style={{ width: `${Math.max(2, (r.total_tokens / maxTop) * 100)}%` }} /></span>
                  <span className="v" title={`${fmtExact(r.total_tokens)} Token`}>{fmt(r.total_tokens)}</span>
                </>
              );
              return r.operator_id ? (
                <Link key={r.operator} className="ins-row" to={`/operators/${encodeURIComponent(r.operator_id)}`}>
                  {body}
                </Link>
              ) : (
                <div key={r.operator} className="ins-row">{body}</div>
              );
            })}
          </div>
        ) : (
          <EmptyState>所选范围内暂无用量</EmptyState>
        ))
      : blockState(usage) ||
        (modelShare.total > 0 ? (
          <div className="ins-rank">
            {modelShare.rows.map((m) => {
              const pct = (m.tokens / modelShare.total) * 100;
              return (
                <div className="ins-row" key={m.name} title={`${fmtExact(m.tokens)} Token`}>
                  <span className="n">
                    {m.name}
                    {m.engine && <em>{engineLabel(m.engine)}</em>}
                  </span>
                  <span className="track"><i style={{ width: `${Math.max(pct, 1)}%` }} /></span>
                  <span className="v">{pct.toFixed(1)}%</span>
                </div>
              );
            })}
          </div>
        ) : (
          <EmptyState>所选范围内暂无用量</EmptyState>
        ));

  return (
    <>
      <PageHeader
        title="概览"
        desc="节点健康、账号活跃度和用量一览"
        busy={blocks.some((b) => b.loading) && lastAt > 0}
        actions={
          <>
            <Segmented value={days} onChange={setDays} options={RANGES} />
            <button type="button" className="icon-btn" title="刷新" onClick={refresh}>
              <IconRefresh />
            </button>
          </>
        }
      />
      <PageBody>
        <section className="hero card" aria-label="平台健康">
          <div className="hero-ring">
            <Ring
              size={92}
              value={nodeList.length ? (onlineCount / nodeList.length) * 100 : 0}
              tone={!nodes.data ? "off" : offlineCount ? "warn" : "ok"}
              label={
                <span className="hero-ring-l">
                  <b>{nodes.data ? onlineCount : "—"}<small>/{nodes.data ? nodeList.length : "—"}</small></b>
                  <em>节点在线</em>
                </span>
              }
            />
          </div>
          <div className="hero-main">
            <div className="hero-title">
              <h2>{attentionLoading ? "正在检查…" : attention.length ? `有 ${attention.length} 件事要处理` : "平台运行正常"}</h2>
              <span className="hero-sub">{lastAt ? `更新于 ${new Date(lastAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}` : "加载中"}</span>
            </div>
            <SegBar
              parts={[
                { key: "human", label: "活跃真人", value: activeHumans, tone: "ok" },
                { key: "ai", label: "活跃数字员工", value: activeAi, tone: "info" },
                { key: "idle", label: "停用 / 未启用", value: (operators.data || []).length - activeHumans - activeAi, tone: "off" },
              ]}
            />
            <div className="hero-chips">
              {attention.length === 0 && !attentionLoading && <span className="tag ok">一切正常，没有要处理的事</span>}
              {attention.map((a) =>
                a.to ? (
                  <Link key={a.key} className={`tag ${a.tone} link-tag`} to={a.to}>
                    {a.text}
                    <span className="tag-go">{a.action} →</span>
                  </Link>
                ) : (
                  <span key={a.key} className={`tag ${a.tone}`}>{a.text}</span>
                ),
              )}
            </div>
          </div>
          <div className="hero-side">
            {(["cpu_percent", "memory_percent", "disk_percent"] as const).map((k) => {
              const vals = nodeList.filter((x) => x.status === "online").map((x) => x.resource?.[k]).filter((v): v is number => v != null);
              const avg = vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null;
              return (
                <div className="hero-meter" key={k}>
                  <span>{k === "cpu_percent" ? "CPU" : k === "memory_percent" ? "内存" : "磁盘"}</span>
                  {avg === null ? <span className="faint">—</span> : <Meter value={avg} />}
                </div>
              );
            })}
            <span className="hero-side-note">在线节点平均</span>
          </div>
        </section>

        <Stats>
          <Stat
            icon={<IconUsers />}
            label="活跃账号"
            value={operators.data ? activeHumans + activeAi : "—"}
            sub={operators.data ? `真人 ${activeHumans} · 数字员工 ${activeAi}` : operators.err ? "读取失败" : "加载中"}
            onClick={() => navigate("/operators")}
          />
          <Stat
            icon={<IconLayers />}
            tone={spaceTotals.failed ? "bad" : spaceTotals.risky ? "warn" : undefined}
            label="团队空间"
            value={teams.data ? spaceList.length : "—"}
            sub={teams.data ? <>{spaceTotals.employees} 员工 · 7 天运行 {spaceTotals.runs}{spaceTotals.failed > 0 && <> <span className="tag bad">{spaceTotals.failed} 次失败</span></>}{!spaceTotals.failed && spaceTotals.risky > 0 && <> <span className="tag warn">{spaceTotals.risky} 个有风险</span></>}</> : teams.err ? "读取失败" : "加载中"}
            onClick={() => navigate("/teams")}
          />
          <Stat
            icon={<IconUsage />}
            label={`Token · ${rangeLabel}`}
            value={usage.data ? tokenTotal.num : "—"}
            unit={usage.data ? tokenTotal.unit : undefined}
            sub={usage.data ? <Delta value={pctChange(usage.data.totals?.total_tokens || 0, prevUsage.data?.totals?.total_tokens)} /> : usage.err ? "读取失败" : "加载中"}
            onClick={() => navigate(`/usage?range=${RANGE_QUERY[days] || "7"}`)}
          />
          <Stat
            icon={<IconSpark />}
            label="运行中会话"
            value={sessions.data ? sessions.data.claude + sessions.data.codex : "—"}
            sub={sessions.data ? `Claude ${sessions.data.claude} · Codex ${sessions.data.codexKnown ? sessions.data.codex : "不可用"}` : sessions.err ? "读取失败" : "加载中"}
            onClick={() => navigate("/nodes")}
          />
        </Stats>

        <div className="trend-split">
          <TrendPanel
            title={`用量趋势 · ${rangeLabel}`}
            desc={usage.data ? (usage.data.granularity === "hour" ? "今天每小时" : `${usage.data.start_date} 至 ${usage.data.end_date}`) : undefined}
            actions={<Link className="link" to={`/usage?range=${RANGE_QUERY[days] || "7"}`}>用量明细</Link>}
            daily={usage.data?.daily || []}
            prev={prevUsage.data?.daily || null}
            focus={focus}
            granularity={usage.data?.granularity || "day"}
            loading={!usage.data && !usage.err}
            error={!usage.data ? usage.err : undefined}
          />
          <InsightCard items={insights} focus={focus} onFocus={setFocus} loading={!usage.data && !usage.err} />
        </div>

        <div className="ov-quality">
          <Section title="使用质量" desc={`${rangeLabel}，涨跌对比上一周期${usage.data && prevUsage.data ? `（${prevUsage.data.start_date?.slice(5)} 至 ${prevUsage.data.end_date?.slice(5)}）` : ""}`} flush>
            {(["eff", "scale"] as const).map((g) => (
              <div key={g} className="qgroup">
                <span className="qgroup-l">{g === "eff" ? "效率" : "规模与成本"}</span>
                <div className="qgrid">
                  {quality.filter((q) => q.g === g).map((q) => (
                    <div key={q.k} className={`qcell${q.tone ? ` tone-${q.tone}` : ""}`}>
                      <span className="qcell-l">{q.l}</span>
                      <b className="qcell-v">{q.v}</b>
                      <span className="qcell-s">{q.sub}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </Section>
          <Section title="额度水位" desc="5 小时额度已用比例分布" actions={<Link className="link" to="/quotas">额度</Link>}>
            {blockState(quotas) || <QuotaLevels rows={quotas.data?.operators || []} />}
          </Section>
        </div>

        <div className="ov-main">
          <DataGrid
            title="节点健康"
            actions={<Link className="link" to="/nodes">全部节点</Link>}
            cols={cols}
            rows={nodeList}
            rowKey={(n) => n.id}
            rowTo={(n) => `/nodes/${encodeURIComponent(n.id)}`}
            loading={nodes.loading && !nodes.data}
            empty={nodes.err ? `读取失败：${nodes.err}` : "尚未注册 Execution Node"}
            minWidth={620}
          />
          <Section
            title={`消耗排行 · ${rangeLabel}`}
            actions={
              <>
                <Segmented
                  value={rankTab}
                  onChange={setRankTab}
                  options={[
                    { value: "account", label: "账号" },
                    { value: "model", label: "模型" },
                  ]}
                />
                <Link className="link" to={usageTo(rankTab)}>明细</Link>
              </>
            }
          >
            {rankBody}
          </Section>
        </div>
      </PageBody>
    </>
  );
}
