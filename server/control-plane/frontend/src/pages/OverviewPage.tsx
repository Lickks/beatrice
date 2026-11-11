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
import { getNodeRuntimeSnapshot, listNodeRegistrations, listNodes, listOperators, listTeamSpaces, rpc, type ControlPlaneNode } from "../api";
import { useAuth } from "../auth";
import { list, normalizeUser } from "../components/nodeResources";
import { EmptyState, Meter, PageBody, PageHeader, RelTime, Ring, SegBar, Section, Segmented, Stat, Stats, StatusDot, usePersistedState, type Tone } from "../components/ui";
import { IconLayers, IconRefresh, IconSpark, IconUsage, IconUsers } from "../icons";
import "../styles/insights.css";
import { DataGrid, type Col } from "./insights/DataGrid";
import { addDaysISO, engineLabel, errText, fmt, fmtExact, fmtParts, todayISO } from "./insights/format";
import { MiniTrend, type DailyRow } from "./insights/parts";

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
  totals?: { total_tokens?: number };
  daily?: DailyRow[];
  models?: { engine: string; model: string; total_tokens: number }[];
  per_operator?: { operator: string; operator_id?: string; total_tokens: number }[];
};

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
  const [rankTab, setRankTab] = usePersistedState<"account" | "model">("overview.rank", "account");

  const tokenTotal = fmtParts(usage.data?.totals?.total_tokens || 0);

  const top = useMemo(() => [...(usage.data?.per_operator || [])].sort((a, b) => (b.total_tokens || 0) - (a.total_tokens || 0)).slice(0, 8), [usage.data]);
  const maxTop = Math.max(1, ...top.map((r) => r.total_tokens || 0));
  const usageTo = (tab: string) => `/usage?range=${RANGE_QUERY[days] || "7"}&tab=${tab}`;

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
            sub={usage.data ? (n > 1 ? <MiniTrend daily={usage.data.daily || []} /> : fmtExact(usage.data.totals?.total_tokens || 0)) : usage.err ? "读取失败" : "加载中"}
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
