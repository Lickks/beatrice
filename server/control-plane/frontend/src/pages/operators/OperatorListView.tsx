// 账号列表页主体：关键数字、需要关注、搜索 / 视图 / 筛选工具栏、满宽账号表格（多选批量、拖到节点分组上迁移、键盘移动高亮）。
import { KeyboardEvent, MouseEvent, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ControlPlaneNode, ModelGroup } from "../../api";
import { useAuth } from "../../auth";
import { AccountLabel, accountName, accountSearchText, accountSpace } from "../../components/AccountLabel";
import { nodeStatus } from "../../components/NodeSelect";
import { useQuotaReset } from "../../components/QuotaReset";
import { EmptyState, Meter, RelTime, Section, Segmented, Stat, Stats, StatusDot, Toolbar, usePersistedState } from "../../components/ui";
import { IconCheck, IconSearch, IconServer, IconSpark, IconUsers } from "../../icons";
import {
  isAi,
  lifecycleLabel,
  lifecycleOf,
  lifecycleTone,
  QUOTA_TIGHT_PERCENT,
  sessionCountOf,
  sessionCountTotal,
  workspaceCount,
  type OperatorRow,
} from "../operatorShared";
import BulkBar from "./BulkBar";
import { dotTone } from "./data";

type View = "node" | "group" | "flat";
type KindFilter = "all" | "human" | "ai";
type StatusFilter = "all" | "active" | "suspended" | "archived";
type Group = { key: string; title: ReactNode; dropNodeId?: string; rows: OperatorRow[] };

const UNASSIGNED = "__unassigned";
const NO_GROUP = "__nogroup";

