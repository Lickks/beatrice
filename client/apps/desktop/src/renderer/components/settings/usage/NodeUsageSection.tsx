import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DateField } from '@/components/ui/date-picker';
import { SelectField } from '@/components/ui/select';
import { SettingsPageHeader } from '../SettingsPageHeader';
import { UsageStatRow } from './UsageStatRow';
import { UsageHeatmap } from '@/components/new-chat/UsageHeatmap';
import { UsageAgentTable, UsageModelTable } from './UsageBreakdownTables';
import {
  buildAgentRows,
  buildModelRows,
  buildSummary,
  filterUsageHistoryPayload,
} from './usageHistoryStats';
import { toUsageHistoryPayload, localDayKey } from '@/hooks/useAwbUsageHistory';
import { NodeUsageTable, type UsagePerson } from './NodeUsageTable';
import {
  nodeUsageRequest,
  nodeUsageDay,
  usageTokens,
  quotaState,
  quotaRemaining,
  percentChange,
  type History,
  type Quotas,
  type Point,
  type Totals,
} from './nodeUsageModel';

function changeDay(day: string, offset: number) {
  const d = new Date(day + 'T12:00:00');
  d.setDate(d.getDate() + offset);
  return localDayKey(d);
}

export function comparisonDates(start: string, end: string) {
  const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
  return [changeDay(start, -days), changeDay(start, -1)] as const;
}

const panel = 'rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]';
const muted = 'text-12 text-[var(--text-secondary)]';
const tokenParts = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
] as const;

