/**
 * 合规审查页 —— 谁被引擎侧的安全策略拦下过。
 *
 * 只观测，不做任何处置。上半是按人聚合的汇总，下半是命中明细：一个人连触发十几次的时候，
 * 流水账会把其他人挤出屏幕，所以先按人汇总；点汇总里的一行，明细只看该账号。
 *
 * 命中来自两条下行流（cc-mgr 与 codex app-server），逐节点存在各自的库里，
 * 由控制面扇出汇总（某个节点离线只会在页面上提示，其余节点的记录照常显示）。明细必须显示引擎：两侧的分类取值空间不通用，codex 那侧
 * 协议还不带模型名，不标引擎就读不懂那一行。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { Card, PageBody, PageHeader, Segmented } from "../components/ui";
import { IconRefresh } from "../icons";
import "../styles/insights.css";

type Hit = {
  id: string;
  operator: string;
  node: string;
  session_id: string;
  engine: string;
  category: string;
  explanation: string;
  model: string;
  created_at: string;
};

const ENGINE_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };

type Row = {
  operator: string;
  operator_id: string;
  total_hits: number;
  recent_hits: number;
  last_hit_at: string;
};

type Overview = {
  days: number;
  per_operator: Row[];
  hits: Hit[];
  failures: { node_id: string; name: string; error: string }[];
};

const RANGES = [
  { days: 7, label: "近 7 天" },
  { days: 30, label: "近 30 天" },
  { days: 0, label: "全部" },
];

function engineLabel(engine: string): string {
  // 空串 = 补 engine 列之前写进来的老行，那时确实没记，别硬猜成 Claude。
  return ENGINE_LABELS[engine] || engine || "未记录";
}

function time(value: string): string {
  if (!value) return "不可用";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString("zh-CN", { hour12: false });
}

const SUM_COLS = "1.4fr 100px 100px 1.4fr 1.4fr";
const HIT_COLS = "150px 110px 110px 80px 1.2fr 1.4fr 110px 2fr";

export default function CompliancePage() {
  const { token } = useAuth();
  const [days, setDays] = useState(7);
  const [engine, setEngine] = useState("");
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState("");

  const load = useCallback(
    async (window: number) => {
      if (!token) return;
      setLoading(true);
      try {
        setData(await rpc<Overview>(token, "admin_compliance_overview", { days: window }));
        setError("");
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setLoading(false);
      }
    },
    [token]
  );

  useEffect(() => {
    void load(days);
  }, [load, days]);

  const hits = useMemo(
    () => (data?.hits || []).filter((hit) => !engine || hit.engine === engine),
    [data, engine]
  );
  // 选了引擎就按该引擎的明细重算汇总；累计是全引擎口径，筛选时不显示。
  const rows = useMemo(() => {
    const base = data?.per_operator || [];
    if (!engine) return base;
    return base
      .map((row) => {
        const own = hits.filter((hit) => hit.operator === row.operator);
        return { ...row, recent_hits: own.length, last_hit_at: own[0]?.created_at || "" };
      })
      .filter((row) => row.recent_hits > 0);
  }, [data, engine, hits]);
  const shown = open ? hits.filter((hit) => hit.operator === open) : hits;
  const rangeLabel = RANGES.find((item) => item.days === days)?.label;

  return (
    <>
      <PageHeader
        title="合规审查"
        actions={
          <button className="icon-btn" disabled={loading} onClick={() => void load(days)} title="刷新" type="button">
            <IconRefresh />
          </button>
        }
      />
      <PageBody>
        <div className="ins-bar">
          <Segmented
            value={String(days)}
            onChange={(v) => setDays(Number(v))}
            options={RANGES.map((item) => ({ value: String(item.days), label: item.label }))}
          />
          <Segmented
            value={engine}
            onChange={setEngine}
            options={[
              { value: "", label: "全部引擎" },
              { value: "claude", label: "Claude" },
              { value: "codex", label: "Codex" },
            ]}
          />
        </div>

        {error && <div className="err">{error}</div>}
        {(data?.failures || []).map((item) => (
          <div className="err" key={item.node_id}>
            节点 {item.name} 没查到：{item.error}（其余节点的记录仍在下面）
          </div>
        ))}

        <Card pad={false} className="grid ins-grid">
          <div className="sec-t">按账号汇总</div>
          <div className="gr th" style={{ gridTemplateColumns: SUM_COLS }}>
            <span>账号</span>
            <span className="r">{rangeLabel}</span>
            <span className="r">累计</span>
            <span>最近命中分类</span>
            <span>最近一次命中</span>
          </div>
          {rows.length === 0 && (
            <div className="ins-empty">{loading ? "加载中…" : "这段时间没有人触发官方分类器。"}</div>
          )}
          {rows.map((row) => {
            const latest = (data?.hits || []).find(
              (hit) => hit.operator === row.operator && (!engine || hit.engine === engine)
            );
            return (
              <div
                className={`gr clickable${open === row.operator ? " on" : ""}`}
                key={row.operator}
                style={{ gridTemplateColumns: SUM_COLS }}
                onClick={() => setOpen(open === row.operator ? "" : row.operator)}
                title="点一下只看该账号的明细，再点取消"
                role="button"
                tabIndex={0}
                onKeyDown={(e) => e.key === "Enter" && setOpen(open === row.operator ? "" : row.operator)}
              >
                <div className="name"><div className="t"><b>{row.operator}</b></div></div>
                <span className="c r">
                  <span className={row.recent_hits > 3 ? "badge danger" : "badge warn"}>{row.recent_hits}</span>
                </span>
                <span className="c r num">{engine ? "—" : row.total_hits}</span>
                <span className="c">{latest?.category || "不可用"}</span>
                <span className="c num">{time(row.last_hit_at)}</span>
              </div>
            );
          })}
        </Card>

        <Card pad={false} className="grid ins-grid wide">
          <div className="sec-t">
            命中明细
            {open && (
              <span className="ins-sub">
                只看 {open} · <a href="#all" onClick={(e) => { e.preventDefault(); setOpen(""); }}>显示全部</a>
              </span>
            )}
          </div>
          <div className="gr th" style={{ gridTemplateColumns: HIT_COLS }}>
            <span>时间</span>
            <span>账号</span>
            <span>节点</span>
            <span>引擎</span>
            <span>模型</span>
            <span>会话 ID</span>
            <span>分类</span>
            <span>拒答说明</span>
          </div>
          {shown.length === 0 && <div className="ins-empty">{loading ? "加载中…" : "这段时间内没有明细。"}</div>}
          {shown.map((hit) => (
            <div className="gr" key={hit.id} style={{ gridTemplateColumns: HIT_COLS }}>
              <span className="c num">{time(hit.created_at)}</span>
              <span className="c v">{hit.operator}</span>
              <span className="c">{hit.node}</span>
              <span className="c">{engineLabel(hit.engine)}</span>
              <span className="c">{hit.model || (hit.engine === "codex" ? "协议不提供" : "不可用")}</span>
              <span className="c mono" title={hit.session_id}>{hit.session_id}</span>
              <span className="c">{hit.category}</span>
              <span className="c wrap">{hit.explanation || "不可用"}</span>
            </div>
          ))}
        </Card>
      </PageBody>
    </>
  );
}
