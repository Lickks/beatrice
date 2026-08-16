/**
 * AwbUsageSection — 设置页「用量和计费」tab 的 AWB 用户个人用量区块。
 *
 * 原版该 tab 是 Cindy 云计费（订阅/充值/订单），AWB 产品模式下无意义。
 * 这里在 AWB 模式下用该 tab 展示登录 operator 的个人模型用量（非会话口径）：
 *   - 汇总条：近 N 天 token 累计（input/output/cache）、花费、turn 数
 *   - 日趋势：每日 token 柱状条（近 30 天，缺失日补零）
 *   - 近期 turn：最近若干条 turn 的 token/花费/模型明细
 *
 * 数据来自 Server `operator_usage` RPC（每 turn 的 usage_report 已上报）。
 * 读取失败降级为空态提示，不挡其他设置项。
 */

import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCcw } from 'lucide-react';

import { cn } from '@/lib/utils';
import { formatCompactTokens } from '@/lib/usageFormat';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  useAwbOperatorUsage,
  type AwbOperatorUsage,
  type AwbOperatorUsageSeriesPoint,
} from '@/hooks/useAwbOperatorUsage';

const DAILY_BAR_MAX_WIDTH = 100;

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatDateTime(value: string | null, locale: string): string {
  if (!value) return '—';
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return value;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(timestamp);
  } catch {
    return value;
  }
}

/** 每日 token 总和（input + output），柱高按窗口最大值归一化。 */
function dailyTokenMax(series: AwbOperatorUsageSeriesPoint[]): number {
  let max = 0;
  for (const p of series) {
    const tokens = p.input_tokens + p.output_tokens;
    if (tokens > max) max = tokens;
  }
  return max || 1;
}

function SummaryTile({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <p className="text-11 leading-4 text-[var(--text-tertiary)]">{label}</p>
      <p className="truncate text-16 font-medium leading-6 tracking-[-0.01em] tabular-nums text-[var(--text-primary)]">
        {value}
      </p>
      {hint ? (
        <p className="truncate text-10 leading-4 text-[var(--text-tertiary)]">{hint}</p>
      ) : null}
    </div>
  );
}

function RecentTurnRow({
  turn,
  locale,
}: {
  turn: AwbOperatorUsage['recent'][number];
  locale: string;
}) {
  const { t } = useTranslation();
  const tokens =
    (turn.input_tokens ?? 0) + (turn.output_tokens ?? 0) + (turn.cache_read_tokens ?? 0);
  const cost = turn.total_cost_usd ? formatUsd(Number(turn.total_cost_usd)) : null;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-5 py-3">
      <div className="min-w-0">
        <p className="truncate text-12 font-medium text-[var(--text-primary)]">
          {turn.model ?? t('awbUsage.recent.unknownModel')}
        </p>
        <p className="mt-0.5 truncate text-10 text-[var(--text-tertiary)]">
          {formatDateTime(turn.created_at, locale)}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <span className="text-12 tabular-nums text-[var(--text-primary)]">
          {formatCompactTokens(tokens)}
        </span>
        {cost ? (
          <span className="text-11 tabular-nums text-[var(--text-tertiary)]">{cost}</span>
        ) : null}
      </div>
    </div>
  );
}

