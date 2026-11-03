/**
 * 唯一主角：哪些账号被引擎侧官方分类器拦下过。
 * 唯一主动作：点一条账号，只看它的命中明细（再点取消）。
 * 只观测，不提供封禁、解封、通知等任何处置。
 */
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { rpc } from "../../api";
import { useAuth } from "../../auth";
import { Copyable, ErrorBar, PageHeader, ReadingLine, RelTime, StatusMark, Table, usePersistedState, type Column } from "../../ui";
import { fmtDateTime, parseTime } from "../../format";
import { accountSearch, accountText, useAccounts } from "../usage/accounts";
import { DataGrid, type GridCol } from "../usage/DataGrid";
import { localISO, num, spanDays } from "../usage/format";
import { QueryBar, QueryChip, type Opt } from "../usage/QueryBar";
import { readRangeState, resolveRange, type RangeState } from "../usage/range";
import { useRead } from "../usage/useRead";
import "./CompliancePage.css";

type Hit = {
  id: string;
  operator: string;
  node?: string;
  session_id?: string;
  engine?: string;
  category?: string;
  explanation?: string;
  model?: string;
  created_at?: string | number | null;
};
type PerOp = { operator: string; operator_id?: string; total_hits?: number; recent_hits?: number; last_hit_at?: string | number | null };
type ComplianceOverview = {
  days: number;
  per_operator: PerOp[];
  hits: Hit[];
  failures: { node_id: string; name: string; error: string }[];
};

const RANGES = ["7", "30", "90", "all", "custom"];
const RANGE_OPTS: Opt[] = [
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
  { value: "90", label: "近 90 天" },
  { value: "all", label: "全部时间" },
  { value: "custom", label: "自定义" },
];
const ENGINE_OPTS: Opt[] = [
  { value: "claude", label: "Claude" },
  { value: "codex", label: "Codex" },
];
const engineName = (e?: string) => (e === "claude" ? "Claude" : e === "codex" ? "Codex" : e || "未记录");
const ms = (v: string | number | null | undefined) => parseTime(v)?.getTime() ?? 0;

type SumRow = { key: string; recent: number; total: number | null; last?: string | number | null; category: string };

