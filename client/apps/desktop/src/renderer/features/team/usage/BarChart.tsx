/**
 * 简单柱状图（纯 div，不引图表库）：每根柱子按最大值等比，悬停看原生 title；
 * 柱子多时只给首、中、尾打日期标签。
 */
import { cn } from '@/lib/utils';

import type { Bucket } from './model';

export function BarChart({
  buckets,
  format,
  height = 140,
  tone = 'default',
  ariaLabel,
}: {
  buckets: Bucket[];
  format: (v: number) => string;
  height?: number;
  tone?: 'default' | 'error';
  ariaLabel: string;
}) {
  const max = Math.max(0, ...buckets.map((b) => b.value));
  const labelAt = new Set([0, Math.floor((buckets.length - 1) / 2), buckets.length - 1]);
  return (
    <div role="img" aria-label={ariaLabel}>
      <div className="flex items-end gap-[2px]" style={{ height }}>
        {buckets.map((b) => (
          <div
            key={b.key}
            title={`${b.key} · ${format(b.value)}`}
            className="flex h-full min-w-0 flex-1 items-end"
            data-testid="usage-bar"
          >
            <div
              className={cn(
                'w-full rounded-t-[2px]',
                tone === 'error' ? 'bg-[var(--error-fg)]' : 'bg-[var(--text-secondary)]',
                b.value === 0 && 'opacity-20',
              )}
              style={{ height: max > 0 && b.value > 0 ? `${Math.max(2, (b.value / max) * 100)}%` : 1 }}
            />
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-[2px] text-10 tabular-nums text-[var(--text-tertiary)]">
        {buckets.map((b, i) => (
          <span key={b.key} className="min-w-0 flex-1 overflow-visible whitespace-nowrap">
            {labelAt.has(i) ? b.label : ''}
          </span>
        ))}
      </div>
    </div>
  );
}
