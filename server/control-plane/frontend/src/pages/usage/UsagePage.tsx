/**
 * 唯一主角：这段时间各账号、团队空间、节点、模型用掉多少 Token 与费用。
 * 唯一主动作：改时间 / 节点 / 账号条件，再在明细里点「拆到节点」或「仅看」去定位。
 */
import { Link, useSearchParams } from "react-router-dom";
import { rpc } from "../../api";
import { useAuth } from "../../auth";
import { useState } from "react";
import { EmptyState, ErrorBar, PageHeader, ReadingLine, Segmented, StatusMark, usePersistedState } from "../../ui";
import { useAccounts, accountSearch, teamOf, type AccountIndex } from "./accounts";
import { DataGrid, type GridCol } from "./DataGrid";
import {
  fmtCacheHit,
  fmtCost,
  fmtShare,
  fmtTokensExact,
  fmtTokensWan,
  localISO,
  num,
  spanDays,
} from "./format";
import { QueryBar, QueryChip, type Opt } from "./QueryBar";
import { readRangeState, resolveRange, type RangeState } from "./range";
import { useRead } from "./useRead";

type Totals = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_tokens?: number;
  total_cost_usd?: number;
  turns?: number;
  operators?: number;
};
type Day = { day: string; total_tokens?: number; total_cost_usd?: number; turns?: number };
type ModelRow = Totals & { engine?: string; model: string };
type OpRow = Totals & { operator: string; operator_id?: string; node_count?: number; daily?: Day[] };
type NodeRow = {
  node_id: string;
  name: string;
  status?: string;
  totals: Totals;
  daily?: Day[];
  models?: ModelRow[];
  per_operator?: OpRow[];
};
type NodeFailure = { node_id: string; name: string; error: string };
type UsageOverview = {
  granularity?: string;
  totals: Totals;
  daily: Day[];
  models: ModelRow[];
  per_operator: OpRow[];
  per_node: NodeRow[];
  node_failures: NodeFailure[];
  complete?: boolean;
};

type Tab = "account" | "team" | "node" | "model";
const TAB_LABEL: Record<Tab, string> = { account: "按账号", team: "按团队空间", node: "按节点", model: "按模型" };
const USAGE_RANGES = ["today", "7", "30", "90", "custom"];
const TIME_OPTS: Opt[] = [
  { value: "today", label: "今天" },
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
  { value: "90", label: "近 90 天" },
  { value: "custom", label: "自定义" },
];
const NODE_STATUS: Record<string, { text: string; tone: "ok" | "warn" | "off" }> = {
  online: { text: "在线", tone: "ok" },
  degraded: { text: "降级", tone: "warn" },
  offline: { text: "离线", tone: "off" },
};
const ENGINE_LABEL = (e?: string) => (e === "claude" ? "Claude" : e === "codex" ? "Codex" : "未记录");
const ZERO: Totals = {};