export function NodeUsageSection({
  onDenied,
  scopeControl,
}: {
  onDenied: () => void;
  scopeControl?: React.ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const today = nodeUsageDay();
  const [range, setRange] = useState('30');
  const [start, setStart] = useState(changeDay(today, -29));
  const [end, setEnd] = useState(today);
  const [quotas, setQuotas] = useState<Quotas | null>(null);
  const [history, setHistory] = useState<History | null>(null);
  const [person, setPerson] = useState<UsagePerson | null>(null);
  const selected = person?.userId ?? '';
  const [metric, setMetric] = useState<'total_tokens' | 'turns' | 'total_cost_usd'>('total_tokens');
  const [quotaError, setQuotaError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [quotaLoading, setQuotaLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [quotaAttempt, setQuotaAttempt] = useState(0);
  const denied = useRef(onDenied);
  denied.current = onDenied;
  useEffect(() => {
    const tick = setInterval(() => setQuotaAttempt((x) => x + 1), 60_000);
    return () => clearInterval(tick);
  }, []);
  useEffect(() => {
    let live = true;
    setQuotaLoading(true);
    setQuotaError('');
    void nodeUsageRequest<Quotas>({ view: 'quota' })
      .then(
        (r) => {
          if (live) setQuotas(r);
        },
        (e) => {
          if (live) {
            setQuotas(null);
            setQuotaError('nodeUsage.quotaFailed');
            if (String(e).includes('node_usage_forbidden')) denied.current();
          }
        },
      )
      .finally(() => {
        if (live) setQuotaLoading(false);
      });
    return () => {
      live = false;
    };
  }, [quotaAttempt]);
  useEffect(() => {
    let live = true;
    setHistoryLoading(true);
    setHistoryError('');
    setHistory(null);
    void nodeUsageRequest<History>({
      view: 'history',
      start_date: start,
      end_date: end,
      ...(selected ? { member_id: selected } : {}),
    })
      .then(
        (r) => {
          if (live) setHistory(r);
        },
        (e) => {
          if (live) {
            setHistoryError('nodeUsage.historyFailed');
            if (String(e).includes('node_usage_forbidden')) denied.current();
          }
        },
      )
      .finally(() => {
        if (live) setHistoryLoading(false);
      });
    return () => {
      live = false;
    };
  }, [start, end, selected, attempt]);
  const currentMember = history?.current.members.find((m) => m.user_id === selected);
  const previousMember = history?.previous?.members.find((m) => m.user_id === selected);
  const totals = person ? (currentMember ?? {}) : (history?.current.totals ?? {});
  const oldTotals = person ? previousMember : history?.previous?.totals;
  const currentDaily = person ? (currentMember?.daily ?? []) : (history?.current.daily ?? []);
  const oldDaily = person ? (previousMember?.daily ?? []) : (history?.previous?.daily ?? []);
  const [priorStart, priorEnd] = comparisonDates(start, end);
  const localDate = (day: string) =>
    new Intl.DateTimeFormat(i18n.language, {
      month: 'numeric',
      day: 'numeric',
      ...(day.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' as const } : {}),
    }).format(new Date(day + 'T12:00:00'));
  const dateRange = (a: string, b: string) =>
    a === b ? localDate(a) : localDate(a) + ' – ' + localDate(b);
  const comparison = history?.previous ? dateRange(priorStart, priorEnd) : null;
  const delta = percentChange(totals.total_tokens ?? 0, oldTotals?.total_tokens);
  const quota = quotas?.members.find((m) => m.user_id === selected);
  const quotaStatus = quota && quotaState(quota);
  const showCost = !!((totals.total_cost_usd ?? 0) || (oldTotals?.total_cost_usd ?? 0));
  const visibleMetric =
    (metric === 'total_cost_usd' && !showCost) ||
    (person && metric === 'turns' && !currentDaily.some((d) => d.turns !== undefined))
      ? 'total_tokens'
      : metric;
  const payload = useMemo(
    () =>
      history?.member_history ? toUsageHistoryPayload(history.member_history, [], today) : null,
    [history, today],
  );
  const memberPayload = useMemo(
    () =>
      payload &&
      filterUsageHistoryPayload(
        {
          ...payload,
          modelDaily: payload.modelDaily.filter((row) => row.day >= start && row.day <= end),
          days: payload.days.filter((row) => row.day >= start && row.day <= end),
        },
        'all',
      ),
    [payload, start, end],
  );
  const chooseRange = (value: string) => {
    setRange(value);
    if (value !== 'custom') {
      setStart(changeDay(today, 1 - Number(value)));
      setEnd(today);
    }
  };
  const inspectDay = (day: string) => {
    setStart(day);
    setEnd(day);
    setRange('custom');
  };
  const retryQuota = () => setQuotaAttempt((n) => n + 1);
  const retryHistory = () => setAttempt((n) => n + 1);
  const notice = (message: string, retry: () => void) => (
    <div
      role="alert"
      className={panel + ' flex items-center justify-between gap-2 px-3 py-2 text-13'}
    >
      {t(message)}
      <Button size="sm" variant="secondary" onClick={retry}>
        {t('nodeUsage.retry')}
      </Button>
    </div>
  );
  const node = (quotas ?? history)?.node.name;
  const activeMembers = history?.current.members.filter(
    (m) => m.kind === 'human' && m.current && (m.total_tokens ?? 0) > 0,
  ).length;
  const dateControls = (
    <div className="flex flex-wrap items-center gap-2">
      <SelectField
        size="sm"
        ariaLabel={t('nodeUsage.range')}
        value={range}
        onValueChange={chooseRange}
        options={['1', '7', '30', '90', 'custom'].map((value) => ({
          value,
          label: t('nodeUsage.range' + value),
        }))}
      />
      {range === 'custom' ? (
        <>
          <DateField
            ariaLabel={t('nodeUsage.start')}
            min={changeDay(today, -279)}
            max={end}
            value={start}
            onChange={(v) => {
              if (v) setStart(v);
            }}
          />
          <DateField
            ariaLabel={t('nodeUsage.end')}
            min={start}
            max={today}
            value={end}
            onChange={(v) => {
              if (v) setEnd(v);
            }}
          />
        </>
      ) : (
        <span className={muted} title={start + ' – ' + end + ' · UTC+8'}>
          {dateRange(start, end)}
        </span>
      )}
    </div>
  );
  return (
    <div className="usage-history-charts flex flex-col gap-3 pb-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <SettingsPageHeader title={t('settings.tabs.usage')}>{scopeControl}</SettingsPageHeader>
        <div className="flex min-w-0 items-center gap-2">
          {node && (
            <span title={node} className={muted + ' max-w-48 truncate'}>
              {node}
            </span>
          )}
          <Button
            size="sm"
            variant="secondary"
            tone="quiet"
            compact
            aria-label={t('nodeUsage.refresh')}
            title={t('nodeUsage.refresh')}
            disabled={quotaLoading && historyLoading}
            onClick={() => {
              retryQuota();
              retryHistory();
            }}
          >
            <RefreshCw size={14} />
          </Button>
        </div>
      </div>
      {person && (
        <div className="flex min-w-0 items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => setPerson(null)}>
            {t('nodeUsage.back')}
          </Button>
          <span className="truncate text-13 font-medium" title={person.name}>
            {person.name}
          </span>
        </div>
      )}

      {quotaError && notice(quotaError, retryQuota)}
      {historyError && notice(historyError, retryHistory)}
      {historyLoading && (
        <div role="status" className="text-13 text-[var(--text-secondary)]">
          {t('nodeUsage.loading')}
        </div>
      )}
      {person && (
        <div className={panel + ' flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 text-13'}>
          <span className="font-medium">{t('nodeUsage.currentQuota')}</span>
          {quotaStatus && quotaStatus !== 'unavailable' && quotaStatus !== 'unlimited' && quota ? (
            <>
              <span>
                {usageTokens(quota.token_quota_used)} / {usageTokens(quota.token_quota_limit)}
              </span>
              <span>
                {t('nodeUsage.remaining')} {usageTokens(quotaRemaining(quota))}
              </span>
              <span>
                {t('nodeUsage.resetsAt', {
                  time: new Date(quota.token_quota_resets_at! * 1000).toLocaleString(
                    i18n.language,
                    { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
                  ),
                })}
              </span>
              {quotaStatus !== 'available' && <span>{t('nodeUsage.' + quotaStatus)}</span>}
            </>
          ) : (
            <span className={muted}>
              {t(
                person.kind === 'ai'
                  ? 'nodeUsage.aiQuotaHint'
                  : quotaStatus === 'unlimited'
                    ? 'nodeUsage.unlimited'
                    : !quota && quotas && !person.current
                      ? 'nodeUsage.historicalQuotaHint'
                      : quotaLoading && !quotas
                        ? 'nodeUsage.loading'
                        : 'nodeUsage.unavailable',
              )}
            </span>
          )}
        </div>
      )}
      <section
        className="rounded-xl border border-[var(--border-default)]"
        style={{ backgroundColor: 'var(--surface-elevated)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
          <h3 className="text-14 font-medium">{t('nodeUsage.trend')}</h3>
          {dateControls}
        </div>
        {history && (
          <>
            {memberPayload ? (
              <div className="px-4 pb-3">
                <UsageStatRow
                  summary={buildSummary(memberPayload)}
                  rangeLabel={dateRange(start, end)}
                  hideToday={start === end}
                />
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-x-4 gap-y-3 border-b border-[var(--border-default)] px-4 pb-3 pt-2 sm:grid-cols-4">
                {[
                  [
                    t('nodeUsage.tokens'),
                    usageTokens(totals.total_tokens ?? 0),
                    delta == null ? '' : (delta > 0 ? '+' : '') + delta.toFixed(1) + '%',
                    comparison ?? undefined,
                  ],
                  [
                    t('nodeUsage.recordedCost'),
                    totals.total_cost_usd
                      ? '$' + totals.total_cost_usd.toFixed(2)
                      : t('nodeUsage.unpriced'),
                    '',
                    t('nodeUsage.costHint'),
                  ],
                  [t('nodeUsage.activeMembers'), activeMembers + ' / ' + history.member_count],
                  [t('nodeUsage.turns'), (totals.turns ?? 0).toLocaleString(i18n.language)],
                ].map(([label, value, note, hint]) => (
                  <div key={label} className="min-w-0" title={hint}>
                    <div className={muted + ' mb-0.5'}>{label}</div>
                    <div className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
                      <span
                        className={
                          label === t('nodeUsage.tokens')
                            ? 'text-24 font-semibold leading-tight'
                            : 'text-20 font-medium leading-tight'
                        }
                      >
                        {value}
                      </span>
                      {note && <span className={muted}>{note}</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="px-4 pb-2 pt-2">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                {comparison && (
                  <span
                    className={muted + ' inline-flex items-center gap-1.5'}
                    title={priorStart + ' – ' + priorEnd + ' · UTC+8'}
                  >
                    <span
                      className="w-3 border-t border-dashed border-[var(--text-secondary)]"
                      aria-hidden="true"
                    />
                    {t('nodeUsage.compareDates', { dates: comparison })}
                  </span>
                )}
                <SelectField
                  size="sm"
                  className="ml-auto"
                  ariaLabel={t('nodeUsage.metric')}
                  value={visibleMetric}
                  onValueChange={setMetric}
                  options={[
                    { value: 'total_tokens', label: 'Token' },
                    {
                      value: 'turns',
                      label: t('nodeUsage.turns'),
                      disabled: !!person && !currentDaily.some((p) => p.turns !== undefined),
                    },
                    {
                      value: 'total_cost_usd',
                      label: t('nodeUsage.recordedCost'),
                      disabled: !showCost,
                    },
                  ]}
                />
              </div>
              {currentDaily.length ? (
                <Trend
                  points={currentDaily}
                  previous={oldDaily}
                  metric={visibleMetric}
                  locale={i18n.language}
                  onDay={history.granularity === 'day' ? inspectDay : undefined}
                />
              ) : (
                <p className={muted + ' py-4'}>{t('nodeUsage.empty')}</p>
              )}
            </div>
          </>
        )}
      </section>
      {!person && (
        <NodeUsageTable
          history={history}
          quotas={quotas}
          quotaLoading={quotaLoading}
          historyLoading={historyLoading}
          comparison={comparison}
          period={dateRange(start, end)}
          onSelect={setPerson}
        />
      )}
      {memberPayload && (
        <section className={panel + ' flex flex-col gap-3 p-3'}>
          <div className="overflow-x-auto">
            <UsageAgentTable
              rows={buildAgentRows(memberPayload)}
              rangeLabel={dateRange(start, end)}
            />
          </div>
          <div className="overflow-x-auto">
            <UsageModelTable
              rows={buildModelRows(memberPayload)}
              rangeLabel={dateRange(start, end)}
              colorOrder={buildModelRows(memberPayload).map((m) => m.agentKind + ' ' + m.model)}
            />
          </div>
        </section>
      )}
      {history && (
        <details className={panel + ' px-4 py-2 text-13'}>
          <summary className="cursor-pointer font-medium">{t('nodeUsage.composition')}</summary>
          <div className="my-3 flex h-2 overflow-hidden rounded-full">
            {tokenParts.map((k, i) => (
              <div
                key={k}
                style={{
                  width: ((totals[k] ?? 0) / (totals.total_tokens || 1)) * 100 + '%',
                  background: 'var(--usage-model-' + (i + 1) + ')',
                }}
              />
            ))}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {tokenParts.map((k) => (
              <span className={muted} key={k}>
                {t('nodeUsage.' + k)} {usageTokens(totals[k])}
              </span>
            ))}
          </div>
        </details>
      )}
      {payload && (
        <details className={panel + ' px-4 py-2 text-13'}>
          <summary className="cursor-pointer font-medium">
            {t('usageHistory.heatmap.title')}
          </summary>
          <UsageHeatmap days={payload.days} todayKey={today} windowDays={140} metric="tokens" />
        </details>
      )}
    </div>
  );
}

function Trend({
  points,
  previous,
  metric,
  locale,
  onDay,
}: {
  points: Point[];
  previous: Point[];
  metric: keyof Totals;
  locale: string;
  onDay?: (day: string) => void;
}) {
  const { t } = useTranslation();
  const [focus, setFocus] = useState<number | null>(null);
  const values = points.map((p) => Number(p[metric] ?? 0));
  const old = previous.map((p) => Number(p[metric] ?? 0));
  const peak = Math.max(0, ...values, ...old);
  const unit = 10 ** Math.floor(Math.log10(peak || 1));
  const max = (Math.ceil(peak / unit) || 1) * unit;
  const formatValue = (value: number) =>
    metric === 'total_cost_usd'
      ? new Intl.NumberFormat(locale, {
          style: 'currency',
          currency: 'USD',
          maximumFractionDigits: 2,
        }).format(value)
      : usageTokens(value);
  const h = 74;
  const w = 840;
  const axis = 46;
  const step = (w - axis) / Math.max(1, points.length);
  const x = (i: number) => axis + (i + 0.5) * step;
  return (
    <div className="relative" onMouseLeave={() => setFocus(null)} onBlur={() => setFocus(null)}>
      <svg
        viewBox={`0 0 ${w} ${h + 24}`}
        role="img"
        aria-label={t('nodeUsage.trend')}
        style={{ width: '100%', height: 98, display: 'block' }}
      >
        {[0, 0.5, 1].map((fraction) => (
          <g key={fraction}>
            <line
              x1={axis}
              x2={w}
              y1={h - fraction * h + 8}
              y2={h - fraction * h + 8}
              stroke="var(--border-default)"
            />
            <text
              x={axis - 7}
              y={h - fraction * h + 12}
              textAnchor="end"
              fill="var(--text-secondary)"
              fontSize={12}
            >
              {formatValue(max * fraction)}
            </text>
          </g>
        ))}
        {values.map((v, i) => (
          <g
            key={points[i].day}
            className="group"
            tabIndex={0}
            role={onDay ? 'button' : undefined}
            aria-label={`${points[i].day}: ${v.toLocaleString(locale)}`}
            onClick={() => onDay?.(points[i].day)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onDay?.(points[i].day);
              }
            }}
            onFocus={() => setFocus(i)}
            onMouseEnter={() => setFocus(i)}
          >
            <rect x={axis + i * step} y={8} width={step} height={h} fill="transparent" />
            <rect
              x={x(i) - Math.min(9, step * 0.3)}
              y={h - (v / max) * h + 8}
              width={Math.min(18, step * 0.6)}
              height={v === 0 ? 0 : Math.max(1, (v / max) * h)}
              rx={2}
              fill="var(--process-agent-task-icon)"
              className="opacity-75 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
            >
              <title>
                {points[i].day}: {v.toLocaleString(locale)}
              </title>
            </rect>
          </g>
        ))}
        {old.length === values.length && old.length > 0 && (
          <polyline
            points={old.map((v, i) => `${x(i)},${h - (v / max) * h + 8}`).join(' ')}
            fill="none"
            stroke="var(--text-secondary)"
            strokeWidth={1.5}
            strokeDasharray="5 4"
            pointerEvents="none"
          />
        )}
        <text x={axis} y={h + 22} fill="var(--text-tertiary)" fontSize={11}>
          {points[0]?.day}
        </text>
        <text x={w} y={h + 22} textAnchor="end" fill="var(--text-tertiary)" fontSize={11}>
          {points.at(-1)?.day}
        </text>
      </svg>
      {focus != null && points[focus] && (
        <div className="pointer-events-none absolute right-2 top-1 rounded-lg bg-[var(--surface-chip)] px-2 text-12 text-[var(--text-secondary)]">
          {points[focus].day} · {values[focus].toLocaleString(locale)}
        </div>
      )}
    </div>
  );
}
