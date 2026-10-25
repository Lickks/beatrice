/**
 * 用量柱状图（纯 div，不引图表库），视觉照 Solo 设置 → 用量历史的「近 30 天每日」柱图：
 * 左侧 Y 轴刻度 + 半透明参考线、2px 圆角柱、零值日留 2px 底格、同一配色；
 * 悬停即时出深色浮层（日期 + 数值），不用要等一秒的原生 title；浮层贴着图表区顶部放在柱子旁边（右半边的柱子放左侧），
 * 不伸出图表、不盖住卡片标题行的切换。柱宽有上限，「1 天」只有一根柱子时不会铺满整张图；
 * 柱子多时只给首、中、尾打日期标签，首尾两个夹在图表区里，不伸出卡片。
 */
import '@/components/settings/usage/usageCharts.css';

import { useState } from 'react';

import { niceTicks, type Bucket } from './model';

const MAX_BAR_PX = 28;

export function BarChart({
  buckets,
  format,
  height = 140,
  tone = 'default',
  integer = false,
  ariaLabel,
}: {
  buckets: Bucket[];
  format: (v: number) => string;
  height?: number;
  tone?: 'default' | 'error';
  /** 计数类（运行次数）：刻度只取整数 */
  integer?: boolean;
  ariaLabel: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(0, ...buckets.map((b) => b.value));
  const ticks = niceTicks(max, integer);
  const labelAt = new Set([0, Math.floor((buckets.length - 1) / 2), buckets.length - 1]);
  const color = tone === 'error' ? 'var(--error-fg)' : 'var(--usage-model-1)';
  const hovered = active === null ? undefined : buckets[active];
  const at = active === null ? 0 : (active + 0.5) / buckets.length;

  return (
    <div role="img" aria-label={ariaLabel} className="flex gap-1.5">
      {ticks.length > 0 && (
        <div className="relative w-[5ch] shrink-0" style={{ height }}>
          {ticks.map((v) => (
            <span
              key={v}
              className="absolute right-0 translate-y-1/2 whitespace-nowrap text-11 leading-none tabular-nums text-[var(--text-tertiary)]"
              style={{ bottom: (v / max) * height }}
            >
              {format(v)}
            </span>
          ))}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="relative" style={{ height }} onPointerLeave={() => setActive(null)}>
          {ticks.map((v) => (
            <div
              key={v}
              className="absolute inset-x-0 border-t border-[var(--border-default)] opacity-50"
              style={{ bottom: (v / max) * height }}
            />
          ))}
          <div className="absolute inset-0 flex items-end gap-[3px]">
            {buckets.map((b, i) => (
              <div
                key={b.key}
                data-testid="usage-bar"
                onPointerEnter={() => setActive(i)}
                className="flex h-full min-w-0 flex-1 items-end justify-center"
              >
                <div
                  className="w-full rounded-[2px] transition-opacity"
                  style={{
                    maxWidth: MAX_BAR_PX,
                    height: max > 0 && b.value > 0 ? Math.max(3, Math.round((b.value / max) * height)) : 2,
                    backgroundColor: b.value > 0 ? color : 'var(--surface-chip)',
                    opacity: active !== null && active !== i ? 0.55 : 1,
                  }}
                />
              </div>
            ))}
          </div>
          {hovered && (
            <div
              aria-hidden
              data-testid="usage-bar-tooltip"
              className="pointer-events-none absolute top-0 z-10 w-max max-w-[240px] select-none rounded-xl bg-[var(--tooltip-bg)] px-3 py-2.5 text-[var(--tooltip-text)]"
              style={
                at > 0.5
                  ? { right: `calc(${(1 - at) * 100}% + 10px)` }
                  : { left: `calc(${at * 100}% + 10px)` }
              }
            >
              <div className="text-11 leading-none opacity-60">{hovered.key}</div>
              <div className="mt-1.5 text-16 font-medium leading-none tabular-nums">{format(hovered.value)}</div>
            </div>
          )}
        </div>
        <div className="relative mt-1.5 h-[14px] text-11 leading-[14px] tabular-nums text-[var(--text-tertiary)]">
          {buckets.map((b, i) =>
            labelAt.has(i) ? (
              // 标签都是「MM-DD」5 个等宽字：以柱子中心居中，再夹在图表区里，首尾不伸出卡片
              <span
                key={b.key}
                className="absolute top-0 w-[5ch] whitespace-nowrap text-center"
                style={{ left: `clamp(0px, calc(${((i + 0.5) / buckets.length) * 100}% - 2.5ch), calc(100% - 5ch))` }}
              >
                {b.label}
              </span>
            ) : null,
          )}
        </div>
      </div>
    </div>
  );
}