export default function OperatorListView({
  rows,
  nodes,
  groups,
  quotaPct,
  onOpen,
  onReload,
  onError,
  onDropNode,
}: {
  rows: OperatorRow[];
  nodes: ControlPlaneNode[];
  groups: ModelGroup[];
  /** 5 小时额度已用百分比（尽力而为取到的，没有就缺省） */
  quotaPct: Record<string, number>;
  onOpen: (id: string) => void;
  onReload: () => Promise<void>;
  onError: (text: string) => void;
  onDropNode: (operator: OperatorRow, nodeId: string) => void;
}) {
  const { token } = useAuth();
  const reset = useQuotaReset(token, onReload);
  const [view, setView] = usePersistedState<View>("accounts.view", "node");
  const [kind, setKind] = usePersistedState<KindFilter>("accounts.kind", "all");
  const [status, setStatus] = usePersistedState<StatusFilter>("accounts.status", "all");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState("");
  const [dragId, setDragId] = useState("");
  const [overKey, setOverKey] = useState("");
  const anchor = useRef("");
  const searchRef = useRef<HTMLInputElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  // 「/」聚焦搜索
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 刷新后丢掉已不存在的选择
  useEffect(() => {
    setPicked((cur) => {
      const next = new Set([...cur].filter((id) => rows.some((row) => row.id === id)));
      return next.size === cur.size ? cur : next;
    });
  }, [rows]);

  const nodeName = (row: OperatorRow) =>
    row.home_node_name || nodes.find((item) => item.id === row.home_node_id)?.name || row.home_node_id || "";

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (kind !== "all" && (kind === "ai") !== isAi(row)) return false;
      if (status !== "all" && lifecycleOf(row) !== status) return false;
      return !q || accountSearchText(row).includes(q);
    });
  }, [rows, kind, status, query]);

  const sections: Group[] = useMemo(() => {
    if (view === "flat") return [{ key: "all", title: null, rows: shown }];
    if (view === "group") {
      const out: Group[] = groups.map((group) => ({ key: group.id, title: group.name, rows: shown.filter((row) => row.model_group_id === group.id) }));
      const known = new Set(groups.map((group) => group.id));
      out.push({ key: NO_GROUP, title: "未挂组", rows: shown.filter((row) => !row.model_group_id || !known.has(row.model_group_id)) });
      return out.filter((section) => section.rows.length);
    }
    const out: Group[] = [];
    const lost = shown.filter((row) => !row.home_node_id);
    if (lost.length) out.push({ key: UNASSIGNED, title: <StatusDot tone="bad">未分配节点</StatusDot>, rows: lost });
    for (const node of nodes) {
      out.push({
        key: node.id,
        title: <StatusDot tone={dotTone(nodeStatus(node).tone)}>{node.name}</StatusDot>,
        dropNodeId: node.id,
        rows: shown.filter((row) => row.home_node_id === node.id),
      });
    }
    // 归属的节点已不在节点列表里
    const known = new Set(nodes.map((node) => node.id));
    for (const row of shown) {
      if (row.home_node_id && !known.has(row.home_node_id) && !out.some((s) => s.key === row.home_node_id)) {
        out.push({ key: row.home_node_id, title: <StatusDot tone="off">{nodeName(row)}</StatusDot>, rows: shown.filter((r) => r.home_node_id === row.home_node_id) });
      }
    }
    return out;
  }, [view, shown, groups, nodes]);

  const order = sections.filter((s) => !collapsed.has(s.key)).flatMap((s) => s.rows);
  const pickedRows = rows.filter((row) => picked.has(row.id));
  const dragging = rows.find((row) => row.id === dragId) || null;
  const showNodeCol = view !== "node";
  const showGroupCol = view !== "group";
  const colCount = 6 + (showNodeCol ? 1 : 0) + (showGroupCol ? 1 : 0);

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const click = (e: MouseEvent, row: OperatorRow) => {
    setCursor(row.id);
    if (e.shiftKey && anchor.current) {
      const a = order.findIndex((r) => r.id === anchor.current);
      const b = order.findIndex((r) => r.id === row.id);
      if (a >= 0 && b >= 0) {
        setPicked(new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.id)));
        return;
      }
    }
    anchor.current = row.id;
    if (e.ctrlKey || e.metaKey) toggle(row.id);
    else onOpen(row.id);
  };

  const onTableKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && picked.size) return setPicked(new Set());
    if (e.key === "Enter" && cursor && order.some((r) => r.id === cursor)) return onOpen(cursor);
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (!order.length) return;
    e.preventDefault();
    const at = order.findIndex((r) => r.id === cursor);
    const next = order[Math.max(0, Math.min(order.length - 1, at < 0 ? 0 : at + (e.key === "ArrowDown" ? 1 : -1)))];
    setCursor(next.id);
    tableRef.current?.querySelector(`[data-id="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
  };

  const sub = (row: OperatorRow): ReactNode => {
    if (!isAi(row)) return row.username;
    const e = row.employee;
    return (
      <>
        {accountSpace(row)}
        {e && <> · 所有者 {e.owner_name}</>}
        {e && !e.owner_ok && <> <span className="tag acc-warn">所有者已停用</span></>}
      </>
    );
  };

  const nodeCell = (row: OperatorRow) => {
    if (!row.home_node_id) return <StatusDot tone="bad">未分配节点</StatusDot>;
    const node = nodes.find((n) => n.id === row.home_node_id);
    return <StatusDot tone={node ? dotTone(nodeStatus(node).tone) : "off"}>{nodeName(row)}</StatusDot>;
  };

  const canDrop = (s: Group) => !!(dragging && s.dropNodeId && dragging.home_node_id !== s.dropNodeId);
  const toggleCollapse = (key: string) => setCollapsed((cur) => { const n = new Set(cur); if (!n.delete(key)) n.add(key); return n; });

  const ai = rows.filter(isAi).length;
  const unassigned = rows.filter((row) => !row.home_node_id);
  const tight = rows.filter((row) => (quotaPct[row.id] ?? 0) >= QUOTA_TIGHT_PERCENT);
  const todo = [
    { title: "未分配节点", rows: unassigned, note: () => "", reset: false },
    { title: "5 小时额度紧张", rows: tight, note: (row: OperatorRow) => `${quotaPct[row.id]}%`, reset: true },
  ].filter((group) => group.rows.length);

  const renderRow = (row: OperatorRow) => {
    const life = lifecycleOf(row);
    const running = sessionCountOf(row);
    const pct = quotaPct[row.id];
    const checked = picked.has(row.id);
    return (
      <tr
        key={row.id}
        data-id={row.id}
        className={`clickable${row.id === cursor ? " on" : ""}${checked ? " picked" : ""}${life !== "active" ? " dim" : ""}${row.id === dragId ? " dragging" : ""}`}
        draggable={view === "node"}
        onDragStart={(e) => { e.dataTransfer.setData("text/plain", row.id); e.dataTransfer.effectAllowed = "move"; setDragId(row.id); }}
        onDragEnd={() => { setDragId(""); setOverKey(""); }}
        onClick={(e) => click(e, row)}
      >
        <td className="ck-col" onClick={(e) => { e.stopPropagation(); anchor.current = row.id; setCursor(row.id); toggle(row.id); }}>
          <span className={`ck${checked ? " on" : ""}${picked.size ? " any" : ""}`} role="checkbox" aria-checked={checked} aria-label={`选择 ${accountName(row)}`} />
        </td>
        <td>
          <div className="cell-main">
            <span className={`ava${isAi(row) ? " ai" : ""}`}>{accountName(row).slice(0, 1).toUpperCase()}</span>
            <div className="acc-cell-id">
              <div className="acc-cell-name">
                <b title={row.username}>{accountName(row)}</b>
                {isAi(row) && <span className="tag info">数字员工</span>}
                {life !== "active" && <span className="tag">{lifecycleLabel(life)}</span>}
                {isAi(row) && !row.employee && <span className="tag">空间已删</span>}
              </div>
              <div className="cell-sub">{sub(row)}</div>
            </div>
          </div>
        </td>
        {showNodeCol && <td>{nodeCell(row)}</td>}
        {showGroupCol && <td>{row.model_group_name || <span className="tag" title="没挂模型分组，按默认分组算">默认分组</span>}</td>}
        <td>{pct !== undefined ? <Meter value={pct} fill warnAt={79} badAt={99} /> : <span className="faint" title="不限额，或归属节点读不到">—</span>}</td>
        <td className="r num">{running ? <span className="badge info">{running}</span> : <span className="faint">0</span>}</td>
        <td>{isAi(row) ? <span className="faint">不登录</span> : <RelTime value={row.last_login_at} empty="从未登录" />}</td>
        <td><span className={`badge ${{ ok: "ok", warn: "warn", bad: "danger", off: "neutral", info: "info" }[lifecycleTone(life)]}`}>{lifecycleLabel(life)}</span></td>
      </tr>
    );
  };

  return (
    <>
      <Stats>
        <Stat icon={<IconUsers />} label="账号" value={rows.length} sub={`真人 ${rows.length - ai} · 数字员工 ${ai}`} />
        <Stat icon={<IconCheck />} label="启用" value={rows.filter((row) => lifecycleOf(row) === "active").length} sub={`工作区 ${rows.reduce((sum, row) => sum + workspaceCount(row), 0)} 个`} />
        <Stat icon={<IconServer />} tone={unassigned.length ? "warn" : undefined} label="未分配节点" value={unassigned.length} sub={unassigned.length ? "需要分配后才能使用" : "已全部分配"} />
        <Stat icon={<IconSpark />} label="运行中会话" value={sessionCountTotal(rows)} />
      </Stats>

      {todo.length > 0 && (
        <Section title="需要关注" desc="点一个账号直接进入详情">
          {todo.map((group) => (
            <div className="acc-todo-group" key={group.title}>
              <h3 className="sub-title">{group.title} · {group.rows.length}</h3>
              <div className="acc-todo">
                {group.rows.slice(0, 8).map((row) => (
                  <span key={row.id} className="acc-todo-item">
                    <button type="button" className="secondary sm" onClick={() => onOpen(row.id)}>
                      <AccountLabel op={row} />{group.note(row) && <span className="muted"> {group.note(row)}</span>}
                    </button>
                    {group.reset && (
                      <button type="button" className="quiet sm" disabled={reset.busy} onClick={() => reset.ask([{ user_id: row.id, label: accountName(row) }])}>重置用量</button>
                    )}
                  </span>
                ))}
                {group.rows.length > 8 && <span className="muted">还有 {group.rows.length - 8} 个</span>}
              </div>
            </div>
          ))}
        </Section>
      )}
      {reset.dialog}

      <div className="acc-listing">
        <Toolbar end={<span className="toolbar-count">{shown.length === rows.length ? `共 ${rows.length} 个` : `筛出 ${shown.length} / ${rows.length}`}</span>}>
          <label className="input">
            <IconSearch />
            <input
              ref={searchRef}
              aria-label="搜索账号"
              placeholder="搜索账号、员工、空间或 Unix 身份"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); searchRef.current?.blur(); } }}
            />
          </label>
          <Segmented<View>
            value={view}
            onChange={setView}
            options={[{ value: "node", label: "按节点" }, { value: "group", label: "按分组" }, { value: "flat", label: "平铺" }]}
          />
          <select aria-label="账号类型" className={`acc-fsel${kind !== "all" ? " on" : ""}`} value={kind} onChange={(e) => setKind(e.target.value as KindFilter)}>
            <option value="all">全部类型</option>
            <option value="human">真人</option>
            <option value="ai">数字员工</option>
          </select>
          <select aria-label="账号状态" className={`acc-fsel${status !== "all" ? " on" : ""}`} value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
            <option value="all">全部状态</option>
            <option value="active">启用</option>
            <option value="suspended">已停用</option>
            <option value="archived">已归档</option>
          </select>
        </Toolbar>
        {view === "node" && <p className="acc-hint">按节点视图下，把账号拖到别的节点分组上即可迁移（未分配的拖上去即分配）。</p>}

        {sections.length ? (
          <div className="ltable" ref={tableRef} tabIndex={0} onKeyDown={onTableKey} aria-label="账号列表">
            <table>
              <thead>
                <tr>
                  <th className="ck-col" />
                  <th>账号</th>
                  {showNodeCol && <th>节点</th>}
                  {showGroupCol && <th>模型分组</th>}
                  <th>5 小时额度</th>
                  <th className="r">运行中会话</th>
                  <th>最近登录</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {sections.map((section) => {
                  const closed = collapsed.has(section.key);
                  const droppable = canDrop(section);
                  return [
                    section.title !== null && (
                      <tr
                        key={`g:${section.key}`}
                        className={`group-row clickable${droppable ? " can-drop" : ""}${overKey === section.key ? " over" : ""}`}
                        onClick={() => toggleCollapse(section.key)}
                        onDragOver={(e) => {
                          if (!droppable) return;
                          e.preventDefault();
                          setOverKey(section.key);
                        }}
                        onDragLeave={() => setOverKey((cur) => (cur === section.key ? "" : cur))}
                        onDrop={(e) => {
                          if (!droppable || !dragging || !section.dropNodeId) return;
                          e.preventDefault();
                          setOverKey("");
                          setDragId("");
                          onDropNode(dragging, section.dropNodeId);
                        }}
                      >
                        <td colSpan={colCount}>
                          <span className={`acc-caret${closed ? " closed" : ""}`} aria-hidden>▾</span>
                          {section.title}
                          <span className="n">{section.rows.length}</span>
                          {droppable && <span className="acc-drop-tip">松手即迁入这个节点</span>}
                        </td>
                      </tr>
                    ),
                    ...(closed ? [] : section.rows.map(renderRow)),
                  ];
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState>{rows.length ? "没有符合筛选条件的账号。" : "暂无账号。"}</EmptyState>
        )}

        {pickedRows.length > 0 && (
          <BulkBar token={token!} picked={pickedRows} nodes={nodes} groups={groups} onClear={() => setPicked(new Set())} onDone={onReload} onError={onError} />
        )}
      </div>
    </>
  );
}
