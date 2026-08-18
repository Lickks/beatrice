import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  clearNodeClaudeAuth,
  deleteNodeModelOverride,
  getNode,
  getNodePlatformSettings,
  getNodeRuntimeSnapshot,
  listNodeProcesses,
  listNodeSessions,
  reapNodeProcesses,
  refreshNodeModelCatalog,
  rotateNodeCredential,
  setNodeModelOverride,
  setNodePlatformSettings,
  stopNodeSession,
  syncNodeClaudeAuth,
  testNodeModelConnection,
  updateNode,
  verifyNodeClaudeAuth,
  type AdminData,
  type ControlPlaneNode,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import NodeCredentialModal from "../components/NodeCredentialModal";
import { nodeStatus } from "../components/NodeSelect";
import { IconBack, IconRefresh } from "../icons";

type Tab = "overview" | "resources" | "sessions" | "processes" | "models" | "claude" | "policy" | "storage" | "integrations" | "credential";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "overview", label: "概览" }, { id: "resources", label: "实时资源" },
  { id: "sessions", label: "会话" }, { id: "processes", label: "进程" },
  { id: "models", label: "模型与连接" }, { id: "claude", label: "Claude 凭据" },
  { id: "policy", label: "运行策略" }, { id: "storage", label: "隔离与存储" },
  { id: "integrations", label: "集成" }, { id: "credential", label: "节点凭证" },
];

function obj(value: unknown): AdminData { return value && typeof value === "object" && !Array.isArray(value) ? value as AdminData : {}; }
function list(value: unknown): AdminData[] { return Array.isArray(value) ? value.map(obj) : []; }
function pick(root: AdminData, ...paths: string[]): any {
  for (const path of paths) { let value: any = root; for (const part of path.split(".")) value = obj(value)[part]; if (value !== undefined && value !== null) return value; }
  return undefined;
}
function rows(root: AdminData, ...paths: string[]): AdminData[] { for (const path of paths) { const value = pick(root, path); if (Array.isArray(value)) return list(value); } return []; }
function bytes(value: unknown): string { const n = Number(value); if (!Number.isFinite(n)) return "不可用"; const units = ["B", "KB", "MB", "GB", "TB"]; let size = Math.max(0, n), i = 0; while (size >= 1024 && i < 4) { size /= 1024; i += 1; } return `${size.toFixed(i > 1 && size < 10 ? 1 : 0)} ${units[i]}`; }
function percent(value: unknown): string { const n = Number(value); return Number.isFinite(n) ? `${n.toFixed(n >= 10 ? 0 : 1)}%` : "不可用"; }
function time(value: unknown): string { if (!value) return "不可用"; const d = new Date(String(value)); return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString("zh-CN", { hour12: false }); }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function FieldError({ value }: { value: string }) { return value ? <p className="resource-warning">{value}</p> : null; }
function DataTable({ headers, data, empty }: { headers: string[]; data: ReactNode[][]; empty: string }) {
  return <div className="table-wrap"><table><thead><tr>{headers.map((h) => <th key={h}>{h}</th>)}</tr></thead><tbody>{data.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}{!data.length && <tr><td colSpan={headers.length}><div className="empty">{empty}</div></td></tr>}</tbody></table></div>;
}