export function CompliancePage() {
  const token = useAuth().token ?? "";
  const [sp, setSp] = useSearchParams();
  const [stored, setStored] = usePersistedState<RangeState>("compliance.range", { range: "7" });
  const range = resolveRange(readRangeState(sp, stored), RANGES);
  const engine = sp.get("engine") ?? "";
  const op = sp.get("op") ?? "";
  const serverDays = range.from ? Math.max(1, spanDays(range.from, localISO())) : 0;
  const accounts = useAccounts(token);

  const read = useRead(
    () => rpc<ComplianceOverview>(token, "admin_compliance_overview", { days: serverDays }),
    [token, serverDays]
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
    patch({ range: s.range, from: s.range === "custom" ? s.from : undefined, to: s.range === "custom" ? s.to : undefined });
  };

  const inRange = (v: string | number | null | undefined) => {
    if (!range.custom) return true;
    const d = parseTime(v);
    if (!d) return false;
    const day = localISO(d);
    return day >= (range.from ?? "") && day <= range.to;
  };
  const opLabel = (key: string, id?: string | null) => accountText(accounts.find(id, key), key);

  const engineHits = (data?.hits ?? []).filter((h) => (!engine || h.engine === engine) && inRange(h.created_at));
  const hits = op ? engineHits.filter((h) => h.operator === op) : engineHits;

  const latest = new Map<string, Hit>();
  const count = new Map<string, number>();
  for (const h of engineHits) {
    count.set(h.operator, (count.get(h.operator) ?? 0) + 1);
    const cur = latest.get(h.operator);
    if (!cur || ms(h.created_at) > ms(cur.created_at)) latest.set(h.operator, h);
  }

  // 没有引擎条件、也不是自定义范围时，计数直接用控制面汇总；否则在前端按明细重算。
  const fromServer = !engine && !range.custom;
  let summary: SumRow[];
  if (fromServer) {
    summary = (data?.per_operator ?? []).map((r) => ({
      key: r.operator,
      recent: num(r.recent_hits),
      total: num(r.total_hits),
      last: r.last_hit_at,
      category: latest.get(r.operator)?.category || "不可用",
    }));
  } else {
    summary = [...count].map(([k, n]) => ({
      key: k,
      recent: n,
      total: null,
      last: latest.get(k)?.created_at,
      category: latest.get(k)?.category || "不可用",
    }));
  }
  summary = summary.filter((r) => r.recent > 0).sort((a, b) => b.recent - a.recent);

  const periodTitle = range.key === "all" ? "全部" : range.custom ? "范围内" : range.label;

  const seenOp = new Set<string>();
  const opOpts: Opt[] = [];
  for (const k of [...(data?.per_operator ?? []).map((r) => r.operator), ...(data?.hits ?? []).map((h) => h.operator)]) {
    if (seenOp.has(k)) continue;
    seenOp.add(k);
    const u = accounts.find(k);
    opOpts.push({ value: k, label: accountText(u, k), search: u ? accountSearch(u) : k });
  }

  const summaryCols: Column<SumRow>[] = [
    { key: "acct", title: "账号", render: (r) => opLabel(r.key) },
    {
      key: "recent",
      title: periodTitle,
      align: "right",
      render: (r) => (
        <>
          <span className="num">{r.recent}</span>{" "}
          {r.recent > 3 ? <StatusMark tone="warn">高优先级</StatusMark> : <StatusMark tone="off">普通提醒</StatusMark>}
        </>
      ),
    },
    { key: "total", title: "累计命中", align: "right", render: (r) => (r.total == null ? "—" : <span className="num">{r.total}</span>) },
    { key: "cat", title: "最近命中分类", render: (r) => r.category },
    { key: "last", title: "最近一次命中", render: (r) => (r.last ? <RelTime value={r.last} /> : "不可用") },
  ];

  const hitCols: GridCol<Hit>[] = [
    { key: "time", title: "时间", sort: (h) => ms(h.created_at), render: (h) => fmtDateTime(h.created_at) },
    { key: "acct", title: "账号", sort: (h) => opLabel(h.operator), render: (h) => opLabel(h.operator) },
    { key: "node", title: "节点", sort: (h) => h.node ?? "", render: (h) => h.node || "不可用" },
    { key: "engine", title: "引擎", sort: (h) => engineName(h.engine), render: (h) => engineName(h.engine) },
    {
      key: "model",
      title: "模型",
      render: (h) => (h.engine === "codex" ? "协议不提供" : h.model || "不可用"),
    },
    {
      key: "session",
      title: "会话 ID",
      render: (h) =>
        h.session_id ? (
          <Copyable value={h.session_id} mono>
            {h.session_id.slice(0, 8)}…
          </Copyable>
        ) : (
          "不可用"
        ),
    },
    { key: "cat", title: "分类", sort: (h) => h.category ?? "", render: (h) => h.category || "不可用" },
    { key: "expl", title: "拒答说明", render: (h) => <Explain text={h.explanation} /> },
  ];

  return (
    <>
      <PageHeader
        title="合规审查"
        readout={
          <ReadingLine
            items={[
              { key: "hits", label: "命中", value: `${engineHits.length} 次` },
              { key: "accounts", label: "涉及账号", value: `${summary.length} 个` },
              { key: "fail", label: "节点失败", value: `${data?.failures.length ?? 0}` },
            ]}
          />
        }
        actions={
          <button type="button" className="btn" disabled={read.loading} onClick={read.reload}>
            {read.loading && data ? "刷新中…" : "刷新"}
          </button>
        }
      />
      <QueryBar canClear={!!engine || !!op} onClear={() => patch({ engine: undefined, op: undefined })}>
        <QueryChip
          label="时间"
          valueLabel={range.label}
          value={range.key}
          options={RANGE_OPTS}
          onPick={(v) =>
            pickRange(v === "custom" ? { range: "custom", from: range.from, to: range.to } : { range: v })
          }
          footer={(close) => (
            <CustomRange
              from={range.from ?? localISO()}
              to={range.to}
              onApply={(f, t) => {
                close();
                pickRange({ range: "custom", from: f, to: t });
              }}
            />
          )}
        />
        <QueryChip
          label="引擎"
          valueLabel={engine ? engineName(engine) : undefined}
          value={engine}
          options={ENGINE_OPTS}
          onPick={(v) => patch({ engine: v })}
          onClear={engine ? () => patch({ engine: undefined }) : undefined}
        />
        <QueryChip
          label="账号"
          valueLabel={op ? opLabel(op) : undefined}
          value={op}
          options={opOpts}
          onPick={(v) => patch({ op: v })}
          onClear={op ? () => patch({ op: undefined }) : undefined}
        />
      </QueryBar>

      {read.error !== undefined && <ErrorBar error={read.error} onRetry={read.reload} />}
      {data?.failures.map((f) => (
        <ErrorBar
          key={f.node_id}
          error={new Error(`节点 ${f.name} 没查到：${f.error}（其余节点的记录仍在下面）`)}
          onRetry={read.reload}
        />
      ))}
      {accounts.failed && (
        <p className="muted-line">
          <StatusMark tone="warn">账号信息没有读到，账号显示为原始登录名或 id。</StatusMark>
        </p>
      )}

      <section className="panel">
        <div className="panel-head">
          <h2>按账号汇总</h2>
          <span className="muted-line">点一条只看该账号的明细，再点取消</span>
        </div>
        <Table<SumRow>
          label="按账号汇总"
          columns={summaryCols}
          rows={data ? summary : read.error !== undefined ? [] : undefined}
          rowKey={(r) => r.key}
          selectedKey={op || null}
          onRowClick={(r) => patch({ op: op === r.key ? undefined : r.key })}
          emptyText="这段时间没有人触发官方分类器。"
        />
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>命中明细</h2>
          <span className="muted-line">
            {hits.length} 条{op ? ` · 只看 ${opLabel(op)}` : ""} · 每个节点最多取最近 200 条
          </span>
        </div>
        <DataGrid<Hit>
          label="命中明细"
          columns={hitCols}
          rows={data ? hits : []}
          rowKey={(h) => h.id}
          defaultSort={{ key: "time", dir: "desc" }}
          emptyText="这段时间内没有明细。"
          loading={!data && read.error === undefined}
        />
      </section>
    </>
  );
}

function Explain({ text }: { text?: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return <>不可用</>;
  const chars = Array.from(text);
  if (chars.length <= 36) return <>{text}</>;
  return (
    <button type="button" className="link explain" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
      {open ? text : `${chars.slice(0, 36).join("")}…`}
    </button>
  );
}

function CustomRange({ from, to, onApply }: { from: string; to: string; onApply: (f: string, t: string) => void }) {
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
