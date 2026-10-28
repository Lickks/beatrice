/**
 * 概览 —— 只读汇总页，没有任何副作用。
 *
 * 每个数据块独立加载、独立失败：一块读不到只在那一块里显示灰字原因，不连累别的块。
 * 时间范围只影响 Token 相关的块（Token 总量、趋势、消耗 Top 5）。
 * 绝不调用 admin_engine_update_check（会走外网查 npm），引擎「最新版本」只取 CP 记录的目标版本。
 */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  getEngineNodeVersions,
  getEngineUpdateStatus,
  getNodeRuntimeSnapshot,
  listClientReleases,
  listNodeRegistrations,
  listNodes,
  listOperators,
  rpc,
} from "../api";
import { useAuth } from "../auth";
import { list, normalizeUser } from "../components/nodeResources";
import { Card, Meter, PageBody, PageHeader, Segmented } from "../components/ui";
import { IconRefresh } from "../icons";
import "../styles/insights.css";
import { addDaysISO, fmt, fmtExact, fmtParts, todayISO } from "./UsagePage";

type Block<T> = { data: T | null; err: string; at: number };

/** 独立数据块：tick 变化或依赖变化就重取；失败只记 err，不抛。 */
function useBlock<T>(load: () => Promise<T>, deps: unknown[], tick: number): Block<T> {
  const [state, setState] = useState<Block<T>>({ data: null, err: "", at: 0 });
  useEffect(() => {
    let alive = true;
    load().then(
      (data) => alive && setState({ data, err: "", at: Date.now() }),
      (e) => alive && setState((s) => ({ ...s, err: e instanceof Error ? e.message : String(e), at: s.at || Date.now() })),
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
  daily?: { day: string; total_tokens?: number }[];
  per_operator?: { operator: string; operator_id?: string; total_tokens: number }[];
};
type ComplianceData = { per_operator?: { recent_hits?: number }[] };

const RANGES = [
  { value: "1", label: "当天" },
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
];

const gray = (reason: string) => <div className="ins-block-err">读取失败：{reason}</div>;

function Cell({ label, children, sub }: { label: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="stat-cell">
      <div className="l">{label}</div>
      <div className="v">{children}</div>
      {sub !== undefined && <div className="s">{sub}</div>}
    </div>
  );
}

export default function OverviewPage() {
  const { token } = useAuth();
  const [days, setDays] = useState("7");
  const [tick, setTick] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  const n = Number(days);
  const start = addDaysISO(todayISO(), -(n - 1));
  const end = todayISO();
  const t = token || "";

  const nodes = useBlock(() => listNodes(t), [t], tick);
  const operators = useBlock(() => listOperators(t), [t], tick);
  const usage = useBlock(
    () => rpc<UsageData>(t, "admin_usage_overview", { days: n, start_date: start, end_date: end }),
    [t, n],
    tick,
  );
  // 运行中会话：只读各在线节点的心跳快照（不传 refresh，零节点 probe）。
  const sessions = useBlock(
    async () => {
      const all = await listNodes(t);
      const online = all.filter((x) => x.status === "online");
      const snaps = await Promise.allSettled(online.map((x) => getNodeRuntimeSnapshot(t, x.id)));
      const total = { claude: 0, codex: 0, codexKnown: false, failed: 0 };
      for (const s of snaps) {
        if (s.status !== "fulfilled") {
          total.failed += 1;
          continue;
        }
        for (const [i, raw] of list(s.value, "operators").entries()) {
          for (const e of normalizeUser(raw, i).engines) {
            if (e.key !== "claude" && e.key !== "codex") continue;
            if (e.key === "codex" && e.sessionsAvailable) total.codexKnown = true;
            total[e.key] += e.sessionCount ?? 0;
          }
        }
      }
      return { ...total, online: online.length };
    },
    [t],
    tick,
  );
  const regs = useBlock(() => listNodeRegistrations(t), [t], tick);
  const compliance = useBlock(() => rpc<ComplianceData>(t, "admin_compliance_overview", { days: 7 }), [t], tick);
  // 引擎「落后」：节点实测版本对比 CP 记录的目标版本（不查外网）。
  const engines = useBlock(
    async () => {
      const [status, versions] = await Promise.all([getEngineUpdateStatus(t), getEngineNodeVersions(t)]);
      const targets = status.targets || {};
      const behind = new Set<string>();
      for (const [nodeId, v] of Object.entries(versions.nodes || {})) {
        for (const key of ["claude", "codex"] as const) {
          if (targets[key] && v[key] && v[key] !== targets[key]) behind.add(nodeId);
        }
      }
      return behind.size;
    },
    [t],
    tick,
  );
  const releases = useBlock(() => listClientReleases(t), [t], tick);

  const blocks = [nodes, operators, usage, sessions, regs, compliance, engines, releases];
  const lastAt = Math.max(0, ...blocks.map((b) => b.at));
  const ago = lastAt ? Math.max(0, Math.round((now - lastAt) / 1000)) : 0;
  const refresh = useCallback(() => setTick((x) => x + 1), []);

  const nodeList = nodes.data || [];
  const onlineCount = nodeList.filter((x) => x.status === "online").length;
  const offlineCount = nodeList.filter((x) => x.status === "offline").length;
  const opList = operators.data || [];
  const activeOps = opList.filter((x) => x.active);
  const aiOps = activeOps.filter((x) => x.kind === "ai").length;
  const tokenTotal = fmtParts(usage.data?.totals?.total_tokens || 0);

  const todo = useMemo(() => {
    const rows: { key: string; text: string; to: string; label: string }[] = [];
    const pending = (regs.data || []).filter((x) => x.status === "pending").length;
    if (pending) rows.push({ key: "reg", text: `${pending} 台节点等待批准注册`, to: "/nodes", label: "去批准" });
    const hits = (compliance.data?.per_operator || []).reduce((s, r) => s + (r.recent_hits || 0), 0);
    if (hits) rows.push({ key: "cmp", text: `近 7 天有 ${hits} 次合规命中`, to: "/compliance", label: "去查看" });
    if (engines.data) rows.push({ key: "eng", text: `${engines.data} 台节点的引擎版本落后于目标版本`, to: "/upgrades", label: "去升级" });
    const drafts = (releases.data?.items || []).filter((x) => x.status === "draft").length;
    if (drafts) rows.push({ key: "rel", text: `${drafts} 个客户端发版还是草稿`, to: "/client-releases", label: "去处理" });
    return rows;
  }, [regs.data, compliance.data, engines.data, releases.data]);
  const todoErrs = [
    regs.err && `节点注册：${regs.err}`,
    compliance.err && `合规命中：${compliance.err}`,
    engines.err && `引擎版本：${engines.err}`,
    releases.err && `客户端发版：${releases.err}`,
  ].filter(Boolean) as string[];
  const todoLoading = [regs, compliance, engines, releases].some((b) => !b.at);

  const daily = usage.data?.daily || [];
  const maxDay = Math.max(1, ...daily.map((d) => d.total_tokens || 0));
  const top = [...(usage.data?.per_operator || [])]
    .sort((a, b) => (b.total_tokens || 0) - (a.total_tokens || 0))
    .slice(0, 5);
  const maxTop = Math.max(1, ...top.map((r) => r.total_tokens || 0));

  return (
    <>
      <PageHeader
        title="概览"
        desc={lastAt ? `${ago} 秒前更新` : "加载中…"}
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
        <Card pad={false}>
          <div className="stat-grid">
            <Cell
              label="在线节点"
              sub={nodes.err ? "读取失败" : nodes.data ? (offlineCount ? `${offlineCount} 台离线` : "全部在线") : "加载中"}
            >
              {nodes.data ? (
                <>
                  {onlineCount}
                  <small>/ {nodeList.length}</small>
                </>
              ) : (
                "—"
              )}
            </Cell>
            <Cell
              label="活跃账号"
              sub={operators.err ? "读取失败" : operators.data ? `${activeOps.length - aiOps} 真人 · ${aiOps} 数字员工` : "加载中"}
            >
              {operators.data ? activeOps.length : "—"}
            </Cell>
            <Cell
              label={`Token（${RANGES.find((r) => r.value === days)?.label}）`}
              sub={usage.err ? "读取失败" : usage.data ? fmtExact(usage.data.totals?.total_tokens || 0) : "加载中"}
            >
              {usage.data ? (
                <>
                  {tokenTotal.num}
                  <small>{tokenTotal.unit}</small>
                </>
              ) : (
                "—"
              )}
            </Cell>
            <Cell
              label="运行中会话"
              sub={
                sessions.err
                  ? "读取失败"
                  : sessions.data
                    ? `Claude ${sessions.data.claude} · Codex ${sessions.data.codexKnown ? sessions.data.codex : "不可用"}${sessions.data.failed ? ` · ${sessions.data.failed} 台节点读不到` : ""}`
                    : "加载中"
              }
            >
              {sessions.data ? sessions.data.claude + sessions.data.codex : "—"}
            </Cell>
          </div>
          {[nodes, operators, usage, sessions].some((b) => b.err) && (
            <div className="ins-block-err">
              {[
                nodes.err && `节点：${nodes.err}`,
                operators.err && `账号：${operators.err}`,
                usage.err && `Token：${usage.err}`,
                sessions.err && `会话：${sessions.err}`,
              ]
                .filter(Boolean)
                .join("；")}
            </div>
          )}
        </Card>

        <div className="cols">
          <Card pad={false}>
            <div className="sec-t">
              Token 趋势<span className="ins-sub">按日 · {start} 至 {end}</span>
            </div>
            {usage.err ? (
              gray(usage.err)
            ) : !usage.data ? (
              <div className="ins-empty">加载中…</div>
            ) : daily.length ? (
              <div className="ins-bars">
                {daily.map((d) => (
                  <div className="ins-bar-col" key={d.day} title={`${d.day}：${fmtExact(d.total_tokens || 0)} tokens`}>
                    <div
                      className="ins-bar-fill"
                      style={{ height: `${Math.max(Math.round(((d.total_tokens || 0) / maxDay) * 100), d.total_tokens ? 2 : 0)}%` }}
                    />
                    <div className="ins-bar-label">{d.day.slice(5)}</div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="ins-empty">暂无趋势</div>
            )}
          </Card>

          <Card pad={false}>
            <div className="sec-t">需要处理</div>
            {todo.map((r) => (
              <Link key={r.key} to={r.to} className="task">
                <span className="t">{r.text}</span>
                <span className="m">{r.label}</span>
              </Link>
            ))}
            {!todo.length && !todoLoading && !todoErrs.length && <div className="ins-empty">没有需要处理的事</div>}
            {!todo.length && todoLoading && !todoErrs.length && <div className="ins-empty">加载中…</div>}
            {todoErrs.map((e) => (
              <div className="ins-block-err" key={e}>读取失败：{e}</div>
            ))}
          </Card>
        </div>

        <Card pad={false} className="grid ins-grid">
          <div className="sec-t">
            消耗 Top 5 账号
            <span className="r">
              <Link className="link" to="/usage">全部用量</Link>
            </span>
          </div>
          {usage.err ? (
            gray(usage.err)
          ) : !usage.data ? (
            <div className="ins-empty">加载中…</div>
          ) : top.length ? (
            top.map((r) => {
              const body = (
                <>
                  <div className="name"><div className="t"><b>{r.operator}</b></div></div>
                  <span title={`${fmtExact(r.total_tokens)} tokens`}>
                    <Meter value={Math.max(2, Math.round((r.total_tokens / maxTop) * 100))} label={fmt(r.total_tokens)} warnAt={101} badAt={101} />
                  </span>
                </>
              );
              const cols = "1.4fr 2fr";
              return r.operator_id ? (
                <Link key={r.operator} className="gr clickable" style={{ gridTemplateColumns: cols }} to={`/operators/${encodeURIComponent(r.operator_id)}`}>
                  {body}
                </Link>
              ) : (
                <div key={r.operator} className="gr" style={{ gridTemplateColumns: cols }}>{body}</div>
              );
            })
          ) : (
            <div className="ins-empty">所选范围内暂无用量</div>
          )}
        </Card>
      </PageBody>
    </>
  );
}
