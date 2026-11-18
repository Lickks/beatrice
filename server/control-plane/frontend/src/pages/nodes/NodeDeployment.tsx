import { Link, useSearchParams } from "react-router-dom";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { configureNodeDeployment, getNodeDeployment, nodeInstallAction, startNodeInstall, type ControlPlaneNode, type NodeDeploymentOverview, type NodeInstallJob } from "../../api";
import Modal from "../../components/Modal";
import { ErrorBar, RelTime, Section, StatusDot } from "../../components/ui";
import { message } from "./shared";
import "../../styles/node-deployment.css";

const STEPS = [["connect", "连接机器"], ["inspect", "检查环境"], ["runtime", "准备运行环境"], ["image", "传输并校验镜像"], ["database", "准备数据库"], ["configure", "配置节点与对外访问"], ["start", "启动节点"], ["register", "检查接入"], ["engines", "配置引擎"], ["complete", "完成"]];
const STOPPABLE = ["queued", "running", "waiting_fingerprint", "waiting_confirm", "awaiting_auth"];
const STATUS: Record<string, string> = {queued: "排队中", running: "执行中", waiting_fingerprint: "确认主机指纹", waiting_confirm: "确认安装", awaiting_auth: "等待引擎配置", succeeded: "部署完成", failed: "未完成", stopped: "已停止", cleaned: "已清理"};
const EMPTY = {name: "", host: "", port: 22, username: "root", public_url: "", mode: "install", node_id: "", memory_gb: 4, version: "", password: "", private_key: "", passphrase: "", sudo_password: ""};

