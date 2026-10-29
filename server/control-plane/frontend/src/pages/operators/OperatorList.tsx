// 左侧账号列表：搜索、视图（按节点 / 按模型分组 / 平铺）、筛选、多选批量、拖到节点分组上迁移。
import { MouseEvent, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ControlPlaneNode, ModelGroup } from "../../api";
import { useAuth } from "../../auth";
import { nodeStatus } from "../../components/NodeSelect";
import { downloadCsv, EmptyState, RelTime, Segmented, StatusDot, usePersistedState } from "../../components/ui";
import { IconDownload, IconPlus, IconSearch } from "../../icons";
import {
  isAi,
  lifecycleLabel,
  lifecycleOf,
  QUOTA_TIGHT_PERCENT,
  sessionCountOf,
  unixLabel,
  workspaceCount,
  type OperatorRow,
} from "../operatorShared";
import BulkBar from "./BulkBar";
import { dotTone, fmtTime } from "./data";

type View = "node" | "group" | "flat";
type KindFilter = "all" | "human" | "ai";
type StatusFilter = "all" | "active" | "suspended" | "archived";
type Section = { key: string; title: ReactNode; dropNodeId?: string; rows: OperatorRow[] };

const UNASSIGNED = "__unassigned";
const NO_GROUP = "__nogroup";

