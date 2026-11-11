// 阶梯漏斗：每一级一根柱（高度按占第一级的比例），两级之间写「掉了几个」，点它筛出掉队的那批。
import { ReactNode } from "react";

export type FunnelStep = { key: string; label: string; value: number; hint?: ReactNode };
export type FunnelDrop = { key: string; label: string; value: number };

export function Funnel({
  steps,
  drops,
  active,
  onPick,
}: {
  steps: FunnelStep[];
  /** drops[i] 是 steps[i] → steps[i+1] 之间掉队的那批；value 为 0 不显示 */
  drops: (FunnelDrop | null)[];
  active?: string;
  onPick?: (key: string) => void;
}) {
  const top = Math.max(1, steps[0]?.value || 0);
  return (
    <div className="funnel" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((s, i) => {
        const pct = (s.value / top) * 100;
        const d = drops[i];
        return (
          <div key={s.key} className={`funnel-step${active === s.key ? " on" : ""}`}>
            <button type="button" className="funnel-head" onClick={() => onPick?.(s.key)} disabled={!onPick}>
              <span className="funnel-l">{s.label}</span>
              <b>{s.value}</b>
              <em>
                {i === 0 ? "起点" : steps[0].value ? `占起点 ${Math.round(pct)}%` : "—"}
                {s.hint && <> · {s.hint}</>}
              </em>
            </button>
            <div className="funnel-bar" aria-hidden>
              <i style={{ height: `${Math.max(s.value ? 4 : 0, pct)}%`, opacity: 1 - i * (0.5 / Math.max(1, steps.length - 1)) }} />
            </div>
            {d && d.value > 0 && (
              <button type="button" className={`funnel-drop${active === d.key ? " on" : ""}`} onClick={() => onPick?.(d.key)} disabled={!onPick} title={`点开看是哪 ${d.value} 个`}>
                <span>−{d.value}</span>
                {d.label}
              </button>
            )}
            {!(d && d.value > 0) && <span className="funnel-drop-gap" />}
          </div>
        );
      })}
    </div>
  );
}
