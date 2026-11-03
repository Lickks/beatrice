// 概览（spec-A 2）。唯一主角：待处理清单；唯一主动作：点一条直达处理处。
// 七个数据块各自加载、各自失败；失败时保留上一次成功的数据。页面本身没有写操作。
import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  listNodeRegistrations,
  listNodes,
  listOperators,
  listTeamSpaces,
  rpc,
  type ControlPlaneNode,
  type ControlPlaneOperator,
  type NodeRegistration,
  type TeamSpaceSummary,
} from "../../api";
import { useAuth } from "../../auth";
import { fmtPercent, hhmm } from "../../format";
import {
  BlockState,
  EmptyState,
  ErrorBar,
  Meter,
  PageHeader,
  ReadingLine,
  RelTime,
  Segmented,
  StatusMark,
  useMediaQuery,
  usePersistedState,
  usePolling,
  type ReadingItem,
} from "../../ui";
import {
  accountLabel,
  accountRank,
  buildPending,
  type ComplianceOverview,
  engineCounts,
  fmtTokens,
  isOnline,
  modelRank,
  nodeStatus,
  RANGE_LABEL,
  RANGE_PARAM,
  rangeParams,
  readSessions,
  type Range,
  type RankRow,
  type SessMap,
  type UsageOverview,
} from "./overviewModel";
import "./overview.css";

const POLL_MS = 60_000;
/** 待处理的形状：文字用墨色，只有形状染状态色。 */
const GLYPH = { bad: "■", warn: "▲", off: "○" } as const;
const NODE_LIST_LIMIT = 100;

/** 每 5 秒重算一次「N 秒前更新」。 */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

