// 账号列表（spec-A 3）。唯一主角：全部账号的归属与状态；唯一主动作：点一条进详情，或把账号拖到节点上迁移。
// 行的修饰键选择、按节点拖拽、键盘光标都需要行级事件，所以这里用页面内的局部表格，不用公用 Table。
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  assignOperatorNode,
  createOperator,
  listModelGroups,
  listNodes,
  listOperators,
  listRunningMigrations,
  listTokenQuotas,
  setOperatorModelGroup,
  type ControlPlaneNode,
  type ControlPlaneOperator,
  type ModelGroup,
  type TokenQuotaRow,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import {
  ErrorBar,
  ImpactBatch,
  ImpactSheet,
  Meter,
  Modal,
  OneTimeSecret,
  PageHeader,
  ReadingLine,
  RelTime,
  Segmented,
  StatusMark,
  useMediaQuery,
  usePersistedState,
  usePolling,
  useToast,
  type ImpactFailure,
  type ReadingItem,
} from "../../ui";
import { MigrationSheet, nodeHint } from "./Migration";
import { lifeCall, NodeSelect } from "./DetailDialogs";
import {
  displayName,
  fmtM,
  isAi,
  kindText,
  quotaMode,
  LIFE_TEXT,
  LIFE_TONE,
  lastLoginOf,
  lifeOf,
  nodeStatus,
  QUOTA_BAD_AT,
  QUOTA_WARN_AT,
  sessionsOf,
  subLine,
  workspacesOf,
  type Life,
} from "./model";
import "./operators.css";

type View = "node" | "group" | "flat";
type KindF = "all" | "human" | "ai";
type StatusF = "all" | "active" | "suspended" | "archived";
type ListData = { ops: ControlPlaneOperator[]; nodes: ControlPlaneNode[]; groups: ModelGroup[] };

type Group = {
  key: string;
  title: string | null;
  kind: "unassigned" | "node" | "orphan" | "group" | "unmounted" | "all";
  nodeId?: string;
  rows: ControlPlaneOperator[];
};

type Dlg =
  | { t: "batch-assign" }
  | { t: "batch-group" }
  | { t: "batch-suspend" }
  | { t: "drop-migrate"; op: ControlPlaneOperator; nodeId: string }
  | { t: "drop-assign"; op: ControlPlaneOperator; nodeId: string }
  | { t: "new" };

const ASSIGN_DISABLED =
  "所选账号都已有归属节点；换节点属于迁移，请到账号详情或把账号拖到别的节点上";

/** 批量停用的目标：真人 生命周期不是已停用，数字员工 生命周期不是已归档（spec-A 10.6）。 */
function suspendable(o: ControlPlaneOperator): boolean {
  const life = lifeOf(o);
  return isAi(o) ? life !== "archived" : life !== "suspended";
}

