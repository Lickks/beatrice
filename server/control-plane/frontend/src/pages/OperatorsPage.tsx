import { FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  createOperator,
  listNodes,
  listOperators,
  type ControlPlaneNode,
  type ControlPlaneOperator,
} from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import NodeSelect from "../components/NodeSelect";
import PasswordModal from "../components/PasswordModal";
import { IconPlus, IconRefresh } from "../icons";

type OperatorRow = ControlPlaneOperator & {
  lifecycle?: string;
  unix_user?: string | null;
  unix_uid?: number | null;
  workspaces?: number;
  workspace_count?: number;
  sessions?: number;
  session_count?: number;
  last_login_at?: string | null;
};

function count(row: OperatorRow, ...keys: Array<keyof OperatorRow>): number {
  for (const key of keys) {
    const raw = row[key];
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

/**
 * 活会话数单独取值：心跳不再逐个 operator 探测 daemon，未采集时后端发 null。
 * 这种「不知道」要显示成「-」，不能借 count() 塌成 0 —— 那会把「没采集」谎报成
 * 「一个会话都没有」。
 */
function sessionCountOf(row: OperatorRow): number | null {
  for (const key of ["sessions", "session_count"] as const) {
    const raw = row[key];
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * 顶部统计卡片的会话合计：任一账号未采集（null）就不能把它当 0 求和，否则会把
 * 「没采集」系统性低估成「更少会话」，同一个把戏 sessionCountOf 上面已经防过一次。
 * 只要有一个未知，整个合计就显示「-」，全部已知才给出确切数字。
 */
function sessionCountTotal(rows: OperatorRow[]): string {
  const counts = rows.map(sessionCountOf);
  if (counts.some((value) => value === null)) return "-";
  return String(counts.reduce((sum: number, value) => sum + (value ?? 0), 0));
}

type KindFilter = "all" | "human" | "ai";

function isAi(row: OperatorRow): boolean {
  return row.kind === "ai";
}

function lifecycleOf(row: OperatorRow): string {
  return row.lifecycle || (row.active ? "active" : "suspended");
}

function lifecycleLabel(row: OperatorRow): string {
  const lifecycle = lifecycleOf(row);
  if (lifecycle === "archived") return "已归档";
  if (lifecycle === "suspended") return "已停用";
  return row.active ? "启用" : "停用";
}

export default function OperatorsPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<OperatorRow[]>([]);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [username, setUsername] = useState("");
  const [homeNodeId, setHomeNodeId] = useState("");
  const [err, setErr] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createdPassword, setCreatedPassword] = useState<{ operator: string; password: string } | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const shown = rows.filter((row) => kindFilter === "all" || (kindFilter === "ai") === isAi(row));

  const load = async () => {
    if (!token) return;
    setErr("");
    const [operators, nodeRows] = await Promise.all([listOperators(token), listNodes(token)]);
    setRows(operators);
    setNodes(nodeRows);
  };

  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [token]);

  const onCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setCreateBusy(true);
    setErr("");
    try {
      const created = await createOperator(token, {
        username: username.trim(),
        node_id: homeNodeId,
      });
      const oneTimePassword = created.password || created.initial_password;
      setUsername("");
      setHomeNodeId("");
      setCreateOpen(false);
      await load();
      if (!oneTimePassword) {
        setErr("账号已创建，但服务端未返回一次性初始密码。请进入账号详情重置密码后再交付账号。");
        return;
      }
      setCreatedPassword({
        operator: created.operator?.username || username.trim(),
        password: oneTimePassword,
      });
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">账号</h1>
        </div>
        <button className="secondary" onClick={() => load().catch((e: Error) => setErr(e.message))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}

      <div className="stats">
        <div className="stat-chip"><span className="stat-n">{rows.length}</span><span className="stat-l">账号</span></div>
        <div className="stat-chip"><span className="stat-n">{rows.filter(isAi).length}</span><span className="stat-l">数字员工</span></div>
        <div className="stat-chip"><span className="stat-n">{rows.filter((row) => lifecycleOf(row) === "active").length}</span><span className="stat-l">启用</span></div>
        <div className="stat-chip"><span className="stat-n">{rows.filter((row) => !row.home_node_id).length}</span><span className="stat-l">未分配节点</span></div>
        <div className="stat-chip"><span className="stat-n">{rows.reduce((sum, row) => sum + count(row, "workspaces", "workspace_count"), 0)}</span><span className="stat-l">工作区</span></div>
        <div className="stat-chip"><span className="stat-n">{sessionCountTotal(rows)}</span><span className="stat-l">会话</span></div>
      </div>

      <div className="row" style={{ margin: ".9rem 0" }}>
        <button onClick={() => setCreateOpen(true)}><IconPlus />新建账号</button>
        <select aria-label="账号类型" value={kindFilter} onChange={(event) => setKindFilter(event.target.value as KindFilter)}>
          <option value="all">全部类型</option>
          <option value="human">真人</option>
          <option value="ai">数字员工</option>
        </select>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>账号</th><th>类型</th><th>状态</th><th>归属节点</th><th>模型分组</th><th>Unix 身份</th><th>工作区</th>
              <th>会话</th><th>最近登录</th><th>创建时间</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((operator) => {
              const node = nodes.find((item) => item.id === operator.home_node_id);
              const lifecycle = lifecycleOf(operator);
              return (
                <tr key={operator.id}>
                  <td><Link className="link" to={`/operators/${encodeURIComponent(operator.id)}`}>{operator.username}</Link></td>
                  <td>{isAi(operator) ? <span className="badge neutral">数字员工</span> : "真人"}</td>
                  <td><span className={`badge ${lifecycle === "active" ? "ok" : lifecycle === "archived" ? "warn" : "neutral"}`}>{lifecycleLabel(operator)}</span></td>
                  <td>
                    {operator.home_node_id ? (
                      <Link className="link" to={`/nodes/${encodeURIComponent(operator.home_node_id)}`}>
                        {operator.home_node_name || node?.name || operator.home_node_id}
                      </Link>
                    ) : <span className="badge danger">未分配</span>}
                  </td>
                  <td>{operator.model_group_name || <span className="muted">未挂组</span>}</td>
                  <td className="muted">
                    {operator.unix_user ? `${operator.unix_user}(${operator.unix_uid ?? "?"})` : "未 provision"}
                  </td>
                  <td>{count(operator, "workspaces", "workspace_count")}</td>
                  <td>{sessionCountOf(operator) ?? "-"}</td>
                  <td className="muted">{operator.last_login_at || "-"}</td>
                  <td className="muted">{operator.created_at || "-"}</td>
                </tr>
              );
            })}
            {!shown.length && <tr><td colSpan={10}><div className="empty">暂无账号。</div></td></tr>}
          </tbody>
        </table>
      </div>

      <Modal
        open={createOpen}
        title="新建账号"
        onClose={() => setCreateOpen(false)}
        footer={<>
          <button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>取消</button>
          <button type="submit" form="create-operator-form" disabled={createBusy || !username.trim() || !homeNodeId}>
            {createBusy ? "创建中…" : "创建账号并生成密码"}
          </button>
        </>}
      >
        <form id="create-operator-form" onSubmit={onCreate}>
          <div className="form-section">
            <div className="form-section-title">账号信息</div>
            <label>
              账号
              <input autoFocus value={username} onChange={(event) => setUsername(event.target.value)} required autoComplete="off" placeholder="alice" />
            </label>
          </div>
          <div className="form-section">
            <div className="form-section-title">节点分配</div>
            <NodeSelect nodes={nodes} value={homeNodeId} onChange={setHomeNodeId} required />
          </div>
        </form>
      </Modal>

      {createdPassword && (
        <PasswordModal operator={createdPassword.operator} password={createdPassword.password} onClose={() => setCreatedPassword(null)} />
      )}
    </div>
  );
}