export function OverviewPage() {
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const narrow = useMediaQuery("(max-width: 999px)");
  const [days, setDays] = usePersistedState<Range>("overview.days", "7");
  const [rank, setRank] = usePersistedState<"account" | "model">("overview.rank", "account");
  const [showAllNodes, setShowAllNodes] = useState(false);
  const [inflight, setInflight] = useState(0);
  const now = useNow(5_000);

  // 包一层计数，让「刷新中…」反映所有块的在途请求（含自动刷新）。
  const track = <T,>(fn: () => Promise<T>) => () => {
    setInflight((n) => n + 1);
    return fn().finally(() => setInflight((n) => n - 1));
  };

  const nodes = usePolling(track(() => listNodes(token)), () => POLL_MS, [token]);
  const ops = usePolling(track(() => listOperators(token)), () => POLL_MS, [token]);
  const teams = usePolling(track(() => listTeamSpaces(token)), () => POLL_MS, [token]);
  const regs = usePolling(track(() => listNodeRegistrations(token)), () => POLL_MS, [token]);
  const sess = usePolling(track(() => readSessions(token)), () => POLL_MS, [token]);
  const comp = usePolling(
    track(() => rpc<ComplianceOverview>(token, "admin_compliance_overview", { days: 7 })),
    () => POLL_MS,
    [token]
  );
  const usage = usePolling(
    track(() => rpc<UsageOverview>(token, "admin_usage_overview", rangeParams(Number(days)))),
    () => POLL_MS,
    [token, days]
  );

  const reloadAll = () => {
    nodes.reload();
    ops.reload();
    teams.reload();
    regs.reload();
    sess.reload();
    comp.reload();
    usage.reload();
  };

  const nodeList: ControlPlaneNode[] | undefined = nodes.data;
  const opList: ControlPlaneOperator[] | undefined = ops.data;
  const teamList: TeamSpaceSummary[] | undefined = teams.data;
  const regList: NodeRegistration[] | undefined = regs.data;
  const sessMap: SessMap | undefined = sess.data;
  const compData = comp.data;
  const usageData = usage.data;

  const stamps = [nodes, ops, teams, regs, sess, comp, usage]
    .map((b) => b.updatedAt)
    .filter((d): d is Date => d != null);
  const lastOk = stamps.length ? new Date(Math.max(...stamps.map((d) => d.getTime()))) : null;
  const secondsAgo = lastOk ? Math.max(0, Math.floor((now - lastOk.getTime()) / 1000)) : null;

  // 「正在检查」：待处理相关的块还没有任何结果（成功或失败）。
  const checking = [nodes, sess, regs, teams, comp].some((b) => b.data === undefined && !b.error);
  const pending = buildPending({
    nodes: nodeList,
    sess: sessMap,
    regs: regList,
    teams: teamList,
    errors: { nodes: nodes.error, teams: teams.error, regs: regs.error, comp: comp.error },
    retry: { nodes: nodes.reload, teams: teams.reload, regs: regs.reload, comp: comp.reload },
  });

  // ---------- 读数（spec-A 2.4） ----------
  const sub = (b: { data: unknown; error: unknown }): string | null =>
    b.data === undefined && !b.error ? "加载中" : b.data === undefined ? "读取失败" : null;

  const onlineNodes = nodeList?.filter(isOnline) ?? [];
  const offlineCount = nodeList?.filter((n) => n.status === "offline").length ?? 0;
  const nodeSub = sub(nodes) ?? (offlineCount > 0 ? `${offlineCount} 台离线` : "全部在线");

  const humans = opList?.filter((o) => o.kind !== "ai" && o.active).length;
  const agents = opList?.filter((o) => o.kind === "ai" && o.active && o.employee?.state === "active").length;

  const teamEmployees = teamList?.reduce((s, t) => s + t.employee_count, 0) ?? 0;
  const teamRuns = teamList?.reduce((s, t) => s + t.runs_7d, 0) ?? 0;

  const totalTokens = usageData?.totals?.total_tokens ?? 0;

  let claude = 0;
  let codex = 0;
  let claudeUnknown = false;
  let codexUnknown = false;
  for (const n of onlineNodes) {
    const e = sessMap?.[n.id];
    const c = e?.ok ? engineCounts(e.snap) : { claude: null, codex: null };
    if (c.claude == null) claudeUnknown = true;
    else claude += c.claude;
    if (c.codex == null) codexUnknown = true;
    else codex += c.codex;
  }
  const sessSub = sub(sess);

  const kpis: ReadingItem[] = [
    {
      key: "nodes",
      label: "在线节点",
      value: (
        <>
          {nodeList ? `${onlineNodes.length}/${nodeList.length}` : "—"}
          <span className="reading-sub">{nodeSub}</span>
        </>
      ),
      onClick: () => navigate("/nodes"),
    },
    {
      key: "humans",
      label: "活跃真人",
      value: (
        <>
          {humans ?? "—"}
          {sub(ops) && <span className="reading-sub">{sub(ops)}</span>}
        </>
      ),
      onClick: () => navigate("/operators"),
    },
    {
      key: "agents",
      label: "活跃数字员工",
      value: (
        <>
          {agents ?? "—"}
          {sub(ops) && <span className="reading-sub">{sub(ops)}</span>}
        </>
      ),
      onClick: () => navigate("/operators"),
    },
    {
      key: "teams",
      label: "团队空间",
      value: (
        <>
          {teamList ? teamList.length : "—"}
          <span className="reading-sub">{sub(teams) ?? `${teamEmployees} 员工 · 7 天运行 ${teamRuns}`}</span>
        </>
      ),
      onClick: () => navigate("/teams"),
    },
    {
      key: "tokens",
      label: `Token · ${RANGE_LABEL[days]}`,
      value: (
        <>
          {usageData ? fmtTokens(totalTokens) : "—"}
          <span className="reading-sub">
            {sub(usage) ?? (days === "1" ? totalTokens.toLocaleString("zh-CN") : null)}
          </span>
        </>
      ),
      onClick: () => navigate(`/usage?range=${RANGE_PARAM[days]}`),
    },
    {
      key: "sessions",
      label: "运行中会话",
      value: (
        <>
          {sessMap ? claude + codex : "—"}
          <span className="reading-sub">
            {sessSub ?? `Claude ${claudeUnknown ? "不可用" : claude} · Codex ${codexUnknown ? "不可用" : codex}`}
          </span>
        </>
      ),
      onClick: () => navigate("/nodes"),
    },
  ];

  // ---------- 7 天观测（不进待处理） ----------
  const failedRuns = teamList?.reduce((s, t) => s + t.failed_runs_7d, 0);
  const hits = compData?.per_operator?.reduce((s, r) => s + (r.recent_hits ?? 0), 0);

  // ---------- 排行 ----------
  // 账号排行用列表数据对上显示名：先按 operator_id，没有再按登录名。
  const opById = new Map((opList ?? []).map((o) => [o.id, o]));
  const opByName = new Map((opList ?? []).map((o) => [o.username, o]));
  const rankLabel = (r: { operator: string; operator_id?: string | null }) => {
    const op = (r.operator_id ? opById.get(r.operator_id) : undefined) ?? opByName.get(r.operator);
    return op ? accountLabel(op) : r.operator;
  };
  const rows: RankRow[] =
    rank === "account"
      ? accountRank(usageData?.per_operator ?? [], rankLabel)
      : modelRank(usageData?.models ?? []);

  // ---------- 节点占用 ----------
  const sortedNodes = nodeList ?? [];
  const abnormal = (n: ControlPlaneNode) =>
    !isOnline(n) ||
    (n.resource?.memory_percent ?? 0) > 90 ||
    (n.resource?.disk_percent ?? 0) > 75 ||
    (isOnline(n) && !sessMap?.[n.id]?.ok);
  const shownNodes = narrow ? sortedNodes.filter(abnormal) : sortedNodes;
  const normalCount = sortedNodes.length - sortedNodes.filter(abnormal).length;
  const visibleNodes = showAllNodes ? shownNodes : shownNodes.slice(0, NODE_LIST_LIMIT);

  return (
    <div className="ov">
      <PageHeader
        title="概览"
        readout={<ReadingLine items={kpis} />}
        actions={
          <>
            <Segmented
              label="时间范围"
              value={days}
              options={[
                { value: "1", label: "今天" },
                { value: "7", label: "近 7 天" },
                { value: "30", label: "近 30 天" },
              ]}
              onChange={(v) => setDays(v)}
            />
            <span className="muted">
              {inflight > 0
                ? "刷新中…"
                : secondsAgo != null
                  ? `${secondsAgo} 秒前更新${lastOk ? ` · 上次检查 ${hhmm(lastOk)}` : ""}`
                  : "尚未更新"}
            </span>
            <button type="button" className="btn" onClick={reloadAll} disabled={inflight > 0}>
              ↻ 刷新
            </button>
          </>
        }
      />

      <div className="ov-cols">
        <div className="ov-left">
          <section className="ov-sec ov-sec-main">
            <div className="ov-sec-head">
              <h2>
                待处理
                {pending.length > 0 && <span className="ov-count">{pending.length}</span>}
              </h2>
              {checking && <span className="muted">正在检查…</span>}
            </div>
            {pending.length === 0 ? (
              checking ? (
                <div className="ov-empty muted">正在检查…</div>
              ) : (
                <div className="ov-allclear">
                  一切正常，没有要处理的事
                </div>
              )
            ) : (
              <ul className="ov-pending">
                {pending.map((it) => (
                  <li key={it.key}>
                    <button
                      type="button"
                      className="ov-item"
                      onClick={() => (it.retry ? it.retry() : it.to && navigate(it.to))}
                    >
                      <span className="ov-item-text">
                        <span className={`ov-glyph tone-${it.tone}`} aria-hidden>
                          {GLYPH[it.tone]}
                        </span>
                        {it.text}
                      </span>
                      <span className="ov-item-go">{it.action} →</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="ov-obs">
              <span className="muted">近 7 天：</span>
              <button type="button" className="link" onClick={() => navigate("/teams")}>
                团队任务运行失败 {failedRuns ?? "—"} 次 →
              </button>
              <span className="muted"> · </span>
              <button type="button" className="link" onClick={() => navigate("/compliance")}>
                合规规则命中 {hits ?? "—"} 次 →
              </button>
            </div>
          </section>

          <section className="ov-sec ov-sec-sub">
            <div className="ov-sec-head">
              <h2>消耗排行 · {RANGE_LABEL[days]}</h2>
              <Segmented
                label="排行维度"
                value={rank}
                options={[
                  { value: "account", label: "账号" },
                  { value: "model", label: "模型" },
                ]}
                onChange={setRank}
              />
              <Link className="ov-linkish ov-detail" to={`/usage?range=${RANGE_PARAM[days]}&tab=${rank}`}>
                明细 →
              </Link>
            </div>
            <BlockState
              hasData={usageData !== undefined}
              loading={usage.loading}
              error={usage.error}
              onRetry={usage.reload}
              updatedAt={usage.updatedAt}
            >
              {rows.length === 0 ? (
                <EmptyState text="所选范围内暂无用量" />
              ) : (
                <ul className="ov-rank">
                  {rows.map((r) => {
                    const name = r.to ? (
                      <button type="button" className="link ov-rank-name" onClick={() => navigate(r.to!)}>
                        {r.name}
                      </button>
                    ) : (
                      <span className="ov-rank-name">
                        {r.name}
                        {r.sub && <span className="muted"> {r.sub}</span>}
                      </span>
                    );
                    return (
                      <li key={r.key} className="ov-rank-row">
                        {name}
                        <span className="ov-bar" aria-hidden>
                          <i style={{ width: `${Math.max(0, Math.min(1, r.bar)) * 100}%` }} />
                        </span>
                        <span className="num ov-rank-pct">{r.text}</span>
                        {r.tokens != null && (
                          <span className="num ov-rank-tokens" title={r.full}>
                            {fmtTokens(r.tokens)}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </BlockState>
          </section>
        </div>

        <div className="ov-right">
          <section className="ov-sec">
            <div className="ov-sec-head">
              <h2>节点占用</h2>
              <Link className="ov-linkish" to="/nodes">
                全部节点 →
              </Link>
            </div>
            <BlockState
              hasData={nodeList !== undefined}
              loading={nodes.loading}
              error={nodes.error}
              onRetry={nodes.reload}
              updatedAt={nodes.updatedAt}
            >
              {nodeList && nodeList.length === 0 ? (
                <EmptyState text="尚未注册 Execution Node" />
              ) : narrow && normalCount > 0 ? (
                <>
                  <NodeRows nodes={visibleNodes} sess={sessMap} narrow={narrow} onOpen={(id) => navigate(`/nodes/${id}`)} />
                  <div className="ov-normal muted">其余 {normalCount} 台正常</div>
                </>
              ) : (
                <NodeRows nodes={visibleNodes} sess={sessMap} narrow={narrow} onOpen={(id) => navigate(`/nodes/${id}`)} />
              )}
              {shownNodes.length > NODE_LIST_LIMIT && !showAllNodes && (
                <div className="ov-more muted">
                  已显示 {NODE_LIST_LIMIT} / {shownNodes.length} 行，
                  <button type="button" className="link" onClick={() => setShowAllNodes(true)}>
                    显示全部
                  </button>
                </div>
              )}
            </BlockState>
          </section>
        </div>
      </div>
    </div>
  );
}

function NodeRows({
  nodes,
  sess,
  narrow,
  onOpen,
}: {
  nodes: ControlPlaneNode[];
  sess: SessMap | undefined;
  narrow: boolean;
  onOpen: (id: string) => void;
}): ReactNode {
  if (nodes.length === 0) return <EmptyState text="没有异常节点" />;
  return (
    <ul className="ov-nodes">
      {nodes.map((n) => {
        const st = nodeStatus(String(n.status));
        const e = sess?.[n.id];
        const c = e?.ok ? engineCounts(e.snap) : { claude: null, codex: null };
        const sessLabel = !e
          ? "—"
          : `Claude ${c.claude ?? "不可用"} · Codex ${c.codex ?? "不可用"}`;
        const r = n.resource;
        const top = [
          { label: "CPU", v: r?.cpu_percent },
          { label: "内存", v: r?.memory_percent },
          { label: "磁盘", v: r?.disk_percent },
        ]
          .filter((x): x is { label: string; v: number } => typeof x.v === "number")
          .sort((a, b) => b.v - a.v)[0];
        const topTone = top ? (top.v > 90 ? "bad" : top.v > 75 ? "warn" : "off") : "off";
        return (
          <li key={n.id}>
            <button type="button" className="ov-node" onClick={() => onOpen(n.id)}>
              <span className="ov-node-head">
                <span className="ov-node-name">{n.name}</span>
                <StatusMark tone={st.tone}>{st.label}</StatusMark>
                <span className="muted ov-node-meta">
                  账号 {n.users_count ?? "—"} · 会话 {sessLabel} · <RelTime value={n.last_heartbeat_at} />
                </span>
              </span>
              {narrow ? (
                // 窄屏一行：只写最高那项占用（direction.md 窄屏）。
                <span className="ov-node-top">
                  {top ? (
                    <span className={`num tone-${topTone}`}>
                      {top.label} {fmtPercent(top.v)}
                    </span>
                  ) : (
                    "—"
                  )}
                </span>
              ) : (
                <span className="ov-node-meters">
                  <Meter label={`CPU ${fmtPercentOrDash(r?.cpu_percent)}`} value={r?.cpu_percent ?? null} />
                  <Meter label={`内存 ${fmtPercentOrDash(r?.memory_percent)}`} value={r?.memory_percent ?? null} badAt={90} />
                  <Meter label={`磁盘 ${fmtPercentOrDash(r?.disk_percent)}`} value={r?.disk_percent ?? null} />
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function fmtPercentOrDash(v: number | null | undefined): string {
  return typeof v === "number" ? fmtPercent(v) : "—";
}

