// 添加 / 编辑模型覆盖（spec-B 2.4）。唯一主角：模型 id 与上下文窗口；唯一动作：保存。
import { useState, type FormEvent } from "react";
import { setGlobalModelOverride, MODEL_EFFORT_LABELS, MODEL_EFFORT_OPTIONS, MODEL_ENGINE_LABELS, type ControlSettings, type ModelEngine } from "../../api";
import { friendlyError } from "../../errors";
import { Modal, useToast } from "../../ui";
import { useAuth } from "../../auth";

/** Claude 系列：去掉末尾 [...] 后缀，转小写，以 claude 开头或恰好是 opus / sonnet / haiku。 */
export function isClaudeModel(id: string): boolean {
  const base = id.trim().replace(/\[[^\]]*\]$/, "").toLowerCase();
  return base.startsWith("claude") || base === "opus" || base === "sonnet" || base === "haiku";
}

export type OverrideDraft = {
  id: string;
  editing: boolean;
  displayName: string;
  context: number | null;
  manual: boolean;
  efforts: string[];
};

export function ModelFormModal({
  engine,
  draft,
  onClose,
  onSaved,
}: {
  engine: ModelEngine;
  draft: OverrideDraft;
  onClose: () => void;
  onSaved: (settings: ControlSettings, modelId: string) => void;
}) {
  const { token } = useAuth();
  const notify = useToast();
  const [id, setId] = useState(draft.id);
  const [displayName, setDisplayName] = useState(draft.displayName);
  const [claudeCtx, setClaudeCtx] = useState<number>(draft.context && draft.context >= 1_000_000 ? 1_000_000 : 200_000);
  const [ctxText, setCtxText] = useState(draft.context ? String(draft.context) : "");
  const [manual, setManual] = useState(draft.manual);
  const [efforts, setEfforts] = useState<string[]>(draft.efforts);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const claude = isClaudeModel(id);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token || saving) return;
    const modelId = id.trim();
    if (!modelId) return setError("模型 id 必填");
    let context: number;
    if (claude) {
      context = claudeCtx >= 1_000_000 ? 1_000_000 : 200_000;
    } else {
      context = Number(ctxText);
      if (!Number.isInteger(context) || context <= 0) return setError("上下文窗口必须是正整数");
    }
    setError(null);
    setSaving(true);
    try {
      const settings = await setGlobalModelOverride(token, engine, modelId, {
        display_name: displayName.trim() || null,
        context_window: context,
        manual,
        efforts: efforts.length ? efforts : null,
      });
      notify({ text: `模型 ${modelId} 在 ${MODEL_ENGINE_LABELS[engine]} 下的配置已保存` });
      onSaved(settings, modelId);
    } catch (err) {
      notify({ text: `模型覆盖保存失败：admin_global_model_override_set · ${friendlyError(err)}`, tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  const toggleEffort = (eff: string) =>
    setEfforts((cur) => (cur.includes(eff) ? cur.filter((x) => x !== eff) : [...cur, eff]));

  return (
    <Modal
      open
      title={draft.editing ? `编辑覆盖 · ${draft.id}` : "添加模型"}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="submit" form="model-form" className="btn btn-primary" disabled={saving}>
            {saving ? "保存中..." : "保存"}
          </button>
        </>
      }
    >
      <form id="model-form" className="pf-form" onSubmit={submit}>
        <label className="pf-field">
          <span>模型 id</span>
          <input
            className="input mono"
            value={id}
            readOnly={draft.editing}
            onChange={(e) => setId(e.target.value)}
            autoFocus={!draft.editing}
          />
        </label>

        <div className="pf-field">
          <span>上下文窗口</span>
          {claude ? (
            <div className="pf-radio">
              <label>
                <input type="radio" name="ctx" checked={claudeCtx === 200_000} onChange={() => setClaudeCtx(200_000)} /> 200,000（标准）
              </label>
              <label>
                <input type="radio" name="ctx" checked={claudeCtx === 1_000_000} onChange={() => setClaudeCtx(1_000_000)} /> 1,000,000（1M，需 extra usage）
              </label>
            </div>
          ) : (
            <input
              className="input mono"
              type="number"
              min={1000}
              max={10_000_000}
              value={ctxText}
              onChange={(e) => setCtxText(e.target.value)}
            />
          )}
        </div>

        <label className="pf-field">
          <span>显示名（可空）</span>
          <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </label>

        <label className="pf-check">
          <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} />
          <span>手工添加：上游目录没报也算可用，并出现在分组勾选里</span>
        </label>

        <div className="pf-field">
          <span>可用档位（都不勾 = 自动：上报 / 探测 / 按模型名推测）</span>
          <div className="pf-check-grid">
            {MODEL_EFFORT_OPTIONS[engine].map((eff) => (
              <label key={eff} className="pf-check">
                <input type="checkbox" checked={efforts.includes(eff)} onChange={() => toggleEffort(eff)} />
                <span>{MODEL_EFFORT_LABELS[eff] ?? eff}</span>
              </label>
            ))}
          </div>
        </div>

        {error && <p className="step-error">■ {error}</p>}
      </form>
    </Modal>
  );
}