export default function NodeDetailPage() {
  const { nodeId = "" } = useParams();
  const { token } = useAuth();
  const [tab, setTab] = useState<Tab>("overview");
  const [node, setNode] = useState<ControlPlaneNode | null>(null);
  const [runtime, setRuntime] = useState<AdminData>({});
  const [sessionData, setSessionData] = useState<AdminData>({});
  const [processData, setProcessData] = useState<AdminData>({});
  const [settings, setSettings] = useState<AdminData>({});
  const [runtimeError, setRuntimeError] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false);
  const [name, setName] = useState(""); const [publicUrl, setPublicUrl] = useState(""); const [maintenance, setMaintenance] = useState(false);
  const [modelId, setModelId] = useState(""); const [contextWindow, setContextWindow] = useState("");
  const [permissionMode, setPermissionMode] = useState(""); const [maxSessions, setMaxSessions] = useState(""); const [idleMs, setIdleMs] = useState("");
  const [uploadMb, setUploadMb] = useState(""); const [quotaMb, setQuotaMb] = useState("");
  const [gitlabUrl, setGitlabUrl] = useState(""); const [gitlabProject, setGitlabProject] = useState(""); const [gitlabToken, setGitlabToken] = useState("");
  const [gatewayUrl, setGatewayUrl] = useState(""); const [gatewayKey, setGatewayKey] = useState("");
  const [rotateOpen, setRotateOpen] = useState(false); const [reapOpen, setReapOpen] = useState(false); const [credential, setCredential] = useState("");

  const applySettings = useCallback((value: AdminData) => {
    setSettings(value); setPermissionMode(String(pick(value, "runtime.permission_mode") || "")); setMaxSessions(String(pick(value, "ccmgr.max_live_sessions") ?? ""));
    setIdleMs(String(pick(value, "ccmgr.session_idle_ms") ?? ""));
    const upload = Number(pick(value, "upload.max_bytes")); setUploadMb(Number.isFinite(upload) ? String(Math.round(upload / 1048576)) : "");
    const quota = Number(pick(value, "workspace.default_quota_bytes", "workspace_quota.default_bytes")); setQuotaMb(Number.isFinite(quota) ? String(Math.round(quota / 1048576)) : "");
    setGitlabUrl(String(pick(value, "gitlab.base_url") || "")); setGitlabProject(String(pick(value, "gitlab.project_path") || ""));
    setGatewayUrl(String(pick(value, "gateway.base_url") || ""));
  }, []);
  const loadNode = useCallback(async () => { if (!token || !nodeId) return; const value = await getNode(token, nodeId); setNode(value); setName(value.name || ""); setPublicUrl(value.public_url || ""); setMaintenance(Boolean(value.maintenance || value.status === "maintenance")); }, [token, nodeId]);
  const loadRuntime = useCallback(async (refresh = false) => { if (!token || !nodeId) return; try { const [snapshot, sessionResult, processResult] = await Promise.all([getNodeRuntimeSnapshot(token, nodeId, refresh), listNodeSessions(token, nodeId), listNodeProcesses(token, nodeId)]); setRuntime(snapshot); setSessionData(sessionResult); setProcessData(processResult); setRuntimeError(""); } catch (e) { setRuntimeError(`运行数据不可用：${message(e)}`); } }, [token, nodeId]);
  const loadSettings = useCallback(async (refresh = false) => { if (!token || !nodeId) return; try { applySettings(await getNodePlatformSettings(token, nodeId, refresh)); setSettingsError(""); } catch (e) { setSettingsError(`节点设置不可用：${message(e)}`); } }, [token, nodeId, applySettings]);
  const refresh = useCallback(async () => { setError(""); await Promise.all([loadNode().catch((e) => setError(message(e))), loadRuntime(true), loadSettings()]); }, [loadNode, loadRuntime, loadSettings]);
  useEffect(() => { void refresh(); }, [refresh]);
  const action = async (fn: () => Promise<any>, ok: string, reload: "runtime" | "settings" | "node" = "settings") => { setBusy(true); setError(""); setNotice(""); try { await fn(); setNotice(ok); if (reload === "runtime") await loadRuntime(true); else if (reload === "node") await loadNode(); else await loadSettings(true); } catch (e) { setError(message(e)); } finally { setBusy(false); } };

  const sessions = useMemo(() => rows(sessionData, "sessions"), [sessionData]);
  const processes = useMemo(() => rows(processData, "processes"), [processData]);
  const models = useMemo(() => rows(settings, "catalog.models", "model_catalog.models", "models"), [settings]);
  if (!node) return <p className={error ? "err" : "muted"}>{error || "加载中…"}</p>;
  const status = nodeStatus(node); const resource = obj(pick(runtime, "server", "system", "resource") || node.resource || runtime);

  return <div>
    <div className="page-head"><div><p className="page-crumb"><Link className="link" to="/nodes"><IconBack /><span style={{ marginLeft: ".3rem" }}>节点列表</span></Link></p><div className="row"><h1 className="page-title">{node.name}</h1><span className={`badge ${status.tone}`}>{status.label}</span></div><p className="page-desc mono">{node.id} · {node.public_url || "未配置公开地址"}</p></div><button className="secondary" onClick={() => void refresh()} disabled={busy}><IconRefresh />刷新</button></div>
    {error && <p className="err">{error}</p>}{notice && <p className="ok">{notice}</p>}{status.warning && <p className="resource-warning">{status.warning}</p>}
    <nav className="tabs" role="tablist">{TABS.map((item) => <button key={item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>

    {tab === "overview" && <><div className="node-detail-grid"><section className="panel"><h3>节点信息</h3><dl className="node-facts"><div><dt>状态</dt><dd>{status.label}</dd></div><div><dt>版本</dt><dd>{node.version || "不可用"}</dd></div><div><dt>账号</dt><dd>{Number(node.users_count || 0)}</dd></div><div><dt>最后心跳</dt><dd>{time(node.last_heartbeat_at)}</dd></div></dl></section><section className="panel"><h3>运行摘要</h3><dl className="node-facts"><div><dt>CPU</dt><dd>{percent(pick(resource, "cpu_percent", "cpu.usage_percent"))}</dd></div><div><dt>内存</dt><dd>{percent(pick(resource, "memory_percent", "memory.usage_percent"))}</dd></div><div><dt>活跃会话</dt><dd>{sessions.length}</dd></div><div><dt>进程</dt><dd>{processes.length}</dd></div></dl></section></div><form className="panel" onSubmit={(e) => { e.preventDefault(); void action(() => updateNode(token!, nodeId, { name: name.trim(), public_url: publicUrl.trim(), maintenance }), "节点配置已保存", "node"); }}><h3>节点配置</h3><div className="row"><label>节点名称<input value={name} onChange={(e) => setName(e.target.value)} required /></label><label>公开地址<input value={publicUrl} onChange={(e) => setPublicUrl(e.target.value)} /></label></div><label><input type="checkbox" checked={maintenance} onChange={(e) => setMaintenance(e.target.checked)} /> 维护状态</label><div className="row" style={{ marginTop: ".75rem" }}><button disabled={busy || !name.trim()}>保存配置</button></div></form></>}

    {tab === "resources" && <><FieldError value={runtimeError} /><div className="resource-metrics">{[["CPU", percent(pick(resource, "cpu_percent", "cpu.usage_percent"))], ["内存", pick(resource, "memory_used_bytes") != null ? `${bytes(pick(resource, "memory_used_bytes"))} / ${bytes(pick(resource, "memory_total_bytes"))}` : percent(pick(resource, "memory_percent"))], ["磁盘", pick(resource, "disk_used_bytes") != null ? `${bytes(pick(resource, "disk_used_bytes"))} / ${bytes(pick(resource, "disk_total_bytes"))}` : percent(pick(resource, "disk_percent"))], ["会话", String(sessions.length)], ["进程", String(processes.length)], ["采集时间", time(pick(runtime, "cached_at", "collected_at", "generated_at"))]].map(([label, value]) => <div className="resource-metric" key={label}><div className="resource-metric-head"><span>{label}</span><strong>{value}</strong></div></div>)}</div><button className="secondary" onClick={() => void loadRuntime(true)}><IconRefresh />立即采集</button></>}

    {tab === "sessions" && <><FieldError value={runtimeError} /><DataTable headers={["ID", "账号", "标题 / 模型", "工作区", "状态", "操作"]} empty="当前没有活动会话" data={sessions.map((s) => { const id = String(s.id || s.session_id || s.sessionId || ""); return [<code>{id || "-"}</code>, s.operator || s.name || "-", s.title || s.model || "-", s.workspace_name || s.cwd || "-", <span className="badge warn">{s.status || "运行中"}</span>, id ? <button className="danger sm" disabled={busy} onClick={() => void action(() => stopNodeSession(token!, nodeId, id), `会话 ${id} 已停止`, "runtime")}>停止</button> : "-"]; })} /></>}

    {tab === "processes" && <><FieldError value={runtimeError} /><div className="row" style={{ marginBottom: ".75rem" }}><button className="danger" onClick={() => setReapOpen(true)} disabled={busy}>回收孤儿进程</button></div><DataTable headers={["PID", "账号", "类型", "状态", "启动时间"]} empty="当前没有登记进程" data={processes.map((p) => [<code>{p.pid || p.id || "-"}</code>, p.operator || p.name || "-", p.kind || p.command || "Claude", p.status || "运行中", time(p.started_at || p.created_at)])} /><ConfirmDialog open={reapOpen} title="回收节点孤儿进程？" body="只回收超过节点策略阈值的孤儿进程。" confirmLabel="确认回收" danger busy={busy} onConfirm={() => { setReapOpen(false); void action(() => reapNodeProcesses(token!, nodeId), "孤儿进程回收完成", "runtime"); }} onCancel={() => setReapOpen(false)} /></>}

    {tab === "models" && <><FieldError value={settingsError} /><section className="panel"><h3>网关连接</h3><div className="row"><label>Base URL<input value={gatewayUrl} onChange={(e) => setGatewayUrl(e.target.value)} /></label><label>API Key<input type="password" value={gatewayKey} onChange={(e) => setGatewayKey(e.target.value)} placeholder={pick(settings, "gateway.api_key_configured") ? "已配置，留空不修改" : "未配置"} /></label></div><div className="row"><button disabled={busy} onClick={() => void action(() => setNodePlatformSettings(token!, nodeId, { gateway_base_url: gatewayUrl.trim(), ...(gatewayKey ? { gateway_api_key: gatewayKey } : {}) }), "网关连接已保存")}>保存连接</button><button className="secondary" disabled={busy || !modelId} onClick={() => void action(() => testNodeModelConnection(token!, nodeId, modelId), "模型连接测试通过")}>测试连接</button></div></section><section className="panel"><h3>模型目录</h3><div className="row"><button className="secondary" disabled={busy} onClick={() => void action(() => refreshNodeModelCatalog(token!, nodeId), "模型目录已刷新")}>刷新目录</button><label>模型 ID<input value={modelId} onChange={(e) => setModelId(e.target.value)} /></label><label>上下文窗口<input type="number" value={contextWindow} onChange={(e) => setContextWindow(e.target.value)} /></label><button disabled={busy || !modelId || !contextWindow} onClick={() => void action(() => setNodeModelOverride(token!, nodeId, modelId, { context_window: Number(contextWindow) }), "模型覆盖已保存")}>保存覆盖</button></div><DataTable headers={["模型", "显示名", "上下文", "默认 effort", "操作"]} empty="节点未返回模型目录" data={models.map((m) => { const id = String(m.id || m.name || ""); return [<code>{id}</code>, m.display_name || m.name || "-", Number(m.context_window || 0).toLocaleString(), m.default_effort || "-", <button className="danger sm" disabled={busy || !m.override} onClick={() => void action(() => deleteNodeModelOverride(token!, nodeId, id), "模型覆盖已删除")}>删除覆盖</button>]; })} /></section></>}

    {tab === "claude" && <><FieldError value={settingsError} /><section className="panel"><h3>Claude 凭据</h3><dl className="node-facts"><div><dt>认证模式</dt><dd>{pick(settings, "engine_auth.mode", "auth.mode") || "不可用"}</dd></div><div><dt>凭据状态</dt><dd>{pick(settings, "claude_auth.status", "subscription.status") || "不可用"}</dd></div><div><dt>订阅</dt><dd>{pick(settings, "subscription.plan", "subscription.label") || "不可用"}</dd></div><div><dt>最近验证</dt><dd>{time(pick(settings, "claude_auth.verified_at", "subscription.checked_at"))}</dd></div></dl><div className="row"><button className="secondary" disabled={busy} onClick={() => void action(() => syncNodeClaudeAuth(token!, nodeId), "已从节点宿主同步凭据")}>从宿主同步</button><button className="secondary" disabled={busy} onClick={() => void action(() => verifyNodeClaudeAuth(token!, nodeId), "Claude 凭据验证通过")}>验证凭据</button><button className="danger" disabled={busy} onClick={() => void action(() => clearNodeClaudeAuth(token!, nodeId), "Claude 凭据已清除")}>清除凭据</button></div></section></>}

    {tab === "policy" && <><FieldError value={settingsError} /><form className="panel" onSubmit={(e: FormEvent) => { e.preventDefault(); void action(() => setNodePlatformSettings(token!, nodeId, { permission_mode: permissionMode, ccmgr_max_live_sessions: Number(maxSessions), ccmgr_session_idle_ms: Number(idleMs) }), "运行策略已保存"); }}><h3>权限与会话运行策略</h3><div className="row"><label>默认权限模式<select value={permissionMode} onChange={(e) => setPermissionMode(e.target.value)}><option value="default">default</option><option value="acceptEdits">acceptEdits</option><option value="plan">plan</option><option value="bypassPermissions">bypassPermissions</option></select></label><label>最大活动会话<input type="number" min="1" value={maxSessions} onChange={(e) => setMaxSessions(e.target.value)} /></label><label>空闲回收（毫秒）<input type="number" min="0" value={idleMs} onChange={(e) => setIdleMs(e.target.value)} /></label></div><button disabled={busy}>保存运行策略</button></form></>}

    {tab === "storage" && <><FieldError value={settingsError} /><form className="panel" onSubmit={(e) => { e.preventDefault(); void action(() => setNodePlatformSettings(token!, nodeId, { upload_max_bytes: Number(uploadMb) * 1048576, workspace_quota_enabled: Number(quotaMb) > 0, workspace_quota_bytes: Number(quotaMb) * 1048576 }), "隔离与存储策略已保存"); }}><h3>隔离与存储</h3><p className="muted">隔离模式固定为 <code>os_user_sandbox</code>。节点缺少 bwrap 或沙箱不可用时会拒绝启动，不会降级。</p><div className="row"><label>上传上限（MB）<input type="number" min="1" value={uploadMb} onChange={(e) => setUploadMb(e.target.value)} /></label><label>默认工作区配额（MB）<input type="number" min="0" value={quotaMb} onChange={(e) => setQuotaMb(e.target.value)} /></label></div><button disabled={busy}>保存存储策略</button></form></>}

    {tab === "integrations" && <><FieldError value={settingsError} /><form className="panel" onSubmit={(e) => { e.preventDefault(); void action(() => setNodePlatformSettings(token!, nodeId, { gitlab_base_url: gitlabUrl.trim(), gitlab_project_path: gitlabProject.trim(), ...(gitlabToken ? { gitlab_token: gitlabToken } : {}) }), "GitLab 集成已保存"); }}><h3>GitLab 反馈集成</h3><div className="row"><label>Base URL<input value={gitlabUrl} onChange={(e) => setGitlabUrl(e.target.value)} /></label><label>项目路径<input value={gitlabProject} onChange={(e) => setGitlabProject(e.target.value)} /></label><label>项目 Token<input type="password" value={gitlabToken} onChange={(e) => setGitlabToken(e.target.value)} placeholder={pick(settings, "gitlab.token_configured") ? "已配置，留空不修改" : "未配置"} /></label></div><button disabled={busy}>保存集成</button></form></>}

    {tab === "credential" && <section className="panel danger-zone"><h3>轮换节点凭证</h3><p className="muted">凭证只显示一次。轮换后旧凭证立即失效，必须同步更新 Execution Node。</p><dl className="node-facts"><div><dt>最近轮换</dt><dd>{time(node.credential_rotated_at)}</dd></div></dl><button className="danger" disabled={busy} onClick={() => setRotateOpen(true)}>轮换凭证</button><ConfirmDialog open={rotateOpen} title={`轮换 ${node.name} 的节点凭证？`} body="旧凭证将立即失效。" confirmLabel="确认轮换" danger busy={busy} onConfirm={() => { setRotateOpen(false); void action(async () => { const result = await rotateNodeCredential(token!, nodeId); setCredential(result.credential); }, "节点凭证已轮换", "node"); }} onCancel={() => setRotateOpen(false)} />{credential && <NodeCredentialModal title="节点凭证已轮换" credential={credential} onClose={() => setCredential("")} />}</section>}
  </div>;
}
