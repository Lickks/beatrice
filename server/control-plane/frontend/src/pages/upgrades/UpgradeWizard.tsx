// 升级节点向导（spec-A 8.5）：整页三步。第三步核对并勾选确认后，才打开影响单开始升级。
import { useState } from "react";
import { startNodeUpgrade, type ControlPlaneNode, type NodeImage, type NodeUpgradeJob } from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { fmtTime, parseTime } from "../../format";
import { ImpactBatch, ImpactSheet } from "../../ui";
import { cmpVersion, fmtBytes } from "./upgradeUtil";

const STEP_NAMES = ["选版本", "选节点", "核对并确认"];

export function UpgradeWizard({
  nodes,
  images,
  initial,
  onCancel,
  onStarted,
  onError,
}: {
  nodes: ControlPlaneNode[];
  images: NodeImage[];
  initial: { step: 1 | 2; version: string | null; nodeIds: string[] };
  onCancel: () => void;
  onStarted: (job: NodeUpgradeJob) => void;
  onError: (msg: string) => void;
}) {
  const { token } = useAuth();
  const tk = token ?? "";
  const [step, setStep] = useState<1 | 2 | 3>(initial.step);
  const [version, setVersion] = useState<string | null>(initial.version ?? images[0]?.version ?? null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(initial.nodeIds));
  const [confirmed, setConfirmed] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const image = images.find((i) => i.version === version);
  const chosen = nodes.filter((n) => picked.has(n.id));
  const downgrades = chosen.filter((n) => version && n.server_version && cmpVersion(n.server_version, version) === 1);

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const start = async () => {
    if (!version || busy) return;
    setBusy(true);
    try {
      const job = await startNodeUpgrade(tk, version, [...picked]);
      setSheetOpen(false);
      onStarted(job);
    } catch (err) {
      setSheetOpen(false);
      onError(`下发失败：admin_node_upgrade_start · ${friendlyError(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const canNext = step === 1 ? !!version : step === 2 ? picked.size > 0 : false;

  return (
    <section className="pu-wizard" aria-label="升级节点向导">
      <header className="pu-wizard-head">
        <h2>升级节点</h2>
        <ol className="pu-steps" aria-label="步骤">
          {STEP_NAMES.map((name, i) => {
            const n = (i + 1) as 1 | 2 | 3;
            return (
              <li key={name} className={n === step ? "is-on" : n < step ? "is-done" : undefined} aria-current={n === step ? "step" : undefined}>
                {n}. {name}
              </li>
            );
          })}
        </ol>
      </header>

      {step === 1 && (
        <div className="pu-step">
          {images.length === 0 ? (
            <p className="pf-note">还没有上传节点镜像，先上传镜像再升级。</p>
          ) : (
            <ul className="pu-radio-list" role="radiogroup" aria-label="选择版本">
              {images.map((img) => {
                const inUse = nodes.filter((n) => n.server_version === img.version).length;
                const uploaded = parseTime(img.uploaded_at);
                return (
                  <li key={img.version}>
                    <label>
                      <input
                        type="radio"
                        name="upgrade-version"
                        value={img.version}
                        checked={version === img.version}
                        onChange={() => setVersion(img.version)}
                      />
                      <span className="mono">{img.version}</span>
                      <span className="pu-muted">
                        {fmtBytes(img.size)} · 上传 {fmtTime(uploaded)} · 在用 {inUse} 台
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {step === 2 && version && (
        <div className="pu-step">
          <div className="pf-toolbar">
            <button
              type="button"
              className="btn"
              onClick={() => setPicked(new Set(nodes.filter((n) => n.server_version !== version).map((n) => n.id)))}
            >
              选择版本不同的
            </button>
            <button type="button" className="btn" onClick={() => setPicked(new Set(nodes.map((n) => n.id)))}>
              全选
            </button>
            <button type="button" className="btn" onClick={() => setPicked(new Set())}>
              清空
            </button>
            <span className="muted">
              升级到 {version} · 已选 {picked.size} / {nodes.length}
            </span>
          </div>
          <table className="table pu-node-pick" aria-label="选择节点">
            <thead>
              <tr>
                <th className="col-check" />
                <th>节点</th>
                <th>当前版本</th>
                <th>标注</th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((n) => {
                const same = n.server_version === version;
                const down = !same && !!n.server_version && cmpVersion(n.server_version, version) === 1;
                return (
                  <tr key={n.id}>
                    <td className="col-check">
                      <input type="checkbox" aria-label={`选择 ${n.name}`} checked={picked.has(n.id)} onChange={() => toggle(n.id)} />
                    </td>
                    <td>{n.name}</td>
                    <td className="mono">{n.server_version || "未知"}</td>
                    <td>
                      {same && <span className="pu-muted">已是该版本</span>}
                      {down && <span className="pf-warn">降级</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {step === 3 && version && (
        <div className="pu-step">
          <p>
            把 {chosen.length} 台节点升级到 {version}（{fmtBytes(image?.size)}）：
          </p>
          <ul className="pu-confirm-list">
            {chosen.map((n) => (
              <li key={n.id}>
                {n.name} <span className="mono">{n.server_version || "未知"}</span> → <span className="mono">{version}</span>
              </li>
            ))}
          </ul>
          <ul className="pf-note">
            <li>这些节点会先全部停服，再一起换成新版本；哪台起不来会自动换回原来的镜像。</li>
            <li>节点上正在跑的会话和任务会中断。</li>
            <li>开始前请先暂停用户访问，并让 DBA 备份数据库。</li>
            {downgrades.length > 0 && <li className="pf-warn">包含降级。如果新版本改过表结构，旧版本起不来，会被自动换回。</li>}
          </ul>
          <label className="pf-check">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            <span>我已暂停用户访问，并已让 DBA 备份数据库</span>
          </label>
        </div>
      )}

      <footer className="pu-wizard-foot">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          取消
        </button>
        {step > 1 && (
          <button type="button" className="btn" onClick={() => setStep((step - 1) as 1 | 2 | 3)} disabled={busy}>
            上一步
          </button>
        )}
        {step < 3 && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canNext}
            onClick={() => setStep((step + 1) as 1 | 2 | 3)}
          >
            下一步
          </button>
        )}
        {step === 3 && (
          <button type="button" className="btn btn-primary" disabled={!confirmed || busy || chosen.length === 0} onClick={() => setSheetOpen(true)}>
            {busy ? "下发中…" : `开始升级 ${chosen.length} 台`}
          </button>
        )}
      </footer>

      <ImpactSheet
        open={sheetOpen}
        title="升级节点"
        onClose={() => setSheetOpen(false)}
        busy={busy}
        who={<ImpactBatch noun="节点" names={chosen.map((n) => n.name)} />}
        what={`升级到 ${version ?? ""}（${fmtBytes(image?.size)}）`}
        undo="哪台起不来会自动换回原来的镜像"
        now={busy ? "处理中" : "未开始"}
        primary={{ label: "开始升级", onClick: () => void start(), danger: true }}
      >
        <ul className="pf-note">
          <li>这些节点会先全部停服，再一起换成新版本；哪台起不来会自动换回原来的镜像。</li>
          <li>节点上正在跑的会话和任务会中断。</li>
          <li>开始前请先暂停用户访问，并让 DBA 备份数据库。</li>
          {downgrades.length > 0 && <li className="pf-warn">包含降级。如果新版本改过表结构，旧版本起不来，会被自动换回。</li>}
        </ul>
      </ImpactSheet>
    </section>
  );
}
