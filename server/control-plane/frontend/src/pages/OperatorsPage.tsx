import { FormEvent, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  assignOperatorNode,
  createOperator,
  listModelGroups,
  listNodes,
  listOperators,
  resetOperatorPassword,
  setOperatorModelGroup,
  type ControlPlaneNode,
  type ControlPlaneOperator,
  type ModelGroup,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import NodeSelect from "../components/NodeSelect";
import { time } from "../components/nodeResources";
import PasswordModal from "../components/PasswordModal";
import { PageBody, PageHeader, Segmented, SidePanel, StatusDot, toast } from "../components/ui";
import { IconPlus, IconRefresh, IconSearch } from "../icons";
import "../styles/accounts.css";
import {
  CONFIRM_BODY,
  LIFECYCLE_DONE,
  lifecycleLabel,
  lifecycleOf,
  lifecycleTone,
  message,
  operatorPath,
  setOperatorLifecycle,
  type LifecycleTarget,
} from "./operatorShared";

type OperatorRow = ControlPlaneOperator & {
  lifecycle?: string;
  workspaces?: number;
  sessions?: number;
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
 * 页头的会话合计：任一账号未采集（null）就不能把它当 0 求和，否则会把
 * 「没采集」系统性低估成「更少会话」，同一个把戏 sessionCountOf 上面已经防过一次。
 * 只要有一个未知，整个合计就显示「-」，全部已知才给出确切数字。
 */
function sessionCountTotal(rows: OperatorRow[]): string {
  const counts = rows.map(sessionCountOf);
  if (counts.some((value) => value === null)) return "-";
  return String(counts.reduce((sum: number, value) => sum + (value ?? 0), 0));
}

type KindFilter = "all" | "human" | "ai";
type StatusFilter = "all" | "active" | "suspended" | "archived";
const NONE = "__none";
const COLS = "20px minmax(160px,1.6fr) 90px minmax(100px,1fr) minmax(100px,1fr) minmax(110px,1fr) 56px 56px 150px";

const isAi = (row: OperatorRow) => row.kind === "ai";
const fmtTime = (value: unknown) => (value ? time(value) : "-");
const unixLabel = (row: OperatorRow) => (row.unix_user ? `${row.unix_user}(${row.unix_uid ?? "?"})` : "未 provision");

type Batch = null | "suspend" | "assign" | "group";
type Confirm = null | "reset" | "suspend" | "archive";

export default function OperatorsPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [rows, setRows] = useState<OperatorRow[]>([]);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [username, setUsername] = useState("");
  const [homeNodeId, setHomeNodeId] = useState("");
  const [err, setErr] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createdPassword, setCreatedPassword] = useState<{ operator: string; password: string } | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [nodeFilter, setNodeFilter] = useState("all");
  const [groupFilter, setGroupFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [editing, setEditing] = useState<"" | "node" | "group">("");
  const [panelNodeId, setPanelNodeId] = useState("");
  const [batch, setBatch] = useState<Batch>(null);
  const [batchNodeId, setBatchNodeId] = useState("");
  const [batchGroupId, setBatchGroupId] = useState("");
  const [resetResult, setResetResult] = useState<{ operator: string; password: string } | null>(null);

  const load = async () => {
    if (!token) return;
    setErr("");
    const [operators, nodeRows, groupList] = await Promise.all([
      listOperators(token),
      listNodes(token),
      listModelGroups(token).catch((e) => {
        setErr(message(e));
        return { groups: [] as ModelGroup[] };
      }),
    ]);
    setRows(operators);
    setNodes(nodeRows);
    setGroups(groupList.groups || []);
    setSelected((cur) => new Set([...cur].filter((id) => operators.some((row) => row.id === id))));
  };

  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [token]);

  const nodeName = (row: OperatorRow) =>
    row.home_node_name || nodes.find((item) => item.id === row.home_node_id)?.name || row.home_node_id || "";

  const byKind = useMemo(
    () => ({
      all: rows.length,
      human: rows.filter((row) => !isAi(row)).length,
      ai: rows.filter(isAi).length,
    }),
    [rows],
  );

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (kindFilter !== "all" && (kindFilter === "ai") !== isAi(row)) return false;
      if (statusFilter !== "all" && lifecycleOf(row) !== statusFilter) return false;
      if (nodeFilter === NONE ? !!row.home_node_id : nodeFilter !== "all" && row.home_node_id !== nodeFilter) return false;
      if (groupFilter === NONE ? !!row.model_group_id : groupFilter !== "all" && row.model_group_id !== groupFilter) return false;
      return !q || `${row.username} ${row.unix_user || ""}`.toLowerCase().includes(q);
    });
  }, [rows, kindFilter, statusFilter, nodeFilter, groupFilter, query]);

  const picked = shown.filter((row) => selected.has(row.id));
  const open = rows.find((row) => row.id === openId) || null;
  const allPicked = shown.length > 0 && picked.length === shown.length;
  const toggle = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const toggleAll = () => setSelected(allPicked ? new Set() : new Set(shown.map((row) => row.id)));
  const openRow = (id: string) => {
    setOpenId(id);
    setEditing("");
    setPanelNodeId("");
  };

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

  // 属性栏的单账号操作：与详情页同一套 RPC，成功 toast、失败进页面错误条。
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setErr("");
    try {
      await fn();
      toast(ok);
      await load();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };
  const setLifecycle = (row: OperatorRow, target: LifecycleTarget) =>
    act(() => setOperatorLifecycle(token!, row.id, target), LIFECYCLE_DONE[target]);

  // 批量：逐个调用，汇总成功 / 失败数。
  const runBatch = async (verb: string, targets: OperatorRow[], fn: (row: OperatorRow) => Promise<unknown>) => {
    setBusy(true);
    setErr("");
    let ok = 0;
    const failed: string[] = [];
    for (const row of targets) {
      try {
        await fn(row);
        ok += 1;
      } catch (e) {
        failed.push(`${row.username}：${message(e)}`);
      }
    }
    if (failed.length) setErr(`${verb}失败 ${failed.length} 个：\n${failed.join("\n")}`);
    toast(`${verb}：成功 ${ok} 个${failed.length ? `，失败 ${failed.length} 个` : ""}`);
    setBatch(null);
    setSelected(new Set());
    try {
      await load();
    } catch (e) {
      setErr(message(e));
    }
    setBusy(false);
  };

  const suspendable = picked.filter((row) => lifecycleOf(row) !== "suspended");
  const resumable = picked.filter((row) => lifecycleOf(row) !== "active");
  const unassigned = picked.filter((row) => !row.home_node_id);

  const filterSel = (on: boolean) => `fsel${on ? " on" : ""}`;
  const cur = open ? lifecycleOf(open) : "";

  return (
    <div>
      <PageHeader
        title="账号"
        count={rows.length}
        desc={`账号 ${rows.length} · 数字员工 ${byKind.ai} · 启用 ${rows.filter((row) => lifecycleOf(row) === "active").length} · 未分配节点 ${rows.filter((row) => !row.home_node_id).length} · 工作区 ${rows.reduce((sum, row) => sum + count(row, "workspaces", "workspace_count"), 0)} · 会话 ${sessionCountTotal(rows)}`}
        actions={
          <>
            <button className="secondary" onClick={() => load().catch((e: Error) => setErr(e.message))}>
              <IconRefresh />
              刷新
            </button>
            <button onClick={() => setCreateOpen(true)}>
              <IconPlus />
              新建账号
            </button>
          </>
        }
      />
      <div className="split">
        <div className="split-main">
          {err && <p className="err">{err}</p>}
          <PageBody>
            <div className="acc-tools">
              <Segmented<KindFilter>
                value={kindFilter}
                onChange={setKindFilter}
                options={[
                  { value: "all", label: `全部 ${byKind.all}` },
                  { value: "human", label: `真人 ${byKind.human}` },
                  { value: "ai", label: `数字员工 ${byKind.ai}` },
                ]}
              />
              <select aria-label="状态" className={filterSel(statusFilter !== "all")} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}>
                <option value="all">状态：全部</option>
                <option value="active">启用</option>
                <option value="suspended">已停用</option>
                <option value="archived">已归档</option>
              </select>
              <select aria-label="归属节点" className={filterSel(nodeFilter !== "all")} value={nodeFilter} onChange={(e) => setNodeFilter(e.target.value)}>
                <option value="all">节点：全部</option>
                <option value={NONE}>未分配</option>
                {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
              </select>
              <select aria-label="模型分组" className={filterSel(groupFilter !== "all")} value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
                <option value="all">模型分组：全部</option>
                <option value={NONE}>未挂组</option>
                {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
              </select>
              <label className="input">
                <IconSearch />
                <input aria-label="搜索账号" placeholder="搜索用户名 / Unix 身份" value={query} onChange={(e) => setQuery(e.target.value)} />
              </label>
            </div>

            <div className="card grid">
              <div className="gr th" style={{ gridTemplateColumns: COLS }}>
                <span
                  className={`ck${allPicked ? " on" : ""}`}
                  role="checkbox"
                  aria-checked={allPicked}
                  aria-label="全选"
                  tabIndex={0}
                  onClick={toggleAll}
                  onKeyDown={(e) => e.key === " " && (e.preventDefault(), toggleAll())}
                />
                <span>账号</span><span>状态</span><span>归属节点</span><span>模型分组</span><span>Unix 身份</span>
                <span>工作区</span><span>会话</span><span>最近登录</span>
              </div>
              {shown.map((row) => {
                const life = lifecycleOf(row);
                const checked = selected.has(row.id);
                return (
                  <div key={row.id} className={`gr clickable${row.id === openId ? " on" : ""}`} style={{ gridTemplateColumns: COLS }} onClick={() => openRow(row.id)}>
                    <span
                      className={`ck${checked ? " on" : ""}`}
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={`选择 ${row.username}`}
                      tabIndex={0}
                      onClick={(e) => { e.stopPropagation(); toggle(row.id); }}
                      onKeyDown={(e) => e.key === " " && (e.preventDefault(), toggle(row.id))}
                    />
                    <div className="name">
                      <span className="ava">{row.username.slice(0, 1).toUpperCase()}</span>
                      <div className="t">
                        <b>{row.username}{isAi(row) && <span className="tag">数字员工</span>}</b>
                      </div>
                    </div>
                    <span><StatusDot tone={lifecycleTone(life)}>{lifecycleLabel(life)}</StatusDot></span>
                    <span className="c" onClick={(e) => row.home_node_id && e.stopPropagation()}>
                      {row.home_node_id ? (
                        <Link to={`/nodes/${encodeURIComponent(row.home_node_id)}`}>{nodeName(row)}</Link>
                      ) : (
                        <StatusDot tone="bad">未分配</StatusDot>
                      )}
                    </span>
                    <span className="c">{row.model_group_name || "未挂组"}</span>
                    <span className="c">{unixLabel(row)}</span>
                    <span className="c num">{count(row, "workspaces", "workspace_count")}</span>
                    <span className="c num">{sessionCountOf(row) ?? "-"}</span>
                    <span className="c">{fmtTime(row.last_login_at)}</span>
                  </div>
                );
              })}
              {!shown.length && <div className="acc-empty">暂无账号。</div>}
            </div>
            <div className="pager"><span>共 {shown.length} 个{shown.length !== rows.length ? `（总 ${rows.length}）` : ""}</span></div>

            {picked.length > 0 && (
              <div className="bulk">
                <span>{picked.length} 个已选</span>
                <button
                  disabled={busy || !unassigned.length}
                  title={unassigned.length ? undefined : "所选账号都已有归属节点；换节点属于迁移，请到账号详情页操作"}
                  onClick={() => { setBatchNodeId(""); setBatch("assign"); }}
                >分配节点</button>
                <button disabled={busy} onClick={() => { setBatchGroupId(""); setBatch("group"); }}>改模型分组</button>
                <button disabled={busy || !suspendable.length} onClick={() => setBatch("suspend")}>停用</button>
                <button
                  disabled={busy || !resumable.length}
                  onClick={() => void runBatch("恢复启用", resumable, (row) => setOperatorLifecycle(token!, row.id, "active"))}
                >恢复启用</button>
                <button className="quiet" onClick={() => setSelected(new Set())}>取消</button>
              </div>
            )}
          </PageBody>
        </div>

        {open && (
          <SidePanel
            title={open.username}
            sub={`${isAi(open) ? "数字员工" : "真人"} · ${lifecycleLabel(cur)}`}
            onClose={() => setOpenId("")}
          >
            <div className="pl">
              <div className="pl-t">账号</div>
              <dl className="pr"><dt>类型</dt><dd>{isAi(open) ? <span className="tag">数字员工</span> : "真人"}</dd></dl>
              <dl className="pr"><dt>状态</dt><dd><StatusDot tone={lifecycleTone(cur)}>{lifecycleLabel(cur)}</StatusDot></dd></dl>
              <dl className="pr"><dt>最近登录</dt><dd>{fmtTime(open.last_login_at)}</dd></dl>
              <dl className="pr"><dt>创建时间</dt><dd>{fmtTime(open.created_at)}</dd></dl>
            </div>

            <div className="pl">
              <div className="pl-t">归属</div>
              <dl className="pr">
                <dt>归属节点</dt>
                <dd>
                  {open.home_node_id ? (
                    <>
                      <Link className="grow" to={`/nodes/${encodeURIComponent(open.home_node_id)}`}>{nodeName(open)}</Link>
                      <button className="lnk quiet" onClick={() => navigate(operatorPath(open.id, "node"))}>迁移</button>
                    </>
                  ) : (
                    <>
                      <StatusDot tone="bad">未分配</StatusDot>
                      <button className="lnk quiet" onClick={() => setEditing(editing === "node" ? "" : "node")}>{editing === "node" ? "取消" : "分配"}</button>
                    </>
                  )}
                </dd>
              </dl>
              {!open.home_node_id && editing === "node" && (
                <div className="pr-stack">
                  <NodeSelect nodes={nodes} value={panelNodeId} onChange={setPanelNodeId} required disabled={busy} />
                  <button
                    style={{ marginTop: 8 }}
                    disabled={busy || !panelNodeId}
                    onClick={() => void act(async () => { await assignOperatorNode(token!, open.id, panelNodeId); setEditing(""); }, "归属节点已更新")}
                  >分配到该节点</button>
                </div>
              )}
              <dl className="pr"><dt>Unix 身份</dt><dd className="mono">{unixLabel(open)}</dd></dl>
              <dl className="pr">
                <dt>模型分组</dt>
                <dd>
                  <span className="grow">{open.model_group_name || "未挂组"}</span>
                  <button className="lnk quiet" onClick={() => setEditing(editing === "group" ? "" : "group")}>{editing === "group" ? "取消" : "更改"}</button>
                </dd>
              </dl>
              {editing === "group" && (
                <div className="pr-stack">
                  <select
                    className="fsel"
                    style={{ width: "100%" }}
                    aria-label="模型分组"
                    disabled={busy}
                    value={open.model_group_id || ""}
                    onChange={(e) => {
                      const id = e.target.value;
                      void act(
                        async () => { await setOperatorModelGroup(token!, open.id, id || null); setEditing(""); },
                        id ? "模型分组已更新" : "已摘掉模型分组，该账号按平台默认分组算",
                      );
                    }}
                  >
                    <option value="">不挂分组（按平台默认分组）</option>
                    {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                  </select>
                </div>
              )}
              <dl className="pr"><dt>工作区</dt><dd className="num">{count(open, "workspaces", "workspace_count")}</dd></dl>
              <dl className="pr"><dt>会话</dt><dd className="num">{sessionCountOf(open) ?? "-"}</dd></dl>
            </div>

            <div className="pl">
              <div className="pl-t">操作</div>
              <div className="danger-list">
                {!isAi(open) && <button disabled={busy} onClick={() => setConfirm("reset")}>重置密码</button>}
                {cur !== "active" && <button disabled={busy} onClick={() => void setLifecycle(open, "active")}>恢复启用</button>}
                {cur !== "suspended" && <button disabled={busy} onClick={() => setConfirm("suspend")}>停用账号</button>}
                {cur !== "archived" && <button disabled={busy} onClick={() => setConfirm("archive")}>归档账号</button>}
              </div>
            </div>

            <div className="pl">
              <div className="pl-t">更多（到完整详情页）</div>
              <div className="danger-list">
                <button onClick={() => navigate(operatorPath(open.id, "node"))}>迁移到其它节点…</button>
                <button onClick={() => navigate(operatorPath(open.id, "workspace"))}>额度、代建工作区…</button>
                <button className="red" onClick={() => navigate(operatorPath(open.id, "danger"))}>数据清理、永久删除…</button>
              </div>
            </div>
            <div className="panel-foot">
              <Link to={operatorPath(open.id)}>查看全部</Link>
            </div>
          </SidePanel>
        )}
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

      <Modal
        open={batch === "assign"}
        title={`为 ${unassigned.length} 个账号分配节点`}
        onClose={() => setBatch(null)}
        footer={<>
          <button type="button" className="secondary" onClick={() => setBatch(null)} disabled={busy}>取消</button>
          <button
            type="button"
            disabled={busy || !batchNodeId}
            onClick={() => void runBatch("分配节点", unassigned, (row) => assignOperatorNode(token!, row.id, batchNodeId))}
          >{busy ? "处理中…" : "分配"}</button>
        </>}
      >
        <p className="bulk-hint">
          只对「未分配节点」的账号分配。
          {picked.length > unassigned.length && `所选中另有 ${picked.length - unassigned.length} 个已有归属节点，会跳过：换节点属于迁移（要搬数据），请到各账号的详情页操作。`}
        </p>
        <NodeSelect nodes={nodes} value={batchNodeId} onChange={setBatchNodeId} required />
      </Modal>

      <Modal
        open={batch === "group"}
        title={`为 ${picked.length} 个账号改模型分组`}
        onClose={() => setBatch(null)}
        footer={<>
          <button type="button" className="secondary" onClick={() => setBatch(null)} disabled={busy}>取消</button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runBatch("改模型分组", picked, (row) => setOperatorModelGroup(token!, row.id, batchGroupId || null))}
          >{busy ? "处理中…" : "应用"}</button>
        </>}
      >
        <label>
          分组
          <select value={batchGroupId} onChange={(e) => setBatchGroupId(e.target.value)}>
            <option value="">不挂分组（按平台默认分组）</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </label>
      </Modal>

      <ConfirmDialog
        open={batch === "suspend"}
        title={`停用 ${suspendable.length} 个账号？`}
        body={CONFIRM_BODY.suspend}
        confirmLabel="确认停用"
        danger
        busy={busy}
        onConfirm={() => void runBatch("停用", suspendable, (row) => setOperatorLifecycle(token!, row.id, "suspended"))}
        onCancel={() => setBatch(null)}
      />

      {open && (
        <>
          <ConfirmDialog
            open={confirm === "reset"}
            title={`重置 ${open.username} 的密码？`}
            body={CONFIRM_BODY.reset}
            confirmLabel="确认重置"
            busy={busy}
            onConfirm={() => {
              setConfirm(null);
              void act(async () => {
                const result = await resetOperatorPassword(token!, open.id);
                setResetResult({ operator: open.username, password: result.password || result.initial_password || "" });
              }, "密码已重置");
            }}
            onCancel={() => setConfirm(null)}
          />
          <ConfirmDialog
            open={confirm === "suspend"}
            title={`停用 ${open.username}？`}
            body={CONFIRM_BODY.suspend}
            confirmLabel="确认停用"
            danger
            busy={busy}
            onConfirm={() => { setConfirm(null); void setLifecycle(open, "suspended"); }}
            onCancel={() => setConfirm(null)}
          />
          <ConfirmDialog
            open={confirm === "archive"}
            title={`归档 ${open.username}？`}
            body={CONFIRM_BODY.archive}
            confirmLabel="确认归档"
            danger
            busy={busy}
            onConfirm={() => { setConfirm(null); void setLifecycle(open, "archived"); }}
            onCancel={() => setConfirm(null)}
          />
        </>
      )}

      {createdPassword && (
        <PasswordModal operator={createdPassword.operator} password={createdPassword.password} onClose={() => setCreatedPassword(null)} />
      )}
      {resetResult?.password && (
        <PasswordModal operator={resetResult.operator} password={resetResult.password} onClose={() => setResetResult(null)} />
      )}
    </div>
  );
}
