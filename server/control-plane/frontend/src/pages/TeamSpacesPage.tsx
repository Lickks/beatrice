// 团队空间：左边空间列表，右边选中空间的成员 / 数字员工 / 兜底操作。/teams/:spaceId 与 /teams 是同一个页面。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { getTeamSpace, listOperators, listTeamSpaces, type ControlPlaneOperator, type TeamSpaceDetail, type TeamSpaceSummary } from "../api";
import { useAuth } from "../auth";
import { EmptyState, PageHeader, Section, Stat, Stats } from "../components/ui";
import { IconRefresh } from "../icons";
import "../styles/accounts.css";
import "../styles/teams.css";
import { fmt, fmtCost } from "./insights/format";
import { message } from "./operatorShared";
import SpaceDetail from "./teams/SpaceDetail";
import SpaceList from "./teams/SpaceList";
import { hasRisk, spacePath } from "./teams/teamShared";

const REFRESH_MS = 30000;

export default function TeamSpacesPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const { spaceId: selectedId = "" } = useParams();
  const [spaces, setSpaces] = useState<TeamSpaceSummary[]>([]);
  const [operators, setOperators] = useState<ControlPlaneOperator[]>([]);
  const [detail, setDetail] = useState<TeamSpaceDetail | null>(null);
  const [detailErr, setDetailErr] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const detailSeq = useRef(0);

  const load = useCallback(async () => {
    if (!token) return;
    const mine = ++seq.current;
    setBusy(true);
    try {
      const [list, ops] = await Promise.all([listTeamSpaces(token), listOperators(token)]);
      if (mine !== seq.current) return;
      setSpaces(list);
      setOperators(ops);
      setError("");
    } catch (e) {
      if (mine === seq.current) setError(message(e));
    } finally {
      if (mine === seq.current) {
        setLoaded(true);
        setBusy(false);
      }
    }
  }, [token]);

  const loadDetail = useCallback(async () => {
    if (!token || !selectedId) return;
    const mine = ++detailSeq.current;
    try {
      const d = await getTeamSpace(token, selectedId);
      if (mine === detailSeq.current) {
        setDetail(d);
        setDetailErr("");
      }
    } catch (e) {
      if (mine === detailSeq.current) {
        setDetail(null);
        setDetailErr(message(e));
      }
    }
  }, [token, selectedId]);

  const reload = useCallback(() => void Promise.all([load(), loadDetail()]), [load, loadDetail]);

  useEffect(() => void load(), [load]);
  useEffect(() => {
    setDetail(null);
    setDetailErr("");
    void loadDetail();
  }, [loadDetail]);
  useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) reload(); }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  const orphans = useMemo(() => operators.filter((o) => o.kind === "ai" && o.employee === null), [operators]);
  const humans = useMemo(() => operators.filter((o) => o.kind !== "ai" && o.active), [operators]);
  const totals = useMemo(
    () => ({
      employees: spaces.reduce((a, s) => a + s.employee_count, 0),
      runs: spaces.reduce((a, s) => a + s.runs_7d, 0),
      failed: spaces.reduce((a, s) => a + s.failed_runs_7d, 0),
      tokens: spaces.reduce((a, s) => a + s.tokens_7d, 0),
      cost: spaces.reduce((a, s) => a + s.cost_7d, 0),
      risky: spaces.filter(hasRisk).length,
    }),
    [spaces],
  );

  return (
    <>
      <PageHeader
        title="团队空间"
        count={loaded ? spaces.length : undefined}
        busy={busy && loaded}
        actions={<button type="button" className="secondary" disabled={busy} onClick={reload}><IconRefresh />刷新</button>}
      />
      <div className={`acc-shell${selectedId ? " has-sel" : ""}`}>
        {token && (
          <SpaceList
            token={token}
            spaces={spaces}
            orphans={orphans}
            selectedId={selectedId}
            loaded={loaded}
            error={error}
            onSelect={(id) => navigate(spacePath(id))}
            onChanged={reload}
          />
        )}
        <section className="acc-detail">
          {selectedId && token ? (
            detail ? (
              <SpaceDetail
                key={detail.space.id}
                token={token}
                detail={detail}
                humans={humans}
                onChanged={reload}
                onBack={() => navigate("/teams")}
                onDeleted={() => { navigate("/teams", { replace: true }); void load(); }}
              />
            ) : detailErr ? (
              <div className="acc-pane">
                <EmptyState>读取团队空间失败：{detailErr}。可能已被删除，或链接不对。</EmptyState>
                <button type="button" className="secondary" onClick={() => navigate("/teams")}>回到团队空间列表</button>
              </div>
            ) : (
              <EmptyState loading />
            )
          ) : loaded ? (
            <div className="acc-summary">
              <Section>
                <Stats>
                  <Stat label="团队空间" value={spaces.length} sub={totals.risky ? `${totals.risky} 个有风险` : "没有风险"} />
                  <Stat label="数字员工" value={totals.employees} />
                  <Stat label="近 7 天运行" value={totals.runs} sub={totals.failed ? `${totals.failed} 次失败` : undefined} />
                  <Stat label="近 7 天 Token" value={fmt(totals.tokens)} />
                  <Stat label="近 7 天费用（美元）" value={fmtCost(totals.cost)} />
                  <Stat label="遗留员工" value={orphans.length} sub={orphans.length ? "在左侧列表顶部清理" : undefined} />
                </Stats>
              </Section>
              <p className="acc-pick-hint">← 从左侧选一个团队空间</p>
            </div>
          ) : (
            <EmptyState loading />
          )}
        </section>
      </div>
    </>
  );
}