export default function NodeDeployment({token, nodes, open, onClose, onChange}: {
  token: string; nodes: ControlPlaneNode[]; open: boolean; onClose: () => void; onChange: () => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [overview, setOverview] = useState<NodeDeploymentOverview | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [auth, setAuth] = useState("password");
  const [configOpen, setConfigOpen] = useState(false);
  const [config, setConfig] = useState<Record<string, string | number>>({control_url: "", mysql_host: "", mysql_port: 3306, mysql_user: "", mysql_source: "%", mysql_password: "", mysql_ca: "", tls_cert: "", tls_key: ""});
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [code, setCode] = useState("");
  const [cleanup, setCleanup] = useState(false);
  const [editingConnection, setEditingConnection] = useState(false);
  const [connection, setConnection] = useState({password: "", private_key: "", passphrase: "", sudo_password: ""});
  useEffect(() => {
    if (overview && searchParams.get("action") === "deployment-config") {
      setConfig(current => ({...current, ...overview.config})); setConfigOpen(true);
      setSearchParams(current => { const next = new URLSearchParams(current); next.delete("action"); return next; }, {replace: true});
    }
  }, [overview, searchParams, setSearchParams]);
  const load = useCallback(async () => {
    try { setOverview(await getNodeDeployment(token)); } catch (reason) { setError(message(reason)); }
  }, [token]);
  useEffect(() => { void load(); const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 3000); return () => window.clearInterval(timer); }, [load]);
  useEffect(() => { setConfirmed(false); setCode(""); setCleanup(false); setEditingConnection(false); setConnection({password: "", private_key: "", passphrase: "", sudo_password: ""}); }, [selected, overview?.jobs.find(j => j.id === selected)?.status]);
  const job = overview?.jobs.find(j => j.id === selected);
  const currentStep = Math.max(0, STEPS.findIndex(([step]) => step === job?.step));
  const closeCreate = () => {
    setCredentialsOpen(false);
    setPasswordVisible(false);
    setForm(EMPTY);
    setError("");
    onClose();
  };
  const action = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await fn(); await load(); onChange(); } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };
  const operate = (name: string, values: Record<string, unknown> = {}) => action(async () => { if (job) await nodeInstallAction(token, job.id, name, values); });
  const create = (event: FormEvent) => {
    event.preventDefault();
    void action(async () => {
      const created = await startNodeInstall(token, {...form, password: auth === "password" ? form.password : "", private_key: auth === "key" ? form.private_key : ""});
      closeCreate(); setSelected(created.id);
    });
  };
  const field = (key: keyof typeof EMPTY, label: string, props: Record<string, unknown> = {}) => <label>{label}<input value={form[key]} onChange={e => setForm({...form, [key]: ["port", "memory_gb"].includes(key) ? Number(e.target.value) : e.target.value})} {...props} /></label>;
  const cfgField = (key: string, label: string, limit: number, secret = false, multiline = false) => <label key={key}>{label}{multiline
    ? <textarea rows={4} value={config[key] || ""} maxLength={limit} required onChange={e => setConfig({...config, [key]: e.target.value})} spellCheck={false} />
    : <input value={config[key] || ""} maxLength={limit} required type={secret ? "password" : key === "mysql_port" ? "number" : "text"} autoComplete="off" onChange={e => setConfig({...config, [key]: key === "mysql_port" ? Number(e.target.value) : e.target.value})} />}</label>;
  return <>
    <Section title="节点部署" desc="关闭页面不影响部署任务。">
      <div className="deploy-toolbar">
        <span><StatusDot tone={overview?.executor_online ? "ok" : "warn"} />{overview?.executor_online ? "安装执行器在线" : "安装执行器未连接"} · {overview?.configured ? "部署配置已保存" : "请先填写部署配置"}</span>
        <button type="button" className="secondary sm" onClick={() => { setConfig({...config, ...overview?.config}); setConfigOpen(true); }}>部署配置</button>
      </div>
      {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
      {!overview?.jobs.length ? <p className="muted">添加节点后，这里显示安装进度和需要你处理的步骤。</p> : <div className="deploy-jobs">{overview.jobs.map(item => <button type="button" className="deploy-job secondary" key={item.id} onClick={() => setSelected(item.id)}>
        <span className="deploy-job-name" title={item.name}>{item.name}</span><span>{STATUS[item.status] || item.status}</span><RelTime value={item.updated_at} />
      </button>)}</div>}
    </Section>
    <Modal open={open && !credentialsOpen} title="通过 SSH 添加节点" onClose={closeCreate} footer={<>
      <button type="button" className="secondary" onClick={closeCreate}>取消</button>
      <button type="submit" form="node-install-target" disabled={busy || (form.mode !== "adopt" && !overview?.configured) || !overview?.executor_online}>继续</button>
    </>}>
      {!overview?.configured && form.mode !== "adopt" && <p>先关闭此窗口，在「节点部署 → 部署配置」填写数据库、证书等公共配置。</p>}
      {error && <ErrorBar>{error}</ErrorBar>}
      <form id="node-install-target" onSubmit={event => { event.preventDefault(); setCredentialsOpen(true); }} className="deploy-form">
        <label>部署方式<select value={form.mode} onChange={e => setForm({...form, mode: e.target.value, node_id: ""})}>
          <option value="install">新增节点</option><option value="adopt">接管已有节点</option><option value="reinstall">重装已有节点</option>
        </select></label>
        {form.mode !== "install" && <label>目标节点<select required value={form.node_id} onChange={e => { const node = nodes.find(n => n.id === e.target.value); setForm({...form, node_id: e.target.value, name: node?.name || "", public_url: node?.public_url || ""}); }}><option value="">请选择</option>{nodes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}</select></label>}
        {form.mode === "reinstall" && <p className="warn">重装前必须迁走全部用户；旧数据库和数据卷保留，确认安装时会停止旧节点。</p>}
        {form.mode === "adopt" && <p className="muted">核验机器上的节点身份，保留现有容器、数据库和引擎登录，将其加入统一维护。</p>}
        <div className="deploy-grid">{field("name", "节点名称", {required: true, maxLength: 128})}{field("public_url", "节点对外地址", {required: true, type: "url", maxLength: 2048, placeholder: "https://node.example.com"})}</div>
        <div className="deploy-grid">{field("host", "SSH 主机地址", {required: true, maxLength: 253, placeholder: "IP 或域名"})}{field("port", "SSH 端口", {required: true, type: "number", min: 1, max: 65535})}{field("username", "登录账号", {required: true, maxLength: 64})}{field("memory_gb", "节点内存上限（GB）", {required: true, type: "number", min: 2, max: 1048576})}</div>
        {form.mode !== "adopt" && <label>节点版本<select required value={form.version} onChange={e => setForm({...form, version: e.target.value})}><option value="">请选择已上传的签名镜像</option>{overview?.images.map(i => <option key={i.version}>{i.version}</option>)}</select></label>}
        <p className="muted">仅支持专用 Ubuntu / Debian x86_64 机器。</p>
      </form>
    </Modal>
    <Modal open={open && credentialsOpen} title={<>通过 SSH 添加节点 <small className="deploy-target">{form.username}@{form.host}:{form.port}</small></>} onClose={closeCreate} className="deploy-wizard" footer={<>
      <span className="muted">登录凭据用于本次部署任务。</span>
      <button type="button" className="secondary" disabled={busy} onClick={() => { setPasswordVisible(false); setCredentialsOpen(false); }}>上一步</button>
      <button type="button" className="secondary deploy-stop" disabled={busy} onClick={closeCreate}>停止</button>
    </>}>
      <ol className="deploy-steps">
        {STEPS.map(([key, label], index) => <li key={key} aria-current={index === 0 ? "step" : undefined}>
          <div className="deploy-step-heading"><span className="deploy-step-mark" aria-hidden="true" />{label}</div>
          {index === 0 && <form onSubmit={create} className="deploy-step-panel deploy-form">
            {error && <ErrorBar>{error}</ErrorBar>}
            <label>登录方式<select value={auth} onChange={e => setAuth(e.target.value)}><option value="password">密码</option><option value="key">私钥</option></select></label>
            {auth === "password" ? <>{field("password", "SSH 登录密码", {required: true, type: passwordVisible ? "text" : "password", maxLength: 4096, autoComplete: "new-password"})}<button type="button" className="secondary sm" onClick={() => setPasswordVisible(value => !value)}>{passwordVisible ? "隐藏密码" : "显示密码"}</button></> : <>
              <label>SSH 私钥<textarea value={form.private_key} rows={5} maxLength={32768} required spellCheck={false} onChange={e => setForm({...form, private_key: e.target.value})} /></label>
              {field("passphrase", "私钥口令（如有）", {type: "password", maxLength: 4096, autoComplete: "new-password"})}
            </>}
            {form.username !== "root" && field("sudo_password", "sudo 密码（免密 sudo 可留空）", {type: "password", maxLength: 4096, autoComplete: "new-password"})}
            <div className="deploy-step-actions"><button type="submit" disabled={busy}>{busy ? "正在连接…" : "继续"}</button></div>
          </form>}
        </li>)}
      </ol>
    </Modal>
    <Modal open={configOpen} title="节点部署配置" onClose={() => setConfigOpen(false)} wide footer={<><button type="button" className="secondary" onClick={() => setConfigOpen(false)}>取消</button><button type="submit" form="node-deployment-config" disabled={busy || !overview?.executor_registered}>保存配置</button></>}>
      {error && <ErrorBar>{error}</ErrorBar>}
      <p className="muted">密码、CA 和证书密钥不回显，修改时需重新填写。证书须受客户端和控制面信任，节点 HTTPS 地址须可访问。</p>
      <form id="node-deployment-config" className="deploy-form" onSubmit={e => { e.preventDefault(); void action(async () => { await configureNodeDeployment(token, config); setConfigOpen(false); setConfig({...config, mysql_password: "", mysql_ca: "", tls_cert: "", tls_key: ""}); }); }}>
        {cfgField("control_url", "控制面对外地址", 2048)}<div className="deploy-grid">{cfgField("mysql_host", "MySQL 主机", 253)}{cfgField("mysql_port", "MySQL 端口", 5)}{cfgField("mysql_user", "建库账号", 128)}{cfgField("mysql_source", "节点数据库账号允许来源", 253)}</div>
        {cfgField("mysql_password", "建库账号密码", 4096, true)}{cfgField("mysql_ca", "MySQL CA（PEM）", 32768, true, true)}{cfgField("tls_cert", "节点 TLS 证书链（PEM）", 65536, false, true)}{cfgField("tls_key", "节点 TLS 私钥（PEM）", 32768, true, true)}
      </form>
    </Modal>
    <Modal open={!!job} title={job ? <>通过 SSH 添加节点 <small className="deploy-target">{job.username}@{job.host}:{job.port}</small></> : "节点部署"} onClose={() => setSelected("")} className="deploy-wizard" footer={job && <>
      <span className="muted">{STOPPABLE.includes(job.status) ? "关闭窗口后，可从部署记录继续查看。" : STATUS[job.status]}</span>
      {STOPPABLE.includes(job.status) && <button type="button" className="secondary deploy-stop" disabled={busy || job.cancel_requested} onClick={() => void operate("stop")}>{job.cancel_requested ? "正在停止…" : "停止"}</button>}
      {job.status === "succeeded" && <Link className="link" to={`/nodes/${encodeURIComponent(job.node_id)}`}>查看节点 →</Link>}
    </>}>
      {job && <>
      <ol className="deploy-steps">
      {STEPS.map(([key, label], index) => {
        const done = index < currentStep || job.status === "succeeded";
        const active = index === currentStep;
        return <li key={key} className={done ? "done" : ""} aria-current={active ? "step" : undefined}>
          <div className="deploy-step-heading"><span className="deploy-step-mark" aria-label={done ? "已完成" : undefined}>{done ? "✓" : ""}</span>{label}</div>
          {active && <div className="deploy-step-panel deploy-form">
        <strong>{job.status === "succeeded" ? "节点已就绪" : STATUS[job.status] || job.status}</strong>
        {error && <ErrorBar>{error}</ErrorBar>}
        {job.error && <ErrorBar>{job.error}</ErrorBar>}
        {job.status === "waiting_fingerprint" && <><p>请核对目标机器的 SSH 主机指纹：</p><code className="deploy-wrap">{job.fingerprint}</code><label className="deploy-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />我已核对这是要部署的机器</label><button disabled={busy || !confirmed} onClick={() => void operate("fingerprint", {fingerprint: job.fingerprint})}>确认并检查环境</button></>}
        {job.status === "waiting_confirm" && <>
          <p>{job.report?.system} / {job.report?.architecture} · 内存 {job.report?.memory_gb} GB · 磁盘剩余 {job.report?.disk_free_gb} GB</p><p>{job.report?.changes}</p>
          <p className="deploy-wrap">配置目录：/etc/beatrice/nodes/{job.node_id}；节点版本：{job.version}。</p>
          <label className="deploy-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />确认在这台专用机器执行{job.mode === "adopt" ? "接管" : job.mode === "reinstall" ? "重装" : "安装"}</label>
          <button disabled={busy || !confirmed} onClick={() => void operate("install", {confirm: true})}>开始{job.mode === "adopt" ? "接管" : job.mode === "reinstall" ? "重装" : "安装"}</button>
        </>}
        {job.status === "awaiting_auth" && <>
          <p>节点服务已安装。完成引擎配置后即可分配用户；网关模式使用平台配置，订阅模式需要账号持有人授权。</p>
          <div className="deploy-grid">{(["claude", "codex"] as const).map(engine => <div key={engine} className="deploy-engine"><b>{engine === "claude" ? "Claude Code" : "Codex"}</b><p>{job.engines[engine] ? "已通过检查" : "尚未完成授权"}</p><button className="secondary" disabled={busy} onClick={() => void operate("login", {engine})}>{job.engines[engine] ? "重新授权" : "开始授权"}</button></div>)}</div>
          <button className="secondary" disabled={busy} onClick={() => void operate("check")}>重新检查配置</button>
          <button disabled={busy || !job.engines.claude || !job.engines.codex} onClick={() => void operate("complete")}>完成部署</button>
        </>}
        {job.status === "running" && job.login && <>
          <p>{job.login.instruction}</p>{job.login.url && <a className="deploy-wrap" href={job.login.url} target="_blank" rel="noreferrer">打开账号授权页面</a>}{job.login.code && <code>{job.login.code}</code>}
          {job.engine === "claude" && <form onSubmit={e => {e.preventDefault(); void operate("input", {value: code}).then(() => setCode(""));}}><label>浏览器返回的授权码<input type="password" autoComplete="off" maxLength={4096} value={code} onChange={e => setCode(e.target.value)} /></label><button disabled={busy || !code.trim()}>提交授权码</button></form>}
        </>}
        {job.status === "succeeded" && <p>节点已就绪，可以在账号管理中分配用户。以后在「引擎与升级」维护节点版本。</p>}
        {["failed", "stopped"].includes(job.status) && <>
          <button disabled={busy} onClick={() => void operate("retry")}>核对状态后重试</button>
          <button className="secondary" disabled={busy} onClick={() => setEditingConnection(!editingConnection)}>修改登录凭据</button>
          {editingConnection && <form className="deploy-form" onSubmit={event => { event.preventDefault(); void operate("reconnect", connection); }}>
            <p className="muted">密码或私钥二选一；只更新本次任务的连接凭据，节点身份保持不变。</p>
            <label>SSH 密码<input type="password" value={connection.password} maxLength={4096} autoComplete="new-password" onChange={e => setConnection({...connection, password: e.target.value})} /></label>
            <label>SSH 私钥<textarea value={connection.private_key} maxLength={32768} rows={4} spellCheck={false} onChange={e => setConnection({...connection, private_key: e.target.value})} /></label>
            <label>私钥口令<input type="password" value={connection.passphrase} maxLength={4096} autoComplete="new-password" onChange={e => setConnection({...connection, passphrase: e.target.value})} /></label>
            <label>sudo 密码<input type="password" value={connection.sudo_password} maxLength={4096} autoComplete="new-password" onChange={e => setConnection({...connection, sudo_password: e.target.value})} /></label>
            <button disabled={busy || Boolean(connection.password) === Boolean(connection.private_key)}>更新凭据并重试</button>
          </form>}
        </>}
        {job.mode === "install" && ["failed", "stopped"].includes(job.status) && <><label className="deploy-check"><input type="checkbox" checked={cleanup} onChange={e => setCleanup(e.target.checked)} />清理本次创建的节点容器、数据卷、独立数据库和节点配置；已安装的宿主软件和系统设置保留</label><button className="secondary" disabled={busy || !cleanup} onClick={() => void operate("cleanup", {confirm: true})}>清理本次安装</button></>}
          </div>}
        </li>;
      })}
      </ol>
      {!!job.events?.length && <details className="deploy-history"><summary>步骤记录</summary><ol>{job.events.map((event, index) => <li key={index}>{STEPS.find(([key]) => key === event.step)?.[1] || event.step} · {new Date(event.at).toLocaleTimeString("zh-CN", {hour12: false})}</li>)}</ol></details>}
      </>}
    </Modal>
  </>;
}
