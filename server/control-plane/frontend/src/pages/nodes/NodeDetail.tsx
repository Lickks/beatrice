import { ReactNode, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { deleteNode, updateNode } from "../../api";
import { useAuth } from "../../auth";
import ConfirmDialog from "../../components/ConfirmDialog";
import { bytes, count, dotTone, list, normalizeUser, number, obj, pick, sum } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { Copyable, ErrorBar, Meter, RelTime, StatusDot } from "../../components/ui";
import { IconBack, IconRefresh } from "../../icons";
import AccountsTab from "./AccountsTab";
import ConfigTab, { configSyncWarning } from "./ConfigTab";
import EnginesTab from "./EnginesTab";
import SessionsTab from "./SessionsTab";
import { cpuOf, fmtPercent, message, ratio, snapshotStale, system, type NodeRow, type Versions } from "./shared";
import { InlineText, MoreMenu, Note } from "./widgets";

export type Tab = "accounts" | "sessions" | "engines" | "config";
export const TABS: Array<{ id: Tab; label: string }> = [
  { id: "accounts", label: "账号" }, { id: "sessions", label: "会话" }, { id: "engines", label: "引擎与认证" }, { id: "config", label: "配置" },
];
/** 旧链接 ?tab=auth / overview 也要能落到新页签。 */
export function parseTab(value: string | null): Tab {
  if (value === "auth") return "engines";
  return TABS.find((item) => item.id === value)?.id ?? "accounts";
}

function Tile({ label, value, sub, meter, onClick }: { label: string; value: ReactNode; sub?: ReactNode; meter?: number | null; onClick?: () => void }) {
  const body = <>
    <span className="l">{label}</span>
    <span className="v">{value}</span>
    {meter != null ? <Meter value={meter} label="" /> : <span className="nw-tile-gap" />}
    <span className="s">{sub}</span>
  </>;
  return onClick ? <button type="button" className="nw-tile click" onClick={onClick}>{body}</button> : <div className="nw-tile">{body}</div>;
}

export default function NodeDetail({
  row, latest, versions, collecting, tab, onTab, onCollect, onReload, onDeleted,
}: {
  row: NodeRow;
  latest: Record<string, string>;
  versions: Versions;
  collecting: boolean;
  tab: Tab;
  onTab: (tab: Tab) => void;
  onCollect: () => Promise<void>;
  onReload: () => Promise<void>;
  onDeleted: () => void;
}) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const node = row.node;
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const status = nodeStatus(node);
  const stale = snapshotStale(row);
  const host = system(row);
  const operators = useMemo(() => list(row.snapshot, "operators"), [row.snapshot]);
  const users = useMemo(() => operators.map(normalizeUser), [operators]);
  const cpu = cpuOf(host), mem = ratio(host, "memory"), disk = ratio(host, "disk");
  const sessionCount = sum(users.map((user) => user.sessionCount));
  const processCount = sum(users.map((user) => user.processes));
  const usersCount = Number(node.users_count || users.length);
  const syncWarning = configSyncWarning(node);
  const deleteBlock = status.tone === "ok" ? "在线节点不能删除，先停掉节点服务" : usersCount > 0 ? `节点上还有 ${usersCount} 个账号，先迁走` : "";

  const collect = async () => { setError(""); await onCollect(); setReloadKey((value) => value + 1); };
  const rename = async (patch: Record<string, unknown>) => { await updateNode(token!, node.id, patch); await onReload(); };
  const onDelete = async () => {
    setConfirmDelete(false); setBusy(true); setError("");
    try {
      if (node.status !== "disabled") await updateNode(token!, node.id, { status: "disabled" });
      await deleteNode(token!, node.id);
      onDeleted();
    } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };

  return <div className="nw-detail">
    <header className="nw-dh">
      <div className="nw-dh-main">
        <Link className="link nw-back" to="/nodes"><IconBack /><span>全部节点</span></Link>
        <h2 className="nw-name">
          <InlineText label="节点名称" value={node.name} onSave={(next) => rename({ name: next })} />
          <StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>
          {stale && <span className="nw-sub" title="超过 30 秒没更新，点「立即采集」重新拉取">快照已过期</span>}
        </h2>
        <div className="nw-addr">
          <InlineText
            label="公开地址" mono required={false} value={node.public_url || ""} placeholder="未配置公开地址"
            display={node.public_url ? <Copyable text={node.public_url} /> : <span className="faint">未配置公开地址</span>}
            hint="客户端直连节点用这个地址，填错会导致能登录但发不出消息。"
            onSave={(next) => rename({ public_url: next })}
          />
          <span className="dotsep">·</span>
          <span>心跳 <RelTime value={node.last_heartbeat_at} /></span>
          <span className="dotsep">·</span>
          <span>{usersCount} 个账号</span>
          {node.server_version && <><span className="dotsep">·</span><span className="mono" title="节点镜像版本">{node.server_version}</span></>}
        </div>
      </div>
      <div className="nw-dh-acts">
        <button type="button" className="secondary" disabled={collecting} onClick={() => void collect()}><IconRefresh />{collecting ? "采集中…" : "立即采集"}</button>
        <button type="button" onClick={() => navigate(`/upgrades?node=${encodeURIComponent(node.id)}&action=image`)}>升级…</button>
        <MoreMenu items={[
          { key: "engines", label: "引擎版本与更新", onClick: () => navigate(`/upgrades?node=${encodeURIComponent(node.id)}`) },
          { key: "delete", label: "删除节点…", danger: true, disabled: !!deleteBlock || busy, reason: deleteBlock, onClick: () => setConfirmDelete(true) },
        ]} />
      </div>
    </header>

    {error && <ErrorBar onRetry={() => void collect()}>{error}</ErrorBar>}
    {row.error && <ErrorBar onRetry={() => void collect()}>运行数据不可用：{row.error}</ErrorBar>}
    {status.warning && <div className="card"><Note value={status.warning} /></div>}
    {syncWarning && <div className="card"><Note value={<>{syncWarning} <button type="button" className="quiet sm" onClick={() => onTab("config")}>查看配置同步</button></>} /></div>}

    <div className="nw-metrics">
      <Tile label="CPU" value={cpu === null ? "不可用" : fmtPercent(cpu)} meter={cpu} />
      <Tile label="内存" value={mem.value === null ? "不可用" : fmtPercent(mem.value)} meter={mem.value} sub={mem.used !== null ? `${bytes(mem.used)} / ${bytes(mem.total)}` : undefined} />
      <Tile label="磁盘" value={disk.value === null ? "不可用" : fmtPercent(disk.value)} meter={disk.value} sub={disk.used !== null ? `${bytes(disk.used)} / ${bytes(disk.total)}` : undefined} />
      <Tile label="运行中会话" value={sessionCount === null ? "不可用" : count(sessionCount)} sub={`${users.length} 个账号`} onClick={() => onTab("sessions")} />
      <Tile label="Agent 进程" value={processCount === null ? "不可用" : count(processCount)} sub={pick(row.snapshot, "cached_at", "collected_at") ? <>采集于 <RelTime value={String(pick(row.snapshot, "cached_at", "collected_at"))} /></> : undefined} onClick={() => onTab("accounts")} />
    </div>

    <nav className="tabs flush" role="tablist">
      {TABS.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => onTab(item.id)}>
        {item.label}{item.id === "accounts" && users.length > 0 ? <span className="nw-tab-n">{users.length}</span> : null}
      </button>)}
    </nav>

    {tab === "accounts" && <AccountsTab users={users} nodeName={node.name} collecting={collecting} onCollect={() => void collect()} />}
    {tab === "sessions" && <SessionsTab nodeId={node.id} operators={operators} users={users} reloadKey={reloadKey} />}
    {tab === "engines" && <EnginesTab nodeId={node.id} installed={versions[node.id]} latest={latest} reloadKey={reloadKey}
      onUpgrade={(engine) => navigate(`/upgrades?node=${encodeURIComponent(node.id)}&engine=${engine}`)} />}
    {tab === "config" && <ConfigTab node={node} deleteBlock={deleteBlock || (busy ? "处理中…" : "")} onSaved={onReload} onAskDelete={() => setConfirmDelete(true)} />}

    <ConfirmDialog
      open={confirmDelete}
      title={`删除节点 ${node.name}？`}
      body="节点记录和它的接入凭证一起删除，不可恢复。节点服务之后再报到，会重新进入待审批。"
      confirmLabel="永久删除"
      danger
      busy={busy}
      requiredInput={node.name}
      inputLabel={`输入节点名称 ${node.name} 以确认`}
      onConfirm={() => void onDelete()}
      onCancel={() => setConfirmDelete(false)}
    />
  </div>;
}