export default function OperatorList({
  rows,
  nodes,
  groups,
  quotaPct,
  selectedId,
  loaded,
  error,
  onSelect,
  onCreate,
  onReload,
  onError,
  onDropNode,
}: {
  rows: OperatorRow[];
  nodes: ControlPlaneNode[];
  groups: ModelGroup[];
  /** 5 小时额度已用百分比（尽力而为取到的，没有就缺省） */
  quotaPct: Record<string, number>;
  selectedId: string;
  loaded: boolean;
  error: string;
  onSelect: (id: string, replace?: boolean) => void;
  onCreate: () => void;
  onReload: () => Promise<void>;
  onError: (text: string) => void;
  onDropNode: (operator: OperatorRow, nodeId: string) => void;
}) {
  const { token } = useAuth();
  const [view, setView] = usePersistedState<View>("accounts.view", "node");
  const [kind, setKind] = usePersistedState<KindFilter>("accounts.kind", "all");
  const [status, setStatus] = usePersistedState<StatusFilter>("accounts.status", "all");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragId, setDragId] = useState("");
  const [overKey, setOverKey] = useState("");
  const anchor = useRef("");
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 「/」聚焦搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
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

  useEffect(() => {
    if (!selectedId) return;
    listRef.current?.querySelector(`[data-id="${CSS.escape(selectedId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedId, loaded]);

  const nodeName = (row: OperatorRow) =>
    row.home_node_name || nodes.find((item) => item.id === row.home_node_id)?.name || row.home_node_id || "";

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (kind !== "all" && (kind === "ai") !== isAi(row)) return false;
      if (status !== "all" && lifecycleOf(row) !== status) return false;
      return !q || `${row.username} ${row.display_name || ""} ${row.unix_user || ""}`.toLowerCase().includes(q);
    });
  }, [rows, kind, status, query]);

  const sections: Section[] = useMemo(() => {
    if (view === "flat") return [{ key: "all", title: null, rows: shown }];
    if (view === "group") {
      const out: Section[] = groups.map((group) => ({ key: group.id, title: group.name, rows: shown.filter((row) => row.model_group_id === group.id) }));
      const known = new Set(groups.map((group) => group.id));
      out.push({ key: NO_GROUP, title: "未挂组", rows: shown.filter((row) => !row.model_group_id || !known.has(row.model_group_id)) });
      return out.filter((section) => section.rows.length);
    }
    const out: Section[] = [];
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

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const click = (e: MouseEvent, row: OperatorRow) => {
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
    else onSelect(row.id);
  };

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && picked.size) return setPicked(new Set());
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (!order.length) return;
    e.preventDefault();
    const at = order.findIndex((r) => r.id === selectedId);
    const next = order[Math.max(0, Math.min(order.length - 1, at < 0 ? 0 : at + (e.key === "ArrowDown" ? 1 : -1)))];
    onSelect(next.id, true);
  };

  const exportCsv = () =>
    downloadCsv(
      `accounts-${new Date().toISOString().slice(0, 10)}`,
      ["账号", "类型", "状态", "归属节点", "模型分组", "Unix 身份", "工作区", "会话", "5 小时额度已用 %", "最近登录", "创建时间"],
      shown.map((row) => [
        row.username,
        isAi(row) ? "数字员工" : "真人",
        lifecycleLabel(lifecycleOf(row)),
        row.home_node_id ? nodeName(row) : "未分配",
        row.model_group_name || "未挂组",
        unixLabel(row),
        workspaceCount(row),
        sessionCountOf(row) ?? "",
        quotaPct[row.id] ?? "",
        fmtTime(row.last_login_at),
        fmtTime(row.created_at),
      ]),
    );

  const sub = (row: OperatorRow, aiNote: boolean) => {
    const parts: ReactNode[] = [];
    if (aiNote) parts.push("数字员工");
    if (view !== "node") parts.push(row.home_node_id ? nodeName(row) : "未分配节点");
    if (view !== "group") parts.push(row.model_group_name || "未挂组");
    if (!isAi(row)) parts.push(<span key="login">最近登录 <RelTime value={row.last_login_at} empty="从未" /></span>);
    return parts.map((part, i) => (i ? [<span key={`s${i}`} className="acc-sep">·</span>, part] : part));
  };

  const canDrop = (s: Section) => !!(dragging && s.dropNodeId && dragging.home_node_id !== s.dropNodeId);

  return (
    <aside className="acc-list">
      <div className="acc-list-head">
        <span className="acc-list-count">{shown.length === rows.length ? `共 ${rows.length} 个` : `筛出 ${shown.length} / ${rows.length}`}</span>
        <button type="button" className="quiet sm" title="导出当前筛选结果为 CSV" disabled={!shown.length} onClick={exportCsv}>
          <IconDownload />导出 CSV
        </button>
        <button type="button" className="sm" onClick={onCreate}><IconPlus />新建账号</button>
      </div>
      <div className="acc-list-tools">
        <label className="input">
          <IconSearch />
          <input
            ref={searchRef}
            aria-label="搜索账号"
            placeholder="搜索账号 / Unix 身份，按 / 聚焦"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); searchRef.current?.blur(); } }}
          />
        </label>
        <div className="acc-list-filters">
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
        </div>
        {view === "node" && <p className="acc-hint">把账号拖到别的节点分组上，即可迁移（未分配的拖上去即分配）。</p>}
      </div>
      {error && <p className="err acc-list-err">{error}</p>}

      <div className="acc-list-body" ref={listRef} tabIndex={0} onKeyDown={onListKey} role="listbox" aria-label="账号列表">
        {sections.map((section) => {
          const closed = collapsed.has(section.key);
          const droppable = canDrop(section);
          return (
            <section
              key={section.key}
              className={`acc-sec${droppable ? " can-drop" : ""}${overKey === section.key ? " over" : ""}`}
              onDragOver={(e) => {
                if (!droppable) return;
                e.preventDefault();
                setOverKey(section.key);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOverKey((cur) => (cur === section.key ? "" : cur));
              }}
              onDrop={(e) => {
                if (!droppable || !dragging || !section.dropNodeId) return;
                e.preventDefault();
                setOverKey("");
                setDragId("");
                onDropNode(dragging, section.dropNodeId);
              }}
            >
              {section.title !== null && (
                <button type="button" className="acc-sec-head" onClick={() => setCollapsed((cur) => { const n = new Set(cur); if (!n.delete(section.key)) n.add(section.key); return n; })}>
                  <span className={`acc-caret${closed ? " closed" : ""}`} aria-hidden>▾</span>
                  <span className="acc-sec-title">{section.title}</span>
                  <span className="acc-sec-count">{section.rows.length}</span>
                </button>
              )}
              {!closed && section.rows.map((row) => {
                const life = lifecycleOf(row);
                const running = sessionCountOf(row);
                const pct = quotaPct[row.id];
                const checked = picked.has(row.id);
                return (
                  <div
                    key={row.id}
                    data-id={row.id}
                    role="option"
                    aria-selected={row.id === selectedId}
                    className={`acc-row${row.id === selectedId ? " on" : ""}${checked ? " picked" : ""}${life !== "active" ? " dim" : ""}${row.id === dragId ? " dragging" : ""}`}
                    draggable={view === "node"}
                    onDragStart={(e) => { e.dataTransfer.setData("text/plain", row.id); e.dataTransfer.effectAllowed = "move"; setDragId(row.id); }}
                    onDragEnd={() => { setDragId(""); setOverKey(""); }}
                    onClick={(e) => click(e, row)}
                  >
                    <span
                      className={`acc-ck${checked ? " on" : ""}${picked.size ? " any" : ""}`}
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={`选择 ${row.username}`}
                      onClick={(e) => { e.stopPropagation(); anchor.current = row.id; toggle(row.id); }}
                    />
                    <span className="ava">{row.username.slice(0, 1).toUpperCase()}</span>
                    <div className="acc-row-main">
                      <div className="acc-row-name">
                        <b>{row.username}</b>
                        {(life !== "active" || isAi(row)) && <span className="tag">{life !== "active" ? lifecycleLabel(life) : "数字员工"}</span>}
                      </div>
                      <div className="acc-row-sub">{sub(row, life !== "active" && isAi(row))}</div>
                    </div>
                    <span className="acc-row-end">
                      {pct !== undefined && pct >= QUOTA_TIGHT_PERCENT && (
                        <span title={`5 小时 Token 额度已用 ${pct}%`}><i className="dot warn" />{pct}%</span>
                      )}
                      {running ? <span title={`${running} 个会话运行中`}><i className="dot ok" />{running}</span> : null}
                    </span>
                  </div>
                );
              })}
              {!closed && !section.rows.length && section.dropNodeId && <div className="acc-sec-empty">{droppable ? "松手即迁入这个节点" : "暂无账号"}</div>}
            </section>
          );
        })}
        {!sections.length && <EmptyState loading={!loaded}>{rows.length ? "没有符合筛选条件的账号。" : "暂无账号。"}</EmptyState>}
      </div>

      {pickedRows.length > 0 && (
        <BulkBar token={token!} picked={pickedRows} nodes={nodes} groups={groups} onClear={() => setPicked(new Set())} onDone={onReload} onError={onError} />
      )}
    </aside>
  );
}

