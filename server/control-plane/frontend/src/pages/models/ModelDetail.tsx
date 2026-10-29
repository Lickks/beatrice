// 模型目录右侧详情：一个模型的显示名、窗口、档位及来源、连接状态，以及设辅助 / 测试 / 编辑 / 删除覆盖。
import { enumLabel } from "../../labels";
import { MODEL_EFFORT_LABELS, type GlobalCatalogModel, type GlobalModelOverride } from "../../api";
import { Copyable } from "../../components/ui";
import { IconPlay } from "../../icons";
import { displayContextWindow, effortSourceBadge } from "./common";

export type ModelTestView = { ok: boolean; message: string; latencyMs?: number };

/** 目录条目 + 覆盖 → 展示用字段；列表和详情共用，口径一致。 */
export function modelView(model: GlobalCatalogModel, override: GlobalModelOverride | undefined, canEdit: boolean) {
  return {
    name: override?.display_name || model.display_name || model.name || model.id,
    window: displayContextWindow(model.id, override?.context_window || model.context_window),
    overridden: Boolean(canEdit && (model.override || (override && (override.display_name || override.context_window || override.manual || override.efforts?.length)))),
    oneshot: Boolean(override?.oneshot),
    manual: Boolean(override?.manual),
  };
}

export default function ModelDetail({
  model,
  override,
  canEdit,
  catalogSource,
  busy,
  testing,
  anyTesting,
  test,
  onTest,
  onToggleOneshot,
  onEdit,
  onDelete,
}: {
  model: GlobalCatalogModel;
  override: GlobalModelOverride | undefined;
  canEdit: boolean;
  catalogSource?: string | null;
  busy: boolean;
  testing: boolean;
  anyTesting: boolean;
  test?: ModelTestView;
  onTest: () => void;
  onToggleOneshot: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const v = modelView(model, override, canEdit);
  const efforts = model.efforts || [];
  const defaultEffort = model.default_effort || "";
  const source = model.effort_source;

  return (
    <>
      <div className="mp-dhead">
        <div className="mp-dtitle">
          <h2>{v.name}</h2>
          <Copyable text={model.id} />
        </div>
        <div className="mp-flags">
          {v.oneshot && <span className="badge strong">辅助模型</span>}
          {v.manual && <span className="badge strong">手工添加</span>}
          {v.overridden && <span className="badge ok">已覆盖</span>}
        </div>
      </div>

      <div className="mp-dactions">
        <button type="button" className="secondary" disabled={anyTesting} onClick={onTest} title="连接测试会产生少量真实 Token 消耗">
          <IconPlay />{testing ? "测试中…" : "测试连接"}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onToggleOneshot}>
          {v.oneshot ? "取消辅助模型" : "设为辅助模型"}
        </button>
        {canEdit && <button type="button" className="secondary" disabled={busy} onClick={onEdit}>编辑覆盖</button>}
        {v.overridden && <button type="button" className="danger" disabled={busy} onClick={onDelete}>删除覆盖</button>}
      </div>

      <dl className="pl mp-facts">
        <div className="pr"><dt>显示名</dt><dd>{v.name}</dd></div>
        <div className="pr"><dt>上下文窗口</dt><dd className="num">{v.window?.toLocaleString() || "-"}</dd></div>
        <div className="pr">
          <dt>推理档位</dt>
          <dd>
            {efforts.length ? (
              <span className="mp-chips">
                {efforts.map((effort) => (
                  <span key={effort} className={`effort-chip${effort === defaultEffort ? " on" : ""}`} title={effort === defaultEffort ? "默认档" : undefined}>
                    {MODEL_EFFORT_LABELS[effort] || effort}
                  </span>
                ))}
              </span>
            ) : (
              "-"
            )}
          </dd>
        </div>
        <div className="pr"><dt>档位来源</dt><dd className="mp-wrap">{effortSourceBadge(source)}</dd></div>
        <div className="pr"><dt>目录来源</dt><dd>{v.overridden ? "手动配置" : catalogSource ? enumLabel(catalogSource) : "-"}</dd></div>
        <div className="pr">
          <dt>连接状态</dt>
          <dd className="mp-wrap">
            {testing ? (
              <span className="badge warn">测试中</span>
            ) : test ? (
              <span className={test.ok ? "model-test-result ok" : "model-test-result err"}>
                <span className={`badge ${test.ok ? "ok" : "danger"}`}>{test.ok ? "成功" : "失败"}</span> {test.message}
                {test.latencyMs !== undefined && <span className="muted"> · {test.latencyMs} ms</span>}
              </span>
            ) : (
              <span className="faint">未测试</span>
            )}
          </dd>
        </div>
      </dl>

      {source?.detail && <p className="mp-hint">{source.detail}</p>}
      <p className="mp-hint">辅助模型跑标题、摘要这类碎活，每个引擎只能设一个。连接测试和档位探测都会消耗少量 token。</p>
      {!canEdit && <p className="mp-hint">当前引擎使用订阅认证，模型配置以官方目录为准，不能手工覆盖。</p>}
    </>
  );
}