function matchesQuery(o: ControlPlaneOperator, q: string): boolean {
  if (!q) return true;
  const hay = [
    o.username,
    o.display_name,
    o.unix_user,
    o.employee?.name,
    o.employee?.space_name,
    o.employee?.owner_name,
    ...(o.team?.spaces.map((s) => s.name) ?? []),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return hay.includes(q);
}

function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

export function OperatorsPage() {
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const notify = useToast();
  const narrow = useMediaQuery("(max-width: 999px)");

  const [view, setView] = usePersistedState<View>("accounts.view", "node");
  const [kind, setKind] = usePersistedState<KindF>("accounts.kind", "all");
  const [status, setStatus] = usePersistedState<StatusF>("accounts.status", "all");
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [dlg, setDlg] = useState<Dlg | null>(null);
  const [pageError, setPageError] = useState<unknown>(null);
  const [secret, setSecret] = useState<{ title: string; secret: string; hint: string } | null>(null);
  const [sheetFailures, setSheetFailures] = useState<ImpactFailure[] | null>(null);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // 在途请求计数：「刷新」按钮显示「刷新中…」（usePolling 不暴露在途状态）。
  const [inflight, setInflight] = useState(0);
  const track = <T,>(fn: () => Promise<T>) => () => {
    setInflight((n) => n + 1);
    return fn().finally(() => setInflight((n) => n - 1));
  };

  const list = usePolling<ListData>(
    track(async () => {
      const [ops, nodes, groups] = await Promise.all([
        listOperators(token),
        listNodes(token),
        listModelGroups(token).then((g) => g.groups ?? [], () => [] as ModelGroup[]),
      ]);
      return { ops, nodes, groups };
    }),
    () => 30_000,
    [token]
  );
  const quotas = usePolling(track(() => listTokenQuotas(token)), () => 30_000, [token]);
  // 进行中的迁移：只用来禁用「同一账号已有迁移」的提交。
  const migs = usePolling(
    track(() => listRunningMigrations(token).then((r) => r.migrations)),
    (m) => (m && m.length > 0 ? 2000 : 60_000),
    [token]
  );

  const ops = list.data?.ops ?? [];
  const nodes = list.data?.nodes ?? [];
  const groups = list.data?.groups ?? [];
  // 节点读不到的额度不进表：该账号的额度列写「—」。
  const badNodes = new Set((quotas.data?.errors ?? []).map((e) => e.node_id));
  const quotaMap = new Map<string, TokenQuotaRow>();
  for (const r of quotas.data?.operators ?? []) {
    if (!(r.node_id && badNodes.has(r.node_id))) quotaMap.set(r.user_id, r);
  }
  const runningUsers = new Set((migs.data ?? []).map((m) => m.user_id));

  // 刷新后已不存在的记录从选择中移除。
  useEffect(() => {
    if (!list.data) return;
    const ids = new Set(list.data.ops.map((o) => o.id));
    setPicked((p) => {
      const next = new Set([...p].filter((id) => ids.has(id)));
      return next.size === p.size ? p : next;
    });
  }, [list.data]);

  // 「/」聚焦搜索（焦点在输入框里不触发）。
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "/" && !isEditable(e.target)) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const reloadAll = () => {
    list.reload();
    quotas.reload();
    migs.reload();
  };

  // ---------- 读数（spec-A 3.4） ----------
  const total = ops.length;
  const humans = ops.filter((o) => !isAi(o)).length;
  const agents = ops.filter(isAi).length;
  const active = ops.filter((o) => lifeOf(o) === "active").length;
  const unassigned = ops.filter((o) => !o.home_node_id);
  const wsSum = ops.reduce((s, o) => s + (workspacesOf(o) ?? 0), 0);
  const sessionVals = ops.map(sessionsOf);
  const sessSum = sessionVals.some((v) => v == null) ? "-" : sessionVals.reduce<number>((s, v) => s + (v ?? 0), 0);
  const readout: ReadingItem[] = [
    { key: "total", label: "账号", value: list.data ? total : "—" },
    { key: "kind", label: "真人 / 数字员工", value: list.data ? `${humans} / ${agents}` : "—" },
    { key: "active", label: "启用", value: list.data ? active : "—" },
    { key: "unassigned", label: "未分配节点", value: list.data ? unassigned.length : "—" },
    { key: "ws", label: "工作区", value: list.data ? wsSum : "—" },
    { key: "sess", label: "运行中会话", value: list.data ? sessSum : "—" },
  ];

  // ---------- 需要关注（spec-A 3.5） ----------
  const quotaTight = ops.filter((o) => (quotaMap.get(o.id)?.token_quota_used_percent ?? -1) >= 80);

  // ---------- 筛选与分组（spec-A 3.6 / 3.7） ----------
  const filtered = ops.filter(
    (o) =>
      (kind === "all" || (kind === "ai" ? isAi(o) : !isAi(o))) &&
      (status === "all" || lifeOf(o) === status) &&
      matchesQuery(o, query.trim().toLowerCase())
  );
  const groupsList = buildGroups(view, filtered, nodes, groups);
  const visibleRows = groupsList.filter((g) => !collapsed.has(g.key)).flatMap((g) => g.rows);
  const visibleIds = visibleRows.map((o) => o.id);
  const byId = new Map(ops.map((o) => [o.id, o]));
  const selectedOps = ops.filter((o) => picked.has(o.id));
  const dragged = dragId ? byId.get(dragId) : undefined;

  // ---------- 选择 ----------
  const togglePick = (id: string) =>
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const onRowClick = (o: ControlPlaneOperator, e: MouseEvent) => {
    setCursor(o.id);
    if (e.ctrlKey || e.metaKey) {
      togglePick(o.id);
      setAnchor(o.id);
      return;
    }
    if (e.shiftKey) {
      const from = visibleIds.indexOf(anchor ?? o.id);
      const to = visibleIds.indexOf(o.id);
      const [a, b] = from <= to ? [from, to] : [to, from];
      const range = visibleIds.slice(Math.max(0, a), b + 1);
      setPicked((p) => new Set([...p, ...range]));
      return;
    }
    navigate(`/operators/${o.id}`);
  };

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (visibleIds.length === 0) return;
      const i = cursor ? visibleIds.indexOf(cursor) : -1;
      const next = e.key === "ArrowDown" ? Math.min(visibleIds.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
      const id = visibleIds[next];
      setCursor(id);
      document.querySelector<HTMLElement>(`[data-op-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && cursor) {
      navigate(`/operators/${cursor}`);
    } else if (e.key === "Escape") {
      setPicked(new Set());
    }
  };

  // ---------- 拖拽迁移（仅按节点视图） ----------
  const canDrop = (g: Group) =>
    view === "node" && g.kind === "node" && !!dragged && dragged.home_node_id !== g.nodeId;

  const onGroupDragOver = (g: Group, e: DragEvent) => {
    if (!canDrop(g)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropKey !== g.key) setDropKey(g.key);
  };
  const onGroupDrop = (g: Group, e: DragEvent) => {
    e.preventDefault();
    const op = dragged;
    setDropKey(null);
    setDragId(null);
    if (!op || !canDrop(g) || !g.nodeId) return;
    setDlg(op.home_node_id ? { t: "drop-migrate", op, nodeId: g.nodeId } : { t: "drop-assign", op, nodeId: g.nodeId });
  };

  // ---------- 批量 ----------
  const runBatch = async (
    items: ControlPlaneOperator[],
    fn: (o: ControlPlaneOperator) => Promise<unknown>
  ): Promise<{ ok: number; failures: ImpactFailure[] }> => {
    let ok = 0;
    const failures: ImpactFailure[] = [];
    for (const o of items) {
      try {
        await fn(o);
        ok++;
      } catch (e) {
        failures.push({ name: o.username, reason: friendlyError(e) });
      }
    }
    setPicked(new Set());
    list.reload();
    return { ok, failures };
  };

  const reportBatch = (label: string, ok: number, failures: ImpactFailure[]) => {
    if (failures.length > 0) {
      notify({
        tone: "error",
        text: `${label}失败 ${failures.length} 个：${failures.map((f) => `${f.name}：${f.reason}`).join("；")}`,
      });
    }
    notify({ text: `${label}：成功 ${ok} 个${failures.length ? `，失败 ${failures.length} 个` : ""}` });
  };

  const assignTargets = selectedOps.filter((o) => !o.home_node_id);
  const groupTargets = selectedOps;
  const suspendTargets = selectedOps.filter(suspendable);
  const resumeTargets = selectedOps.filter((o) => lifeOf(o) !== "active");

  // ---------- 新建账号 ----------
  const pendingNav = useRef<(() => void) | null>(null);
  const [newName, setNewName] = useState("");
  const [newNode, setNewNode] = useState("");
  const [newBusy, setNewBusy] = useState(false);
  const [newErr, setNewErr] = useState<string | null>(null);
  const newTrim = newName.trim();

  const createAccount = async () => {
    setNewBusy(true);
    setNewErr(null);
    try {
      const r = await createOperator(token, { username: newTrim, node_id: newNode });
      setDlg(null);
      setNewName("");
      setNewNode("");
      list.reload();
      const created = r.operator?.id;
      const password = r.password ?? r.initial_password;
      const go = () => created && navigate(`/operators/${created}`);
      if (password) {
        setSecret({ title: `账号 ${newTrim} 的初始密码`, secret: password, hint: `账号：${newTrim}。新密码只显示这一次。` });
        pendingNav.current = go;
      } else {
        setPageError(new Error("账号已创建，但服务端未返回一次性初始密码。请进入账号详情重置密码后再交付账号。"));
        go();
      }
    } catch (e) {
      setNewErr(friendlyError(e));
    } finally {
      setNewBusy(false);
    }
  };

  return (
    <div className="ops">
      <PageHeader
        title="账号"
        count={list.data ? total : undefined}
        readout={<ReadingLine items={readout} />}
        actions={
          <>
            <button type="button" className="btn" onClick={reloadAll} disabled={inflight > 0}>
              {inflight > 0 ? "刷新中…" : "刷新"}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setDlg({ t: "new" })}>
              新建账号
            </button>
          </>
        }
      />
      {list.error != null && <ErrorBar error={list.error} onRetry={list.reload} />}
      {pageError != null && <ErrorBar error={pageError} />}

      {(unassigned.length > 0 || quotaTight.length > 0) && (
        <section className="attn" aria-label="需要关注">
          <div className="attn-head">
            <h2>需要关注</h2>
            <span className="muted">点一个账号直接进入详情</span>
          </div>
          {unassigned.length > 0 && (
            <AttnGroup
              title="未分配节点"
              items={unassigned.map((o) => ({ id: o.id, text: o.username }))}
              onOpen={(id) => navigate(`/operators/${id}`)}
            />
          )}
          {quotaTight.length > 0 && (
            <AttnGroup
              title="5 小时额度紧张"
              items={quotaTight.map((o) => ({
                id: o.id,
                text: `${o.username} ${Math.round(quotaMap.get(o.id)?.token_quota_used_percent ?? 0)}%`,
              }))}
              onOpen={(id) => navigate(`/operators/${id}`)}
            />
          )}
        </section>
      )}

      <div className="ops-bar">
        <input
          ref={searchRef}
          className="input ops-search"
          placeholder="搜索账号 / 员工 / 空间 / Unix 身份，按 / 聚焦"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setQuery("");
              e.currentTarget.blur();
            }
          }}
        />
        <Segmented
          label="视图"
          value={view}
          options={[
            { value: "node", label: "按节点" },
            { value: "group", label: "按分组" },
            { value: "flat", label: "平铺" },
          ]}
          onChange={(v) => setView(v)}
        />
        <Segmented
          label="类型"
          value={kind}
          options={[
            { value: "all", label: "全部类型" },
            { value: "human", label: "真人" },
            { value: "ai", label: "数字员工" },
          ]}
          onChange={(v) => setKind(v)}
        />
        <Segmented
          label="状态"
          value={status}
          options={[
            { value: "all", label: "全部状态" },
            { value: "active", label: "启用" },
            { value: "suspended", label: "已停用" },
            { value: "archived", label: "已归档" },
          ]}
          onChange={(v) => setStatus(v)}
        />
        <span className="muted ops-count">
          {list.data
            ? filtered.length === total
              ? `共 ${total} 个`
              : `筛出 ${filtered.length} / ${total}`
            : "加载中…"}
        </span>
      </div>
      {view === "node" && (
        <p className="ops-hint muted">按节点视图下，把账号拖到别的节点分组上即可迁移（未分配的拖上去即分配）。</p>
      )}

      {picked.size > 0 && (
        <div className="ops-batch" role="toolbar" aria-label="批量操作">
          <span className="ops-batch-count">{picked.size} 个已选</span>
          <button
            type="button"
            className="btn"
            disabled={assignTargets.length === 0}
            title={assignTargets.length === 0 ? ASSIGN_DISABLED : undefined}
            onClick={() => setDlg({ t: "batch-assign" })}
          >
            分配节点
          </button>
          <button type="button" className="btn" onClick={() => setDlg({ t: "batch-group" })}>
            模型分组
          </button>
          <button
            type="button"
            className="btn"
            disabled={suspendTargets.length === 0}
            onClick={() => setDlg({ t: "batch-suspend" })}
          >
            停用
          </button>
          <button
            type="button"
            className="btn"
            disabled={resumeTargets.length === 0 || busy}
            onClick={async () => {
              setBusy(true);
              const { ok, failures } = await runBatch(resumeTargets, (o) => lifeCall(token, o.id, "resume"));
              setBusy(false);
              reportBatch("恢复启用", ok, failures);
            }}
          >
            恢复
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setPicked(new Set())}>
            取消
          </button>
        </div>
      )}

      <div
        className="ops-table-wrap table-wrap"
        tabIndex={0}
        onKeyDown={onListKey}
      >
        {list.data === undefined ? (
          list.error == null ? <div className="empty-state muted">加载中…</div> : null
        ) : total === 0 ? (
          <div className="empty-state muted">还没有账号</div>
        ) : filtered.length === 0 ? (
          <div className="empty-state muted">没有匹配的账号</div>
        ) : (
          <AccountTable
            view={view}
            narrow={narrow}
            groups={groupsList}
            quotaMap={quotaMap}
            nodes={nodes}
            picked={picked}
            cursor={cursor}
            collapsed={collapsed}
            expandedRows={expandedRows}
            dropKey={dropKey}
            dragged={dragged}
            canDrop={canDrop}
            runningUsers={runningUsers}
            onRowClick={onRowClick}
            onToggle={togglePick}
            onToggleAll={() => {
              const allOn = visibleIds.length > 0 && visibleIds.every((id) => picked.has(id));
              setPicked(allOn ? new Set() : new Set(visibleIds));
            }}
            onToggleGroup={(key) =>
              setCollapsed((c) => {
                const next = new Set(c);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })
            }
            onToggleExpand={(id) =>
              setExpandedRows((s) => {
                const next = new Set(s);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            onDragStart={(o, e) => {
              setDragId(o.id);
              e.dataTransfer.setData("text/plain", o.id);
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={() => {
              setDragId(null);
              setDropKey(null);
            }}
            onGroupDragOver={onGroupDragOver}
            onGroupDragLeave={(g) => {
              if (dropKey === g.key) setDropKey(null);
            }}
            onGroupDrop={onGroupDrop}
            setCursorId={setCursor}
          />
        )}
      </div>

      {dlg?.t === "batch-assign" && (
        <BatchAssign
          nodes={nodes}
          targets={assignTargets}
          skipped={selectedOps.length - assignTargets.length}
          onClose={() => setDlg(null)}
          onDone={async (nodeId) => {
            setBusy(true);
            const node = nodes.find((n) => n.id === nodeId);
            const { ok, failures } = await runBatch(assignTargets, (o) => assignOperatorNode(token, o.id, nodeId));
            setBusy(false);
            setDlg(null);
            reportBatch(`分配节点（${node?.name ?? ""}）`, ok, failures);
          }}
        />
      )}

      {dlg?.t === "batch-group" && (
        <BatchGroup
          groups={groups}
          onClose={() => setDlg(null)}
          onDone={async (groupId) => {
            setBusy(true);
            const { ok, failures } = await runBatch(groupTargets, (o) =>
              setOperatorModelGroup(token, o.id, groupId || null)
            );
            setBusy(false);
            setDlg(null);
            reportBatch("改模型分组", ok, failures);
          }}
        />
      )}

      {dlg?.t === "batch-suspend" && (
        <ImpactSheet
          open
          title="停用账号"
          onClose={() => {
            setSheetFailures(null);
            setDlg(null);
          }}
          busy={busy}
          who={<ImpactBatch noun="账号" names={suspendTargets.map((o) => o.username)} />}
          what="登录与节点票刷新"
          undo="可随时恢复启用"
          now={busy ? "处理中" : sheetFailures ? "已完成，有失败" : "未开始"}
          failures={sheetFailures ?? undefined}
          primary={
            sheetFailures
              ? { label: "完成", onClick: () => { setSheetFailures(null); setDlg(null); } }
              : { label: "确认停用", danger: true, onClick: async () => {
                  setBusy(true);
                  const { ok, failures } = await runBatch(suspendTargets, (o) =>
                    lifeCall(token, o.id, "suspend")
                  );
                  setBusy(false);
                  notify({ text: `停用：成功 ${ok} 个${failures.length ? `，失败 ${failures.length} 个` : ""}` });
                  if (failures.length > 0) setSheetFailures(failures);
                  else setDlg(null);
                } }
          }
        >
          <p>停用后禁止登录和节点票刷新，可随时恢复启用。</p>
          {suspendTargets.some(isAi) && (
            <p>其中的数字员工会被归档，并取消它们在团队里排队和进行中的运行。</p>
          )}
        </ImpactSheet>
      )}

      {dlg?.t === "drop-migrate" && (
        <MigrationSheet
          token={token}
          user={dlg.op}
          nodes={nodes}
          running={runningUsers.has(dlg.op.id)}
          initialTarget={dlg.nodeId}
          onClose={() => setDlg(null)}
          onStarted={reloadAll}
        />
      )}

      {dlg?.t === "drop-assign" && (
        <DropAssign
          token={token}
          op={dlg.op}
          nodes={nodes}
          nodeId={dlg.nodeId}
          onClose={() => setDlg(null)}
          onDone={() => {
            setDlg(null);
            reloadAll();
          }}
        />
      )}

      {dlg?.t === "new" && (
        <Modal
          open
          title="新建账号"
          onClose={() => !newBusy && setDlg(null)}
          busy={newBusy}
          footer={
            <>
              <button type="button" className="btn" disabled={newBusy} onClick={() => setDlg(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={newBusy || !newTrim || !newNode || nodes.length === 0}
                onClick={() => void createAccount()}
              >
                {newBusy ? "创建中…" : "创建账号并生成密码"}
              </button>
            </>
          }
        >
          <p>这里建的是真人账号。数字员工在团队空间里由成员创建，不在这里建。</p>
          <label className="field">
            <span>账号</span>
            <input
              className="input"
              placeholder="alice"
              value={newName}
              disabled={newBusy}
              onChange={(e) => setNewName(e.target.value)}
            />
          </label>
          <label className="field">
            <span>节点</span>
            {nodes.length === 0 ? (
              <span className="step-error">■ 暂无节点，无法完成账号分配。</span>
            ) : (
              <select className="input" value={newNode} disabled={newBusy} onChange={(e) => setNewNode(e.target.value)}>
                <option value="">选择节点 ▾</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} · {nodeStatus(String(n.status)).label}
                  </option>
                ))}
              </select>
            )}
          </label>
          {nodeHint(nodes.find((n) => n.id === newNode)) && (
            <p className="step-hint">{nodeHint(nodes.find((n) => n.id === newNode))}</p>
          )}
          {newErr && <p className="step-error">■ {newErr}</p>}
        </Modal>
      )}

      <OneTimeSecret
        open={!!secret}
        title={secret?.title ?? ""}
        secret={secret?.secret ?? ""}
        hint={secret?.hint}
        onSaved={() => {
          setSecret(null);
          const go = pendingNav.current;
          pendingNav.current = null;
          go?.();
        }}
      />
    </div>
  );
}

/**
 * 5 小时额度列（口径与额度页统一）：不限写「不限」；有用量画条 + 「已用 / 上限」；
 * 跟随默认写「跟随默认 · 上限值」；节点读不到（无行）写「—」。
 */
function quotaCellOf(row: TokenQuotaRow | undefined): ReactNode {
  if (!row) return "—";
  const mode = quotaMode(row.token_quota_5h);
  if (mode === "unlimited") return "不限";
  const limit = row.token_quota_limit ?? null;
  const pct = row.token_quota_used_percent ?? null;
  const text =
    mode === "default"
      ? `跟随默认 · ${limit != null ? fmtM(limit) : "—"}`
      : `${fmtM(row.token_quota_used)} / ${limit != null ? fmtM(limit) : "不限"}`;
  return (
    <span className="quota-cell">
      {pct != null && <Meter label="" value={pct} warnAt={QUOTA_WARN_AT} badAt={QUOTA_BAD_AT} />}
      <span className="quota-text muted">{text}</span>
    </span>
  );
}

// ---------- 分组 ----------
function buildGroups(
  view: View,
  rows: ControlPlaneOperator[],
  nodes: ControlPlaneNode[],
  groups: ModelGroup[]
): Group[] {
  if (view === "flat") return [{ key: "all", title: null, kind: "all", rows }];
  if (view === "node") {
    const out: Group[] = [];
    const un = rows.filter((o) => !o.home_node_id);
    if (un.length) out.push({ key: "unassigned", title: "未分配节点", kind: "unassigned", rows: un });
    const known = new Set(nodes.map((n) => n.id));
    for (const n of nodes) {
      out.push({ key: `node:${n.id}`, title: n.name, kind: "node", nodeId: n.id, rows: rows.filter((o) => o.home_node_id === n.id) });
    }
    const orphanIds = [...new Set(rows.map((o) => o.home_node_id).filter((id): id is string => !!id && !known.has(id)))];
    for (const id of orphanIds) {
      const sample = rows.find((o) => o.home_node_id === id);
      out.push({
        key: `orphan:${id}`,
        title: sample?.home_node_name ?? id,
        kind: "orphan",
        rows: rows.filter((o) => o.home_node_id === id),
      });
    }
    return out;
  }
  const out: Group[] = [];
  const known = new Set(groups.map((g) => g.id));
  for (const g of groups) {
    const r = rows.filter((o) => o.model_group_id === g.id);
    if (r.length) out.push({ key: `group:${g.id}`, title: g.name, kind: "group", rows: r });
  }
  const none = rows.filter((o) => !o.model_group_id || !known.has(o.model_group_id));
  if (none.length) out.push({ key: "unmounted", title: "未挂组", kind: "unmounted", rows: none });
  return out;
}

// ---------- 表格 ----------
type ColDef = {
  key: string;
  title: string;
  prio: 1 | 2 | 3 | 4 | 5;
  views: View[] | "all";
  align?: "right";
  render: (o: ControlPlaneOperator) => ReactNode;
};

function AccountTable(p: {
  view: View;
  narrow: boolean;
  groups: Group[];
  quotaMap: Map<string, TokenQuotaRow>;
  nodes: ControlPlaneNode[];
  picked: Set<string>;
  cursor: string | null;
  collapsed: Set<string>;
  expandedRows: Set<string>;
  dropKey: string | null;
  dragged: ControlPlaneOperator | undefined;
  canDrop: (g: Group) => boolean;
  runningUsers: Set<string>;
  onRowClick: (o: ControlPlaneOperator, e: MouseEvent) => void;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onToggleGroup: (key: string) => void;
  onToggleExpand: (id: string) => void;
  onDragStart: (o: ControlPlaneOperator, e: DragEvent) => void;
  onDragEnd: () => void;
  onGroupDragOver: (g: Group, e: DragEvent) => void;
  onGroupDragLeave: (g: Group) => void;
  onGroupDrop: (g: Group, e: DragEvent) => void;
  setCursorId: (id: string) => void;
}) {
  const { view, narrow, quotaMap } = p;
  const cols: ColDef[] = [
    {
      key: "name",
      title: "账号",
      prio: 1,
      views: "all",
      render: (o) => (
        <span className="acc">
          <span className="acc-main">{displayName(o)}</span>
          {subLine(o) && <span className="acc-sub muted">{subLine(o)}</span>}
        </span>
      ),
    },
    { key: "kind", title: "类型", prio: 5, views: "all", render: (o) => kindText(o) },
    {
      key: "node",
      title: "节点",
      prio: 3,
      views: ["group", "flat"],
      render: (o) => o.home_node_name ?? (o.home_node_id ? o.home_node_id : "未分配节点"),
    },
    {
      key: "group",
      title: "模型分组",
      prio: 5,
      views: ["node", "flat"],
      render: (o) => o.model_group_name ?? "未挂组",
    },
    {
      key: "quota",
      title: "5 小时额度",
      prio: 4,
      views: "all",
      render: (o) => {
        return quotaCellOf(quotaMap.get(o.id));
      },
    },
    {
      key: "sess",
      title: "运行中会话",
      prio: 5,
      views: "all",
      align: "right",
      render: (o) => {
        const n = sessionsOf(o);
        return n ? <span className="num">{n}</span> : "—";
      },
    },
    {
      key: "last",
      title: "最近登录",
      prio: 5,
      views: "all",
      render: (o) => {
        const at = lastLoginOf(o);
        return isAi(o) ? "—" : at ? <RelTime value={at} /> : "从未";
      },
    },
    {
      key: "life",
      title: "状态",
      prio: 2,
      views: "all",
      render: (o) => {
        const life: Life = lifeOf(o);
        return <StatusMark tone={LIFE_TONE[life]}>{LIFE_TEXT[life]}</StatusMark>;
      },
    },
  ];
  const visible = cols.filter((c) => (c.views === "all" || c.views.includes(view)) && (!narrow || c.prio <= 4));
  const overflow = narrow ? cols.filter((c) => (c.views === "all" || c.views.includes(view)) && c.prio > 4) : [];
  const colCount = visible.length + 1 + (overflow.length ? 1 : 0);
  const allVisibleIds = p.groups.filter((g) => !p.collapsed.has(g.key)).flatMap((g) => g.rows.map((o) => o.id));
  const allOn = allVisibleIds.length > 0 && allVisibleIds.every((id) => p.picked.has(id));

  return (
    <table className="table ops-table" aria-label="账号列表">
      <thead>
        <tr>
          <th className="col-check">
            <input type="checkbox" aria-label="全选" checked={allOn} onChange={p.onToggleAll} />
          </th>
          {visible.map((c) => (
            <th key={c.key} className={c.align === "right" ? "align-right" : undefined}>
              {c.title}
            </th>
          ))}
          {overflow.length > 0 && <th className="col-more" aria-label="展开" />}
        </tr>
      </thead>
      <tbody>
        {p.groups.map((g) => {
          const isCollapsed = p.collapsed.has(g.key);
          const hintHere = p.dropKey === g.key && p.canDrop(g);
          return (
            <GroupRows key={g.key} g={g} isCollapsed={isCollapsed} hintHere={hintHere} colCount={colCount} p={p} visible={visible} overflow={overflow} />
          );
        })}
      </tbody>
    </table>
  );
}

function GroupRows({
  g,
  isCollapsed,
  hintHere,
  colCount,
  p,
  visible,
  overflow,
}: {
  g: Group;
  isCollapsed: boolean;
  hintHere: boolean;
  colCount: number;
  p: Parameters<typeof AccountTable>[0];
  visible: ColDef[];
  overflow: ColDef[];
}) {
  const hasHeader = g.title !== null;
  const node = g.kind === "node" ? p.nodes.find((n) => n.id === g.nodeId) : undefined;
  return (
    <>
      {hasHeader && (
        <tr
          className={`grp${hintHere ? " is-drop" : ""}`}
          onDragOver={(e) => p.onGroupDragOver(g, e)}
          onDragLeave={() => p.onGroupDragLeave(g)}
          onDrop={(e) => p.onGroupDrop(g, e)}
        >
          <td colSpan={colCount}>
            <button type="button" className="grp-toggle" aria-expanded={!isCollapsed} onClick={() => p.onToggleGroup(g.key)}>
              {isCollapsed ? "▸" : "▾"} {g.title}
            </button>
            <span className="muted"> {g.rows.length} 个</span>
            {node && (
              <span className="grp-status">
                <StatusMark tone={nodeStatus(String(node.status)).tone}>{nodeStatus(String(node.status)).label}</StatusMark>
              </span>
            )}
            {hintHere && (
              <span className="grp-hint">
                {p.dragged && !p.dragged.home_node_id ? "松手即分配到这个节点" : "松手即迁入这个节点"}
              </span>
            )}
          </td>
        </tr>
      )}
      {!isCollapsed &&
        g.rows.map((o) => {
          const isPicked = p.picked.has(o.id);
          const isCursor = p.cursor === o.id;
          const expanded = p.expandedRows.has(o.id);
          return (
            <FragmentRow
              key={o.id}
              o={o}
              isPicked={isPicked}
              isCursor={isCursor}
              visible={visible}
              overflow={overflow}
              expanded={expanded}
              colCount={colCount}
              draggable={p.view === "node"}
              p={p}
            />
          );
        })}
    </>
  );
}

function FragmentRow({
  o,
  isPicked,
  isCursor,
  visible,
  overflow,
  expanded,
  colCount,
  draggable,
  p,
}: {
  o: ControlPlaneOperator;
  isPicked: boolean;
  isCursor: boolean;
  visible: ColDef[];
  overflow: ColDef[];
  expanded: boolean;
  colCount: number;
  draggable: boolean;
  p: Parameters<typeof AccountTable>[0];
}) {
  return (
    <>
      <tr
        data-op-id={o.id}
        className={`is-row${isPicked ? " is-selected" : ""}${isCursor ? " is-cursor" : ""}`}
        draggable={draggable}
        onDragStart={(e) => p.onDragStart(o, e)}
        onDragEnd={p.onDragEnd}
        onClick={(e) => p.onRowClick(o, e)}
      >
        <td className="col-check" onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            aria-label={`选择 ${o.username}`}
            checked={isPicked}
            onChange={() => {
              p.onToggle(o.id);
              p.setCursorId(o.id);
            }}
          />
        </td>
        {visible.map((c) => (
          <td key={c.key} className={c.align === "right" ? "align-right" : undefined}>
            {c.render(o)}
          </td>
        ))}
        {overflow.length > 0 && (
          <td className="col-more" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="link" aria-expanded={expanded} onClick={() => p.onToggleExpand(o.id)}>
              {expanded ? "收起" : "展开"}
            </button>
          </td>
        )}
      </tr>
      {expanded && overflow.length > 0 && (
        <tr className="row-detail">
          <td colSpan={colCount}>
            {overflow.map((c) => (
              <div key={c.key} className="row-detail-item">
                <span className="muted">{c.title}</span>
                <span>{c.render(o)}</span>
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}

function AttnGroup({
  title,
  items,
  onOpen,
}: {
  title: string;
  items: { id: string; text: string }[];
  onOpen: (id: string) => void;
}) {
  const shown = items.slice(0, 8);
  return (
    <div className="attn-group">
      <span className="muted">{title}</span>
      {shown.map((it) => (
        <button key={it.id} type="button" className="btn attn-btn" onClick={() => onOpen(it.id)}>
          {it.text}
        </button>
      ))}
      {items.length > 8 && <span className="muted">还有 {items.length - 8} 个</span>}
    </div>
  );
}

// ---------- 单步对话框 ----------
function BatchAssign({
  nodes,
  targets,
  skipped,
  onClose,
  onDone,
}: {
  nodes: ControlPlaneNode[];
  targets: ControlPlaneOperator[];
  skipped: number;
  onClose: () => void;
  onDone: (nodeId: string) => void | Promise<void>;
}) {
  const [nodeId, setNodeId] = useState("");
  const [busy, setBusy] = useState(false);
  const node = nodes.find((n) => n.id === nodeId);
  return (
    <Modal
      open
      title="分配节点"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !nodeId || targets.length === 0}
            onClick={async () => {
              setBusy(true);
              await onDone(nodeId);
              setBusy(false);
            }}
          >
            {busy ? "处理中…" : "分配"}
          </button>
        </>
      }
    >
      <p>只对「未分配节点」的账号分配。</p>
      {skipped > 0 && <p className="muted">所选中另有 {skipped} 个账号已有归属节点，已跳过；换节点属于迁移，请到账号详情或拖到别的节点上。</p>}
      <NodeSelect nodes={nodes} value={nodeId} onChange={setNodeId} disabled={busy} />
      {nodeHint(node) && <p className="step-hint">{nodeHint(node)}</p>}
      <p className="muted">将分配 {targets.length} 个账号。</p>
    </Modal>
  );
}

function BatchGroup({
  groups,
  onClose,
  onDone,
}: {
  groups: ModelGroup[];
  onClose: () => void;
  onDone: (groupId: string) => void | Promise<void>;
}) {
  const [groupId, setGroupId] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      title="模型分组"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await onDone(groupId);
              setBusy(false);
            }}
          >
            {busy ? "处理中…" : "应用"}
          </button>
        </>
      }
    >
      <label className="field">
        <span>分组</span>
        <select className="input" value={groupId} disabled={busy} onChange={(e) => setGroupId(e.target.value)}>
          <option value="">不挂分组（按平台默认分组）</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </label>
    </Modal>
  );
}

function DropAssign({
  token,
  op,
  nodes,
  nodeId,
  onClose,
  onDone,
}: {
  token: string;
  op: ControlPlaneOperator;
  nodes: ControlPlaneNode[];
  nodeId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const notify = useToast();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const node = nodes.find((n) => n.id === nodeId);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await assignOperatorNode(token, op.id, nodeId);
      notify({ text: `已把 ${op.username} 分配到 ${node?.name ?? nodeId}` });
      onDone();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={`分配 ${op.username} 到节点`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void go()}>
            {busy ? "处理中…" : "分配"}
          </button>
        </>
      }
    >
      <p>只记录归属，不搬数据；用户之后在该节点上得到一个全新环境。</p>
      <p>
        {op.username} → {node?.name ?? nodeId}
      </p>
      {nodeHint(node) && <p className="step-hint">{nodeHint(node)}</p>}
      {err && <p className="step-error">■ {err}</p>}
    </Modal>
  );
}