export function UsagePage() {
  const token = useAuth().token ?? "";
  const [sp, setSp] = useSearchParams();
  const [stored, setStored] = usePersistedState<RangeState>("usage.range", { range: "7" });
  const rs = readRangeState(sp, stored);
  const range = resolveRange(rs, USAGE_RANGES);
  const from = range.from ?? range.to;
  const days = spanDays(from, range.to);
  const nodeSel = sp.get("node") ?? "";
  const opSel = sp.get("op") ?? "";
  const tabParam = sp.get("tab") ?? "";
  const accounts = useAccounts(token);

  // 节点、账号筛选在前端按这份结果做；为了与「改条件重新请求」的口径一致，它们也进依赖。
  const read = useRead(
    () => rpc<UsageOverview>(token, "admin_usage_overview", { days, start_date: from, end_date: range.to }),
    [token, days, from, range.to, nodeSel, opSel]
  );
  const data = read.data;

  const patch = (p: Record<string, string | undefined>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(p)) {
      if (v) n.set(k, v);
      else n.delete(k);
    }
    setSp(n);
  };
  const pickRange = (s: RangeState) => {
    setStored(s);
    patch({
      range: s.range,
      from: s.range === "custom" ? s.from : undefined,
      to: s.range === "custom" ? s.to : undefined,
    });
  };

  const nodeRow = nodeSel ? data?.per_node.find((n) => n.node_id === nodeSel) : undefined;
  const nodeFail = nodeSel ? data?.node_failures.find((f) => f.node_id === nodeSel) : undefined;
  const scope = nodeSel
    ? {
        totals: nodeRow?.totals ?? ZERO,
        daily: nodeRow?.daily ?? [],
        models: nodeRow?.models ?? [],
        ops: nodeRow?.per_operator ?? [],
      }
    : {
        totals: data?.totals ?? ZERO,
        daily: data?.daily ?? [],
        models: data?.models ?? [],
        ops: data?.per_operator ?? [],
      };
  const opRow = opSel ? scope.ops.find((o) => o.operator === opSel) : undefined;
  const opLabel = opSel ? accounts.text(accounts.find(opRow?.operator_id, opSel), opSel) : "";
  const shown: Totals = opSel ? opRow ?? ZERO : scope.totals;
  const shownDaily: Day[] = opSel ? opRow?.daily ?? [] : scope.daily;
  const hourly = data?.granularity === "hour";

  // 有账号条件：只有「按节点」（选了节点时只有这一条账号行）；有节点条件：没有「按节点」。
  const available: Tab[] = opSel
    ? nodeSel
      ? ["account"]
      : ["node"]
    : nodeSel
      ? ["account", "team", "model"]
      : ["account", "team", "node", "model"];
  const tab: Tab = (available as string[]).includes(tabParam) ? (tabParam as Tab) : available[0];

  const nodeName = (id: string) => data?.per_node.find((n) => n.node_id === id)?.name ?? data?.node_failures.find((f) => f.node_id === id)?.name ?? id;
  const nodeOpts: Opt[] = [
    ...(data?.per_node ?? []).map((n) => ({ value: n.node_id, label: n.name, sub: fmtTokensWan(num(n.totals.total_tokens)) })),
    ...(data?.node_failures ?? []).map((f) => ({ value: f.node_id, label: f.name, sub: "拉取失败" })),
  ];
  const seen = new Set<string>();
  const accountOpts: Opt[] = [];
  for (const o of scope.ops) {
    if (seen.has(o.operator) || num(o.total_tokens) <= 0) continue;
    seen.add(o.operator);
    const u = accounts.find(o.operator_id, o.operator);
    accountOpts.push({
      value: o.operator,
      label: accounts.text(u, o.operator),
      sub: fmtTokensWan(num(o.total_tokens)),
      search: u ? accountSearch(u) : o.operator,
    });
  }

  const sumTokens = accountRowsSum(opSel ? (opRow ? [opRow] : []) : scope.ops);

  const detail = (() => {
    switch (tab) {
      case "account":
        return (
          <DataGrid
            label="按账号"
            columns={accountColumns(accounts, nodeSel !== "", sumTokens, patch)}
            rows={opSel ? (opRow ? [opRow] : []) : scope.ops}
            rowKey={(r) => r.operator}
            defaultSort={{ key: "tokens", dir: "desc" }}
            emptyText={nodeSel ? "该节点暂无账号用量" : "暂无账号用量"}
          />
        );
      case "team":
        return <TeamGrid rows={opSel ? (opRow ? [opRow] : []) : scope.ops} accounts={accounts} />;
      case "node":
        return <NodeGrid data={data} opSel={opSel} patch={patch} />;
      case "model":
        return (
          <DataGrid<ModelRow>
            label="按模型"
            columns={modelColumns}
            rows={scope.models}
            rowKey={(r) => `${r.engine ?? ""}|${r.model}`}
            defaultSort={{ key: "tokens", dir: "desc" }}
            emptyText="暂无模型用量"
          />
        );
    }
  })();

  // 颜色只用 base.css 已有变量：输入墨色、缓存命中浅灰（对比最明显），缓存写入与输出用中间灰。
  const parts: [string, number, string][] = [
    ["输入", num(shown.input_tokens), "var(--ink)"],
    ["缓存命中", num(shown.cache_read_tokens), "var(--fill)"],
    ["缓存写入", num(shown.cache_creation_tokens), "var(--ink-2)"],
    ["输出", num(shown.output_tokens), "var(--off)"],
  ];
  const partSum = parts.reduce((a, p) => a + p[1], 0);
  const tokens = num(shown.total_tokens);
  const turns = num(shown.turns);
  const engineSums = new Map<string, number>();
  for (const m of scope.models) {
    const k = ENGINE_LABEL(m.engine);
    engineSums.set(k, (engineSums.get(k) ?? 0) + num(m.total_tokens));
  }
  const trendMsg =
    opSel && (!opRow || tokens === 0)
      ? `所选范围内${nodeSel ? "（该节点上）" : ""}账号「${opLabel}」没有用量`
      : "";

  return (
    <>
      <PageHeader
        title="用量"
        readout={
          data && !nodeFail ? (
            <ReadingLine
              items={[
                { key: "cost", label: "费用", value: fmtCost(shown.total_cost_usd) },
                {
                  key: "tokens",
                  label: "总 Token",
                  value: `${fmtTokensWan(tokens)}${turns > 0 ? `（${turns} 轮 · 平均每轮 ${fmtTokensWan(tokens / turns)}）` : ""}`,
                },
                {
                  key: "accounts",
                  label: "活跃账号",
                  value: String(opSel ? (opRow && tokens > 0 ? 1 : 0) : num(scope.totals.operators)),
                },
                { key: "cache", label: "缓存命中率", value: fmtCacheHit(shown) },
              ]}
            />
          ) : undefined
        }
        actions={
          <button type="button" className="btn" disabled={read.loading} onClick={read.reload}>
            {read.loading && data ? "刷新中…" : "刷新"}
          </button>
        }
      />
      <QueryBar
        canClear={!!nodeSel || !!opSel || !!tabParam}
        onClear={() => patch({ node: undefined, op: undefined, tab: undefined })}
      >
        <QueryChip
          label="时间"
          valueLabel={range.label}
          value={range.key}
          options={TIME_OPTS}
          onPick={(v) =>
            pickRange(v === "custom" ? { range: "custom", from: range.from, to: range.to } : { range: v })
          }
          footer={(close) => (
            <CustomRange
              from={range.from ?? range.to}
              to={range.to}
              onApply={(f, t) => {
                close();
                pickRange({ range: "custom", from: f, to: t });
              }}
            />
          )}
        />
        <QueryChip
          label="节点"
          valueLabel={nodeSel ? nodeName(nodeSel) : undefined}
          value={nodeSel}
          options={nodeOpts}
          onPick={(v) => patch({ node: v, tab: undefined })}
          onClear={nodeSel ? () => patch({ node: undefined, tab: undefined }) : undefined}
        />
        <QueryChip
          label="账号"
          valueLabel={opSel ? opLabel : undefined}
          value={opSel}
          options={accountOpts}
          onPick={(v) => patch({ op: v, tab: undefined })}
          onClear={opSel ? () => patch({ op: undefined, tab: undefined }) : undefined}
        />
      </QueryBar>

      {read.error !== undefined && <ErrorBar error={read.error} onRetry={read.reload} />}
      {accounts.failed && (
        <p className="muted-line">
          <StatusMark tone="warn">账号信息没有读到，账号显示为原始登录名或 id，团队空间分组不完整。</StatusMark>
        </p>
      )}
      {data && data.complete === false && (
        <p className="muted-line">
          <StatusMark tone="warn">这段时间的数据不完整，数字可能偏小。</StatusMark>
        </p>
      )}
      {data && !nodeSel && data.node_failures.length > 0 && (
        <p className="muted-line">
          <StatusMark tone="warn">
            已计入 {data.per_node.length}/{data.per_node.length + data.node_failures.length} 个节点。读不到：
            {data.node_failures.map((f) => f.name).join("、")}。
          </StatusMark>
        </p>
      )}

      {!data ? (
        read.error === undefined ? (
          <EmptyState loading text="" />
        ) : null
      ) : nodeFail ? (
        <p className="empty-line">该节点用量不可用：{nodeFail.error}</p>
      ) : (
        <>
          <section className="panel">
            <div className="comp-bar">
              {parts
                .filter(([, v]) => partSum > 0 && (v / partSum) * 100 >= 2)
                .map(([name, v, color]) => (
                  <div
                    key={name}
                    className="comp-seg"
                    style={{ width: `${(v / partSum) * 100}%`, background: color }}
                    title={`${name}：${fmtTokensExact(v)}`}
                  />
                ))}
            </div>
            <ul className="comp-list">
              {parts.map(([name, v, color]) => (
                <li key={name} title={fmtTokensExact(v)}>
                  <span className="comp-dot" style={{ background: color }} />
                  <span>{name}</span>
                  <span className="num">{fmtTokensWan(v)}</span>
                  <span className="num">{fmtShare(v, partSum)}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>{hourly ? "按小时趋势" : "按日趋势"}</h2>
              <Segmented<"day" | "hour">
                label="趋势粒度"
                value={hourly ? "hour" : "day"}
                options={[
                  { value: "day", label: "按日" },
                  { value: "hour", label: "按小时", disabled: !range.single },
                ]}
                onChange={(v) =>
                  v === "hour"
                    ? pickRange(range.to === localISO() ? { range: "today" } : { range: "custom", from: range.to, to: range.to })
                    : pickRange({ range: "7" })
                }
              />
            </div>
            <p className="muted-line">{hourly ? `${from} 每小时` : `${from} 至 ${range.to}`}</p>
            {trendMsg ? (
              <p className="empty-line">{trendMsg}</p>
            ) : shownDaily.length === 0 ? (
              <p className="empty-line">所选范围内暂无用量</p>
            ) : (
              <TrendBars days={shownDaily} />
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>明细</h2>
              {available.length > 1 && (
                <Segmented<Tab>
                  label="明细视图"
                  value={tab}
                  options={available.map((k) => ({ value: k, label: TAB_LABEL[k] }))}
                  onChange={(k) => patch({ tab: k })}
                />
              )}
            </div>
            {tab === "model" && engineSums.size > 0 && (
              <p className="muted-line">
                {[...engineSums].map(([k, v]) => `${k} ${fmtTokensWan(v)}`).join(" · ")}
              </p>
            )}
            {detail}
          </section>
        </>
      )}
    </>
  );
}

function accountRowsSum(rows: OpRow[]): number {
  return rows.reduce((a, r) => a + num(r.total_tokens), 0);
}


function CustomRange({
  from,
  to,
  onApply,
}: {
  from: string;
  to: string;
  onApply: (from: string, to: string) => void;
}) {
  const [f, setF] = useState(from);
  const [t, setT] = useState(to);
  const ok = !!f && !!t && f <= t;
  return (
    <div className="custom-range">
      <label>
        起
        <input className="input" type="date" value={f} onChange={(e) => setF(e.target.value)} />
      </label>
      <label>
        止
        <input className="input" type="date" value={t} onChange={(e) => setT(e.target.value)} />
      </label>
      {!ok && f && t && <span className="muted-line">起日不能晚于止日</span>}
      <button type="button" className="btn btn-primary" disabled={!ok} onClick={() => onApply(f, t)}>
        应用
      </button>
    </div>
  );
}

function TrendBars({ days, mini = false }: { days: Day[]; mini?: boolean }) {
  const max = Math.max(0, ...days.map((d) => num(d.total_tokens)));
  // 柱顶数值：点数多时挤不下，超过 31 根只保留悬停精确值
  const withValue = !mini && days.length <= 31;
  return (
    <div className={`trend${mini ? " trend-mini" : ""}`} role="img" aria-label="Token 趋势">
      {days.map((d) => {
        const v = num(d.total_tokens);
        const title = `${d.day}：${fmtTokensExact(v)} Token · ${fmtCost(d.total_cost_usd)}${
          d.turns != null ? ` · ${d.turns} 轮` : ""
        }`;
        return (
          <div key={d.day} className="trend-col" title={title}>
            {withValue && <span className="trend-val">{v > 0 ? fmtTokensWan(v) : ""}</span>}
            <div className="trend-plot">
              <div className="trend-bar" style={{ height: `${max > 0 ? (v / max) * 100 : 0}%` }} />
            </div>
            <span className="trend-label">{d.day.length > 10 ? d.day.slice(11, 16) : d.day.slice(5)}</span>
          </div>
        );
      })}
    </div>
  );
}

const modelColumns: GridCol<ModelRow>[] = [
  { key: "model", title: "模型", sort: (r) => r.model, render: (r) => r.model || "不可用" },
  { key: "engine", title: "引擎", sort: (r) => ENGINE_LABEL(r.engine), render: (r) => ENGINE_LABEL(r.engine) },
  { key: "tokens", title: "Token", numeric: true, sort: (r) => num(r.total_tokens), render: (r) => fmtTokensWan(num(r.total_tokens)) },
  { key: "cost", title: "费用", numeric: true, sort: (r) => num(r.total_cost_usd), render: (r) => fmtCost(r.total_cost_usd) },
  { key: "turns", title: "轮次", numeric: true, sort: (r) => num(r.turns), render: (r) => num(r.turns) },
];

function accountColumns(
  accounts: AccountIndex,
  inNode: boolean,
  sumTokens: number,
  patch: (p: Record<string, string | undefined>) => void
): GridCol<OpRow>[] {
  const who = (r: OpRow) => accounts.find(r.operator_id, r.operator);
  const cols: GridCol<OpRow>[] = [
    {
      key: "name",
      title: "账号",
      sort: (r) => accounts.text(who(r), r.operator),
      render: (r) => {
        const id = who(r)?.id ?? r.operator_id;
        const text = accounts.text(who(r), r.operator);
        return id ? <Link to={`/operators/${id}`}>{text}</Link> : text;
      },
    },
    {
      key: "tokens",
      title: "Token",
      numeric: true,
      sort: (r) => num(r.total_tokens),
      render: (r) => (
        <>
          {fmtTokensWan(num(r.total_tokens))} <span className="muted-line">{fmtShare(num(r.total_tokens), sumTokens)}</span>
        </>
      ),
    },
    { key: "cost", title: "费用", numeric: true, sort: (r) => num(r.total_cost_usd), render: (r) => fmtCost(r.total_cost_usd) },
    { key: "turns", title: "轮次", numeric: true, sort: (r) => num(r.turns), render: (r) => num(r.turns) },
  ];
  if (!inNode) {
    cols.push({ key: "nodes", title: "节点数", numeric: true, sort: (r) => num(r.node_count), render: (r) => num(r.node_count) });
    cols.push({
      key: "act",
      title: "",
      render: (r) => (
        <button type="button" className="link" onClick={() => patch({ op: r.operator, tab: undefined })}>
          拆到节点
        </button>
      ),
    });
  }
  return cols;
}

function TeamGrid({ rows, accounts }: { rows: OpRow[]; accounts: AccountIndex }) {
  type Team = { key: string; name: string; spaceId?: string; accounts: number; tokens: number; cost: number; turns: number };
  const map = new Map<string, Team>();
  for (const r of rows) {
    const g = teamOf(accounts.find(r.operator_id, r.operator));
    const cur = map.get(g.key) ?? { ...g, accounts: 0, tokens: 0, cost: 0, turns: 0 };
    cur.accounts += 1;
    cur.tokens += num(r.total_tokens);
    cur.cost += num(r.total_cost_usd);
    cur.turns += num(r.turns);
    map.set(g.key, cur);
  }
  const cols: GridCol<Team>[] = [
    {
      key: "name",
      title: "团队空间",
      sort: (t) => t.name,
      render: (t) => (t.spaceId ? <Link to={`/teams/${t.spaceId}`}>{t.name}</Link> : t.name),
    },
    { key: "tokens", title: "Token", numeric: true, sort: (t) => t.tokens, render: (t) => fmtTokensWan(t.tokens) },
    { key: "cost", title: "费用", numeric: true, sort: (t) => t.cost, render: (t) => fmtCost(t.cost) },
    { key: "turns", title: "轮次", numeric: true, sort: (t) => t.turns, render: (t) => t.turns },
    { key: "accounts", title: "账号数", numeric: true, sort: (t) => t.accounts, render: (t) => t.accounts },
  ];
  return (
    <DataGrid<Team>
      label="按团队空间"
      columns={cols}
      rows={[...map.values()]}
      rowKey={(t) => t.key}
      defaultSort={{ key: "tokens", dir: "desc" }}
      emptyText="暂无账号用量"
    />
  );
}

type NodeLine = {
  key: string;
  nodeId: string;
  name: string;
  status: string;
  tone: "ok" | "warn" | "off" | "bad";
  fail?: string;
  totals: Totals;
  daily: Day[];
  accounts: number;
};

function NodeGrid({
  data,
  opSel,
  patch,
}: {
  data: UsageOverview | undefined;
  opSel: string;
  patch: (p: Record<string, string | undefined>) => void;
}) {
  const lines: NodeLine[] = [
    ...(data?.per_node ?? []).map((n) => {
      const r = opSel ? (n.per_operator ?? []).find((o) => o.operator === opSel) : undefined;
      const st = NODE_STATUS[n.status ?? ""];
      return {
        key: n.node_id,
        nodeId: n.node_id,
        name: n.name,
        status: st?.text ?? "未知",
        tone: st?.tone ?? "off",
        totals: opSel ? r ?? ZERO : n.totals,
        daily: opSel ? r?.daily ?? [] : n.daily ?? [],
        accounts: n.per_operator?.length ?? 0,
      } as NodeLine;
    }),
    ...(data?.node_failures ?? []).map(
      (f): NodeLine => ({
        key: f.node_id,
        nodeId: f.node_id,
        name: f.name,
        status: "失败",
        tone: "bad",
        fail: f.error,
        totals: ZERO,
        daily: [],
        accounts: 0,
      })
    ),
  ];
  const cols: GridCol<NodeLine>[] = [
    {
      key: "name",
      title: "节点",
      sort: (l) => l.name,
      render: (l) => <Link to={`/nodes/${l.nodeId}`}>{l.name}</Link>,
    },
    {
      key: "status",
      title: "状态",
      sort: (l) => l.status,
      render: (l) => <StatusMark tone={l.tone}>{l.status}</StatusMark>,
    },
    { key: "tokens", title: "Token", numeric: true, sort: (l) => num(l.totals.total_tokens), render: (l) => fmtTokensWan(num(l.totals.total_tokens)) },
    { key: "trend", title: "趋势", render: (l) => <TrendBars days={l.daily} mini /> },
    { key: "cost", title: "费用", numeric: true, sort: (l) => num(l.totals.total_cost_usd), render: (l) => fmtCost(l.totals.total_cost_usd) },
    { key: "turns", title: "轮次", numeric: true, sort: (l) => num(l.totals.turns), render: (l) => num(l.totals.turns) },
  ];
  if (!opSel) {
    cols.push({ key: "accounts", title: "账号数", numeric: true, sort: (l) => l.accounts, render: (l) => l.accounts });
  }
  cols.push({
    key: "only",
    title: "",
    render: (l) =>
      l.fail ? null : (
        <button type="button" className="link" onClick={() => patch({ node: l.nodeId, tab: undefined })}>
          仅看
        </button>
      ),
  });
  return (
    <DataGrid<NodeLine>
      label="按节点"
      columns={cols}
      rows={lines}
      rowKey={(l) => l.key}
      defaultSort={{ key: "tokens", dir: "desc" }}
      spanText={(l) => (l.fail ? `失败：${l.fail}` : null)}
      emptyText="尚未注册 Execution Node"
    />
  );
}
