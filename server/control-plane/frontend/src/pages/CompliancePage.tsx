/**
 * 合规审查页 —— 谁被引擎侧的安全策略拦下过。
 *
 * 只观测，不做任何处置。默认按人聚合而不是流水账：一个人连触发十几次的时候，
 * 流水账会把其他人挤出屏幕，恰好把最该被看见的信息淹掉。点一行展开该账号的明细。
 *
 * 命中来自两条下行流（cc-mgr 与 codex app-server），逐节点存在各自的库里，
 * 由控制面扇出汇总。明细必须显示引擎：两侧的分类取值空间不通用，codex 那侧
 * 协议还不带模型名，不标引擎就读不懂那一行。
 */
import { useCallback, useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconRefresh } from "../icons";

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

export default function CompliancePage() {
  const { token } = useAuth();
  const [days, setDays] = useState(7);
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

  const rows = data?.per_operator || [];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">合规审查</h1>
          <p className="page-desc">
            引擎侧的安全策略拦下某一轮时，这里记一条：Claude 走 Anthropic 官方分类器，
            Codex 走 app-server 回的结构化拒答，两边的分类取值不通用，所以明细里标了引擎。
            注意其中一部分对用户本人也是
            <strong>无感的</strong>——被拦后客户端可能换个模型重来一遍，他只看到一个正常答案。
            账号级的处置（官方告警、风控、封号）走带外通道，这里看不到。
          </p>
        </div>
        <button
          className="icon-btn"
          disabled={loading}
          onClick={() => void load(days)}
          title="刷新"
          type="button"
        >
          <IconRefresh />
        </button>
      </div>

      <div className="range-presets" style={{ marginBottom: 16 }}>
        {RANGES.map((item) => (
          <button
            className={item.days === days ? "chip active" : "chip"}
            key={item.days}
            onClick={() => setDays(item.days)}
            type="button"
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && <div className="err">{error}</div>}
      {(data?.failures || []).map((item) => (
        <div className="err" key={item.node_id}>
          节点 {item.name} 没查到：{item.error}（其余节点的记录仍在下面）
        </div>
      ))}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>账号</th>
              <th>最近一次命中</th>
              <th>{RANGES.find((item) => item.days === days)?.label}</th>
              <th>累计</th>
              <th>最近命中分类</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td className="empty" colSpan={5}>
                  {loading ? "加载中…" : "这段时间没有人触发官方分类器。"}
                </td>
              </tr>
            )}
            {rows.map((row) => {
              const detail = (data?.hits || []).filter((hit) => hit.operator === row.operator);
              const expanded = open === row.operator;
              return [
                <tr
                  key={row.operator}
                  onClick={() => setOpen(expanded ? "" : row.operator)}
                  style={{ cursor: "pointer" }}
                >
                  <td>{row.operator}</td>
                  <td>{time(row.last_hit_at)}</td>
                  <td>
                    <span className={row.recent_hits > 3 ? "badge danger" : "badge warn"}>
                      {row.recent_hits}
                    </span>
                  </td>
                  <td>{row.total_hits}</td>
                  <td>{detail[0]?.category || "不可用"}</td>
                </tr>,
                expanded && (
                  <tr key={`${row.operator}-detail`}>
                    <td colSpan={5}>
                      {detail.length === 0 ? (
                        <div className="muted">这段时间内没有明细。</div>
                      ) : (
                        <table>
                          <thead>
                            <tr>
                              <th>时间</th>
                              <th>引擎</th>
                              <th>分类</th>
                              <th>模型</th>
                              <th>会话</th>
                              <th>节点</th>
                              <th>拒答说明</th>
                            </tr>
                          </thead>
                          <tbody>
                            {detail.map((hit) => (
                              <tr key={hit.id}>
                                <td>{time(hit.created_at)}</td>
                                <td>{engineLabel(hit.engine)}</td>
                                <td>{hit.category}</td>
                                <td>
                                  {hit.model ||
                                    (hit.engine === "codex" ? "协议不提供" : "不可用")}
                                </td>
                                <td>{hit.session_id}</td>
                                <td>{hit.node}</td>
                                <td className="muted">{hit.explanation || "不可用"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
