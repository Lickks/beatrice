// 模型详情（spec-B 2.5 / 2.7）。右侧面板；唯一主角：连接状态与档位；唯一动作：测试连接。
import type { EffortSource } from "../../api";
import { Copyable, MoreMenu, StatusMark } from "../../ui";
import { MODEL_EFFORT_LABELS } from "../../api";
import { enumLabel } from "../../labels";

export type TestState = { status: "testing" } | { status: "ok"; ms: number } | { status: "fail"; reason: string };

export type CatalogRow = {
  id: string;
  name: string;
  ctx: number | null;
  efforts: string[];
  defaultEffort: string | null;
  source: EffortSource | null;
  manual: boolean;
  hasOverride: boolean;
  overrideEfforts: string[];
  overrideDisplayName: string;
  oneshot: boolean;
  catalogSource: string | null;
};

/** 档位来源标记（spec-B 2.5）：返回标记文字、悬停说明与说明文字。 */
export function effortBadge(src: EffortSource | null): { text: string; title?: string } {
  if (!src) return { text: "-" };
  if (src.source === "custom") return { text: "自定义" };
  if (src.source === "probe") {
    const parts: string[] = [];
    if (src.confidence === "high") parts.push("实测");
    else if (src.confidence === "low") parts.push("推测（未核实）");
    else parts.push("实测");
    if (src.native_effort_effective === false) {
      parts.push(src.native_protocol === "messages" ? "Anthropic 端点不识别 effort" : `${src.native_protocol ?? src.protocol ?? "原生"} 端点不识别 effort`);
    }
    return {
      text: parts.join(" · "),
      title: src.confidence === "low" ? "上游未拒绝基线里的任何档，档位为基线值" : undefined,
    };
  }
  if (src.source === "reported") return { text: "目录上报" };
  if (src.source === "bundled") return { text: "Codex 自带目录" };
  return { text: "推测（未探测）", title: "上游未提供能力信息，按模型名基线，可能不准" };
}

export function effortLine(efforts: string[], def: string | null) {
  if (!efforts.length) return <span className="muted">-</span>;
  return (
    <>
      {efforts.map((e, i) => {
        const label = MODEL_EFFORT_LABELS[e] ?? e;
        return (
          <span key={e}>
            {i > 0 && " · "}
            {e === def ? <strong>{label}（默认档）</strong> : label}
          </span>
        );
      })}
    </>
  );
}

export function ConnMark({ test }: { test?: TestState }) {
  if (!test) return <StatusMark tone="off">未测试</StatusMark>;
  if (test.status === "testing") return <StatusMark tone="busy">测试中…</StatusMark>;
  if (test.status === "ok") return <StatusMark tone="ok">成功 · {test.ms} ms</StatusMark>;
  return (
    <>
      <StatusMark tone="bad">失败</StatusMark>
      <div className="pf-reason">{test.reason}</div>
    </>
  );
}

export function ModelDetail({
  row,
  engineLabel,
  sourceNode,
  sub,
  test,
  testing,
  oneshotBusy,
  onTest,
  onClose,
  onEdit,
  onToggleOneshot,
  onDeleteOverride,
}: {
  row: CatalogRow;
  engineLabel: string;
  sourceNode: string | null;
  sub: boolean;
  test?: TestState;
  testing: boolean;
  oneshotBusy: boolean;
  onTest: () => void;
  onClose: () => void;
  onEdit: () => void;
  onToggleOneshot: () => void;
  onDeleteOverride: () => void;
}) {
  const subNote = "当前引擎使用订阅认证，模型配置以官方目录为准，不能手工覆盖。";
  return (
    <aside className="model-detail" aria-label={`模型详情 ${row.name}`}>
      <header className="detail-head">
        <div>
          <h2>
            {row.name}
            {row.oneshot && <span className="pf-tag">辅助模型</span>}
            {row.manual && <span className="pf-tag">手工添加</span>}
          </h2>
          <div className="mono muted">
            <Copyable value={row.id} mono>
              {row.id}
            </Copyable>
          </div>
        </div>
        <button type="button" className="btn-icon" aria-label="关闭" onClick={onClose}>
          ✕
        </button>
      </header>

      <div className="detail-actions">
        <button type="button" className="btn btn-primary" onClick={onTest} disabled={testing}>
          {test?.status === "testing" ? "测试中…" : "测试连接"}
        </button>
        <button type="button" className="btn" onClick={onToggleOneshot} disabled={oneshotBusy}>
          {row.oneshot ? "取消辅助模型" : "设为辅助模型"}
        </button>
        <button type="button" className="btn" onClick={onEdit} disabled={sub} title={sub ? subNote : undefined}>
          编辑覆盖
        </button>
        {row.hasOverride && (
          <MoreMenu
            items={[
              {
                key: "del",
                label: "删除覆盖",
                danger: true,
                disabled: sub,
                disabledReason: sub ? "订阅认证下不能删除覆盖" : undefined,
                onSelect: onDeleteOverride,
              },
            ]}
          />
        )}
      </div>
      {sub && <p className="pf-note">{subNote}</p>}

      <dl className="pf-kv">
        <dt>显示名</dt>
        <dd>{row.overrideDisplayName || row.name}</dd>
        <dt>上下文窗口</dt>
        <dd>{row.ctx != null ? row.ctx.toLocaleString("en-US") : "-"}</dd>
        <dt>目录来源</dt>
        <dd>
          {row.hasOverride ? "手动配置" : enumLabel(row.catalogSource)}
          {sourceNode ? `（来自 ${sourceNode}）` : ""}
        </dd>
        <dt>覆盖</dt>
        <dd>{row.manual ? "手工添加" : row.hasOverride ? "已覆盖" : "—"}</dd>
        <dt>引擎</dt>
        <dd>{engineLabel}</dd>
      </dl>

      <section className="detail-block">
        <h3>推理档位</h3>
        <p>
          {row.efforts.length ? effortLine(row.efforts, row.defaultEffort) : <span className="muted">-</span>}
        </p>
        <p className="muted">
          档位来源：
          <span title={effortBadge(row.source).title}>{effortBadge(row.source).text}</span>
        </p>
        {row.source?.detail && <p className="pf-note">{row.source.detail}</p>}
      </section>

      <section className="detail-block">
        <h3>连接</h3>
        <ConnMark test={test} />
      </section>

      <p className="pf-note">辅助模型跑标题、摘要这类碎活，每个引擎只能设一个。连接测试和档位探测都会消耗少量 token。</p>
    </aside>
  );
}
