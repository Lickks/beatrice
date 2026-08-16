/**
 * AwbUsageChip — AWB 会话的用量指示器（P1）。
 *
 * 替代 TodaySpendChip 的本地订阅额度条：AWB 会话的用量事实在 Server
 * （每 turn 已通过 usage_report 上报），这里读回 operator_usage 展示：
 *   - 主 chip：30 天累计 tokens + 估算花费
 *   - tooltip：今日 / 区间 turn 数、input/output/cache 明细、近期 turn 列表
 *
 * 设计对齐 TodaySpendChip 的形态（极小 chip，不抢主界面）；读不到用量时
 * 不显示（返回 null），绝不用占位内容挡住会话。
 */

import React from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { formatCompactTokens } from '@/lib/usageFormat';
import { Tip } from '@/components/ui/tooltip';
import { useAwbUsage } from '@/hooks/useAwbUsage';

export function AwbUsageChip({ enabled = true }: { enabled?: boolean }) {
  const { t } = useTranslation();
  const { data, status } = useAwbUsage(enabled);

  // 未配置 / 读取失败 / 空数据都不显示 —— 用量是展示性的，不该成为噪音。
  if (status !== 'ready' || !data) return null;

  const { totals, series, recent } = data;
  const totalTokens = totals.input_tokens + totals.output_tokens;
  const today = series.length > 0 ? series[series.length - 1] : null;
  const todayTokens = today ? today.input_tokens + today.output_tokens : 0;

  const costLabel =
    totals.total_cost_usd > 0
      ? ` · $${totals.total_cost_usd.toFixed(2)}`
      : '';

  const tooltipNode = (
    <div className="flex flex-col gap-1.5 p-1 text-12">
      <div className="flex items-center gap-2">
        <span className="text-sidebar-muted">{t('awbUsage.tooltip.title')}</span>
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1">
        <span className="text-sidebar-muted">{t('awbUsage.tooltip.turns')}</span>
        <span>{totals.turns}</span>
        {today ? (
          <>
            <span className="text-sidebar-muted">{t('awbUsage.tooltip.today')}</span>
            <span>
              {formatCompactTokens(todayTokens)}
              {today.total_cost_usd > 0 ? ` · $${today.total_cost_usd.toFixed(2)}` : ''}
            </span>
          </>
        ) : null}
        <span className="text-sidebar-muted">{t('awbUsage.tooltip.input')}</span>
        <span>{formatCompactTokens(totals.input_tokens)}</span>
        <span className="text-sidebar-muted">{t('awbUsage.tooltip.output')}</span>
        <span>{formatCompactTokens(totals.output_tokens)}</span>
        <span className="text-sidebar-muted">{t('awbUsage.tooltip.cacheRead')}</span>
        <span>{formatCompactTokens(totals.cache_read_tokens)}</span>
        <span className="text-sidebar-muted">{t('awbUsage.tooltip.cacheCreate')}</span>
        <span>{formatCompactTokens(totals.cache_creation_tokens)}</span>
      </div>
      {recent.length > 0 ? (
        <>
          <div className="mt-1 border-t border-border pt-1.5">
            <div className="mb-1 text-sidebar-muted">{t('awbUsage.tooltip.recent')}</div>
            <div className="flex flex-col gap-1">
              {recent.slice(0, 5).map((turn) => (
                <div key={turn.id} className="flex items-center justify-between gap-3">
                  <span className="truncate text-sidebar-muted">
                    {turn.model ?? t('awbUsage.tooltip.unknownModel')}
                  </span>
                  <span className="shrink-0">
                    {formatCompactTokens((turn.input_tokens ?? 0) + (turn.output_tokens ?? 0))}
                    {turn.total_cost_usd ? ` · $${Number(turn.total_cost_usd).toFixed(2)}` : ''}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );

  return (
    <div className="inline-flex h-5 shrink-0 items-center">
      <Tip text={tooltipNode}>
        <span
          tabIndex={-1}
          className={cn(
            'inline-flex h-5 items-center gap-1 rounded-full px-2 text-11',
            'text-sidebar-muted transition-colors hover:bg-sidebar-item-hover',
          )}
        >
          <span>{formatCompactTokens(totalTokens)}</span>
          {costLabel ? <span className="text-foreground/60">{costLabel}</span> : null}
        </span>
      </Tip>
    </div>
  );
}
