// 账号：左边列表，右边选中账号的完整详情。/operators/:name 与 /operators 是同一个页面，只是选中项不同。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { listModelGroups, listNodes, listOperators, listTokenQuotas, type ControlPlaneNode, type ModelGroup } from "../api";
import { useAuth } from "../auth";
import PasswordModal from "../components/PasswordModal";
import { EmptyState, PageHeader } from "../components/ui";
import { IconRefresh } from "../icons";
import "../styles/accounts.css";
import { message, operatorPath, type OperatorRow } from "./operatorShared";
import CreateOperatorModal from "./operators/CreateOperatorModal";
import NodeChangeDialog from "./operators/NodeChangeDialog";
import OperatorDetail from "./operators/OperatorDetail";
import OperatorList from "./operators/OperatorList";
import Summary from "./operators/Summary";
import { parseTab } from "./operators/types";

const REFRESH_MS = 30000;

export default function OperatorsPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const { name: selectedId = "" } = useParams();
  const [params] = useSearchParams();
  const tab = parseTab(params.get("tab"));

  const [rows, setRows] = useState<OperatorRow[]>([]);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [quotaPct, setQuotaPct] = useState<Record<string, number>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [rev, setRev] = useState(0);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null);
  const [nodeChange, setNodeChange] = useState<{ operator: OperatorRow; targetId: string } | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!token) return;
    const mine = ++seq.current;
    setBusy(true);
    try {
      const [ops, nodeRows, groupResult] = await Promise.all([
        listOperators(token),
        listNodes(token),
        listModelGroups(token).catch(() => ({ groups: [] as ModelGroup[] })),
      ]);
      if (mine !== seq.current) return;
      setRows(ops as OperatorRow[]);
      setNodes(nodeRows);
      setGroups(groupResult.groups || []);
      setError("");
      setLoaded(true);
    } catch (e) {
      if (mine === seq.current) setError(message(e));
      setLoaded(true);
    } finally {
      if (mine === seq.current) setBusy(false);
    }
    // 额度占比要跨节点扇出，慢，不挡列表；取不到就不显示紧张标记
    listTokenQuotas(token)
      .then((result) => {
        if (mine !== seq.current) return;
        const next: Record<string, number> = {};
        for (const row of result.operators || []) if (typeof row.token_quota_used_percent === "number") next[row.user_id] = row.token_quota_used_percent;
        setQuotaPct(next);
      })
      .catch(() => undefined);
  }, [token]);

  useEffect(() => void load(), [load]);
  useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const selected = useMemo(() => rows.find((row) => row.id === selectedId), [rows, selectedId]);
  const go = useCallback(
    (id: string, replace = false) => navigate(operatorPath(id, tab === "overview" || tab === "danger" ? undefined : tab), { replace }),
    [navigate, tab],
  );
  const onTab = (next: string) => navigate(operatorPath(selectedId, next === "overview" ? undefined : next), { replace: true });

  const missing = !!selectedId && loaded && !selected;

  return (
    <>
      <PageHeader
        title="账号"
        count={loaded ? rows.length : undefined}
        busy={busy && loaded}
        actions={
          <button type="button" className="secondary" disabled={busy} onClick={() => { void load(); setRev((n) => n + 1); }}>
            <IconRefresh />刷新
          </button>
        }
      />
      <div className={`acc-shell${selectedId ? " has-sel" : ""}`}>
        <OperatorList
          rows={rows}
          nodes={nodes}
          groups={groups}
          quotaPct={quotaPct}
          selectedId={selectedId}
          loaded={loaded}
          error={error}
          onSelect={go}
          onCreate={() => setCreating(true)}
          onReload={load}
          onError={setError}
          onDropNode={(operator, targetId) => setNodeChange({ operator, targetId })}
        />
        <section className="acc-detail">
          {selected && token ? (
            <OperatorDetail
              key={selected.id}
              token={token}
              operator={selected}
              nodes={nodes}
              groups={groups}
              tab={tab}
              rev={rev}
              onTab={onTab}
              onChanged={() => void load()}
              onBack={() => navigate("/operators")}
              onDeleted={() => { navigate("/operators", { replace: true }); void load(); }}
              onRequestNodeChange={(targetId) => setNodeChange({ operator: selected, targetId })}
            />
          ) : missing ? (
            <div className="acc-pane">
              <EmptyState>未找到账号（user_id: {selectedId}）。可能已被删除，或链接不对。</EmptyState>
              <button type="button" className="secondary" onClick={() => navigate("/operators")}>回到账号列表</button>
            </div>
          ) : selectedId ? (
            <EmptyState loading />
          ) : loaded ? (
            <Summary rows={rows} quotaPct={quotaPct} onSelect={go} />
          ) : (
            <EmptyState loading />
          )}
        </section>
      </div>

      {creating && token && (
        <CreateOperatorModal
          token={token}
          nodes={nodes}
          onClose={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false);
            void load();
            if (result.id) navigate(operatorPath(result.id));
            if (result.password) setCreated({ username: result.username, password: result.password });
            else setError("账号已创建，但服务端未返回一次性初始密码。请进入账号详情重置密码后再交付账号。");
          }}
        />
      )}
      {nodeChange && token && (
        <NodeChangeDialog
          token={token}
          operator={nodeChange.operator}
          nodes={nodes}
          targetId={nodeChange.targetId}
          onClose={() => setNodeChange(null)}
          onDone={({ started }) => {
            const id = nodeChange.operator.id;
            setNodeChange(null);
            setRev((n) => n + 1);
            void load();
            if (started) navigate(operatorPath(id, "migration"));
          }}
        />
      )}
      {created && <PasswordModal operator={created.username} password={created.password} onClose={() => setCreated(null)} />}
    </>
  );
}