export function AwbUsageSection() {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const { data, status, error, refetch } = useAwbOperatorUsage(true, 30);

  const dailyMax = useMemo(() => dailyTokenMax(data?.series ?? []), [data]);

  if (status === 'loading' && !data) {
    return (
      <div className="flex min-h-[160px] items-center justify-center">
        <Spinner size={18} />
      </div>
    );
  }

  if (status === 'error' && !data) {
    return (
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-6">
        <p className="text-12 leading-5 text-[var(--text-secondary)]">
          {t('awbUsage.unavailable')}
        </p>
        {error ? (
          <p className="mt-1 truncate text-10 text-[var(--text-tertiary)]">{error}</p>
        ) : null}
      </div>
    );
  }

  if (status === 'idle' || !data) {
    return (
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-6">
        <p className="text-12 leading-5 text-[var(--text-secondary)]">
          {t('awbUsage.notConfigured')}
        </p>
      </div>
    );
  }

  const { totals, series, recent } = data;
  const totalTokens = totals.input_tokens + totals.output_tokens;
  const lastPoint = series.length > 0 ? series[series.length - 1] : null;
  const todayTokens = lastPoint ? lastPoint.input_tokens + lastPoint.output_tokens : 0;

  return (
    <div className="flex flex-col gap-8">
      {/* 汇总条 */}
      <section aria-label={t('awbUsage.summary.title')}>
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-14 font-medium text-[var(--text-primary)]">
            {t('awbUsage.summary.title')}
          </h3>
          <button
            type="button"
            onClick={() => refetch()}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-default)] px-3 text-11 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover-soft)]"
          >
            <RefreshCcw size={12} />
            {t('awbUsage.refresh')}
          </button>
        </div>
        <div className="mt-3 flex flex-wrap items-stretch gap-x-8 gap-y-4 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-4">
          <SummaryTile
            label={t('awbUsage.summary.tokens')}
            value={formatCompactTokens(totalTokens)}
            hint={t('awbUsage.summary.days', { count: 30 })}
          />
          <SummaryTile
            label={t('awbUsage.summary.today')}
            value={formatCompactTokens(todayTokens)}
          />
          <SummaryTile
            label={t('awbUsage.summary.cost')}
            value={
              totals.total_cost_usd > 0 ? formatUsd(totals.total_cost_usd) : t('awbUsage.noCost')
            }
          />
          <SummaryTile label={t('awbUsage.summary.turns')} value={String(totals.turns)} />
        </div>
      </section>

      {/* 日趋势 */}
      {series.length > 0 && (
        <section aria-label={t('awbUsage.daily.title')}>
          <h3 className="text-14 font-medium text-[var(--text-primary)]">
            {t('awbUsage.daily.title')}
          </h3>
          <p className="mt-1 text-12 leading-5 text-[var(--text-secondary)]">
            {t('awbUsage.daily.description')}
          </p>
          <div className="mt-3 flex h-24 items-end gap-[3px] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 pb-3 pt-4">
            {series.map((p) => {
              const tokens = p.input_tokens + p.output_tokens;
              const height = Math.max(2, Math.round((tokens / dailyMax) * 100));
              return (
                <Tip
                  key={p.day}
                  text={
                    <div className="flex flex-col gap-0.5 p-1 text-11">
                      <span>{p.day}</span>
                      <span>
                        {formatCompactTokens(tokens)}
                        {p.total_cost_usd > 0
                          ? ` · ${formatUsd(p.total_cost_usd)}`
                          : ''}
                      </span>
                    </div>
                  }
                >
                  <div
                    className={cn(
                      'min-w-0 flex-1 rounded-sm',
                      tokens > 0 ? 'bg-[var(--text-primary)]' : 'bg-[var(--surface-chip)]',
                    )}
                    style={{ height: `${height}%` }}
                    role="img"
                    aria-label={`${p.day}: ${formatCompactTokens(tokens)}`}
                  />
                </Tip>
              );
            })}
          </div>
        </section>
      )}

      {/* 近期 turn */}
      {recent.length > 0 && (
        <section aria-label={t('awbUsage.recent.title')}>
          <h3 className="text-14 font-medium text-[var(--text-primary)]">
            {t('awbUsage.recent.title')}
          </h3>
          <div className="mt-3 divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
            {recent.slice(0, 10).map((turn) => (
              <RecentTurnRow key={turn.id} turn={turn} locale={locale} />
            ))}
          </div>
        </section>
      )}

      {/* 空态：无任何用量 */}
      {series.length === 0 && recent.length === 0 && (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-6">
          <p className="text-12 leading-5 text-[var(--text-secondary)]">
            {t('awbUsage.empty')}
          </p>
        </div>
      )}
    </div>
  );
}
