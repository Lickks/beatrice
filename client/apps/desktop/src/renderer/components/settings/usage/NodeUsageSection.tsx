import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DateField } from '@/components/ui/date-picker';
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
import { localDayKey, toUsageHistoryPayload } from '@/hooks/useAwbUsageHistory';
import { formatCompactTokens } from '@/lib/usageFormat';
import {
  nodeUsageRequest,
  nodeUsageDay,
  quotaState,
  quotaRemaining,
  percentChange,
  type History,
  type Quotas,
  type Point,
  type Totals,
} from './nodeUsageModel';

const cell = 'border-b border-[var(--border-default)] py-2 pl-3 text-right text-13 tabular-nums';
const th =
  'border-b border-[var(--border-default)] pb-2 pl-3 text-right text-12 font-medium text-[var(--text-secondary)]';
const button =
  'rounded-lg border border-[var(--border-default)] px-3 py-1.5 text-12 aria-pressed:bg-[var(--surface-chip)] aria-pressed:font-medium disabled:opacity-50';
function Card({
  title,
  extra,
  children,
}: {
  title: string;
  extra?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="mb-3.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-14 font-medium">{title}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-12 text-[var(--text-tertiary)]">
          {extra}
        </div>
      </div>
      {children}
    </div>
  );
}
function changeDay(day: string, offset: number) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + offset);
  return localDayKey(d);
}
const fmt = (v: number | null | undefined) =>
  v == null ? '—' : `${v < 0 ? '−' : ''}${formatCompactTokens(Math.abs(v))}`;
function Delta({ value }: { value: number | null }) {
  return <span>{value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(1)}%`}</span>;
}

export function NodeUsageSection({ onDenied }: { onDenied: () => void }) {
  const { t, i18n } = useTranslation();
  const today = nodeUsageDay();
  const [range, setRange] = useState('30');
  const [start, setStart] = useState(changeDay(today, -29));
  const [end, setEnd] = useState(today);
  const [quotas, setQuotas] = useState<Quotas | null>(null);
  const [history, setHistory] = useState<History | null>(null);
  const [selected, setSelected] = useState('');
  const [quotaFilter, setQuotaFilter] = useState('all');
  const chooseMember = (id: string) => {
    setQuotaFilter('all');
    setSelected(id);
  };
  const [kind, setKind] = useState('all');
  const [tab, setTab] = useState('members');
  const [sort, setSort] = useState('tokens');
  const [search, setSearch] = useState('');
  const [metric, setMetric] = useState<'total_tokens' | 'turns' | 'total_cost_usd'>('total_tokens');
  const [heatmap, setHeatmap] = useState(false);
  const [quotaError, setQuotaError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [quotaAttempt, setQuotaAttempt] = useState(0);
  const seq = useRef(0);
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
            setQuotaError(String(e));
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
    const n = ++seq.current;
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
          if (live && n === seq.current) setHistory(r);
        },
        (e) => {
          if (live) {
            setHistoryError(String(e));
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
  const previousMembers = new Map(history?.previous?.members.map((m) => [m.account_key, m]) ?? []);
  const currentMember = history?.current.members.find((m) => m.user_id === selected);
  const previousMember = history?.previous?.members.find((m) => m.user_id === selected);
  const totals: Totals = selected ? (currentMember ?? {}) : (history?.current.totals ?? {});
  const oldTotals = selected ? previousMember : history?.previous?.totals;
  const currentDaily = selected ? (currentMember?.daily ?? []) : (history?.current.daily ?? []);
  const oldDaily = selected ? (previousMember?.daily ?? []) : (history?.previous?.daily ?? []);
  const selectedName =
    quotas?.members.find((m) => m.user_id === selected)?.name ??
    currentMember?.name ??
    previousMember?.name ??
    '';
  const quotaRows = [...(quotas?.members ?? [])].filter(
    (q) =>
      (!selected || selected === q.user_id) &&
      (quotaFilter === 'all' ||
        (quotaFilter === 'attention' && ['near', 'exhausted'].includes(quotaState(q))) ||
        (quotaFilter === 'unavailable' && quotaState(q) === 'unavailable')),
  );
  const allMembers = new Map(history?.current.members.map((m) => [m.account_key, m]) ?? []);
  for (const m of history?.previous?.members ?? [])
    if (!allMembers.has(m.account_key))
      allMembers.set(m.account_key, {
        ...m,
        total_tokens: 0,
        turns: 0,
        total_cost_usd: 0,
        daily: [],
      });
  const memberRows = [...allMembers.values()]
    .filter(
      (m) =>
        (!search || m.name.toLocaleLowerCase().includes(search.toLocaleLowerCase())) &&
        (kind === 'all' || m.kind === kind),
    )
    .sort((a, b) =>
      sort === 'delta'
        ? (b.total_tokens ?? 0) -
          (previousMembers.get(b.account_key)?.total_tokens ?? 0) -
          ((a.total_tokens ?? 0) - (previousMembers.get(a.account_key)?.total_tokens ?? 0))
        : (b.total_tokens ?? 0) - (a.total_tokens ?? 0),
    );
  const payload = useMemo(
    () =>
      history?.member_history ? toUsageHistoryPayload(history.member_history, [], today) : null,
    [history, today],
  );
  const filtered = useMemo(
    () =>
      payload
        ? {
            ...payload,
            modelDaily: payload.modelDaily.filter((r) => r.day >= start && r.day <= end),
            days: payload.days.filter((r) => r.day >= start && r.day <= end),
          }
        : null,
    [payload, start, end],
  );
  const memberPayload = useMemo(
    () => (filtered ? filterUsageHistoryPayload(filtered, 'all') : null),
    [filtered],
  );
  const rangeLabel = `${start} – ${end}`;
  const drivers = [...(history?.current.members ?? [])]
    .map((m) => ({
      member: m,
      delta: (m.total_tokens ?? 0) - (previousMembers.get(m.account_key)?.total_tokens ?? 0),
    }))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const inspectDay = (day: string) => {
    if (day.length !== 10) return;
    setStart(day);
    setEnd(day);
    setRange('custom');
  };
  const errorBox = (message: string, retry: () => void) => (
    <div role="alert" className="mb-3 rounded-lg border border-[var(--border-default)] p-3 text-13">
      {message}{' '}
      <button className={button} onClick={retry}>
        {t('nodeUsage.retry')}
      </button>
    </div>
  );
  const chooseRange = (value: string) => {
    setRange(value);
    if (value !== 'custom') {
      setStart(changeDay(today, -(Number(value) - 1)));
      setEnd(today);
    }
  };
  return (
    <div className="usage-history-charts pb-2">
      <div className="mb-4 flex items-center justify-between gap-2">
        <SettingsPageHeader title={t('settings.tabs.usage')} />
        <span className="min-w-0 max-w-[50%] truncate text-12 text-[var(--text-tertiary)]">
          {(quotas ?? history)?.node.name}
        </span>
      </div>
      {selected && (
        <div className="mb-4 flex items-center gap-2 text-13">
          <span className="min-w-0 truncate" title={selectedName}>
            {selectedName}
          </span>
          <button className={`${button} ml-auto shrink-0`} onClick={() => chooseMember('')}>
            {t('nodeUsage.back')}
          </button>
        </div>
      )}
      <Card
        title={t('nodeUsage.currentQuota')}
        extra={
          <>
            <span>
              {quotas ? new Date(quotas.updated_at).toLocaleTimeString(i18n.language) : ''}
            </span>
            <button
              className={button}
              disabled={quotaLoading}
              onClick={() => setQuotaAttempt((x) => x + 1)}
            >
              {t('nodeUsage.refresh')}
            </button>
          </>
        }
      >
        <div className="mb-3 flex flex-wrap gap-2">
          {['all', 'attention', 'unavailable'].map((k) => (
            <button
              key={k}
              className={button}
              aria-pressed={quotaFilter === k}
              onClick={() => setQuotaFilter(k)}
            >
              {t(`nodeUsage.${k}`)}
            </button>
          ))}
        </div>
        {quotaError && errorBox(quotaError, () => setQuotaAttempt((x) => x + 1))}
        {quotaLoading && !quotas ? (
          <p role="status">{t('nodeUsage.loading')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  {['member', 'usedLimit', 'remaining', 'reset', 'status'].map((k) => (
                    <th key={k} className={th}>
                      {t(`nodeUsage.${k}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {quotaRows.map((q) => {
                  const state = quotaState(q);
                  const ratio = q.token_quota_limit
                    ? ((q.token_quota_used ?? 0) / q.token_quota_limit) * 100
                    : 0;
                  const color =
                    state === 'exhausted'
                      ? 'var(--quota-bar-crit)'
                      : state === 'near'
                        ? 'var(--quota-bar-warn)'
                        : 'var(--quota-bar-fill)';
                  return (
                    <tr key={q.user_id}>
                      <td className={`${cell} w-full max-w-0 text-left`}>
                        <button
                          className="block max-w-full truncate font-medium"
                          title={q.name}
                          onClick={() => chooseMember(q.user_id)}
                        >
                          {q.name}
                        </button>
                        <span className="block truncate text-11 text-[var(--text-tertiary)]">
                          {q.username}
                        </span>
                      </td>
                      <td className={`${cell} min-w-[160px]`}>
                        {state === 'unavailable' ? (
                          '—'
                        ) : state === 'unlimited' ? (
                          t('nodeUsage.unlimited')
                        ) : (
                          <>
                            <div className="flex justify-between gap-3">
                              <span>
                                {fmt(q.token_quota_used)} / {fmt(q.token_quota_limit)}
                              </span>
                              <span style={{ color }}>{ratio.toFixed(0)}%</span>
                            </div>
                            <div className="mt-1 h-1 rounded-full bg-[var(--quota-bar-track)]">
                              <div
                                className="h-1 rounded-full"
                                style={{ width: `${Math.min(100, ratio)}%`, background: color }}
                              />
                            </div>
                          </>
                        )}
                      </td>
                      <td className={cell}>
                        {state === 'unlimited' ? t('nodeUsage.unlimited') : fmt(quotaRemaining(q))}
                      </td>
                      <td className={`${cell} whitespace-nowrap`}>
                        {q.token_quota_resets_at
                          ? new Date(q.token_quota_resets_at * 1000).toLocaleString(i18n.language, {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : '—'}
                      </td>
                      <td className={`${cell} whitespace-nowrap`} style={{ color }}>
                        {t(`nodeUsage.${state}`)}
                        {state === 'unavailable' && (
                          <button className="ml-2" onClick={() => setQuotaAttempt((x) => x + 1)}>
                            {t('nodeUsage.retry')}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {quotaRows.length === 0 && !quotaError && (
              <p className="py-3 text-13">
                {t(
                  selected && currentMember?.kind === 'ai'
                    ? 'nodeUsage.aiQuotaHint'
                    : selected
                      ? 'nodeUsage.historicalQuotaHint'
                      : 'nodeUsage.empty',
                )}
              </p>
            )}
          </div>
        )}
        <p className="mt-3 text-11 text-[var(--text-tertiary)]">{t('nodeUsage.quotaHint')}</p>
      </Card>
      <div className="mb-3 mt-6 flex flex-wrap items-center gap-2">
        <span className="text-14 font-medium">{t('nodeUsage.history')}</span>
        <select
          className={`${button} ml-auto bg-[var(--surface-elevated)]`}
          aria-label={t('nodeUsage.range')}
          value={range}
          onChange={(e) => chooseRange(e.target.value)}
        >
          {['1', '7', '30', '90', 'custom'].map((v) => (
            <option key={v} value={v}>
              {t(`nodeUsage.range${v}`)}
            </option>
          ))}
        </select>
      </div>
      {range === 'custom' && (
        <div className="mb-4 flex flex-wrap gap-2">
          <DateField
            ariaLabel={t('nodeUsage.start')}
            min={changeDay(today, -279)}
            value={start}
            max={end}
            onChange={(v) => {
              if (v) setStart(v);
            }}
          />
          <DateField
            ariaLabel={t('nodeUsage.end')}
            min={start}
            value={end}
            max={today}
            onChange={(v) => {
              if (v) setEnd(v);
            }}
          />
        </div>
      )}
      <div className="mb-3 flex items-center justify-between gap-2 text-12 text-[var(--text-tertiary)]">
        <span>{rangeLabel} · UTC+8</span>
        <button
          className={button}
          disabled={historyLoading}
          onClick={() => setAttempt((x) => x + 1)}
        >
          {t('nodeUsage.refresh')}
        </button>
      </div>
      <p className="mb-3 text-11 text-[var(--text-tertiary)]">{t('nodeUsage.historyHint')}</p>
      {historyError && errorBox(historyError, () => setAttempt((x) => x + 1))}
      {historyLoading && (
        <p role="status" className="py-4 text-13">
          {t('nodeUsage.loading')}
        </p>
      )}
      {history && (
        <>
          <Card title={t('usageHistory.summary.title')}>
            {selected && memberPayload ? (
              <UsageStatRow
                summary={buildSummary(memberPayload)}
                rangeLabel={rangeLabel}
                hideToday={start === end}
              />
            ) : (
              <div className="flex flex-wrap gap-2">
                {[
                  [
                    fmt(totals.total_tokens ?? 0),
                    t('nodeUsage.tokens'),
                    <Delta
                      value={percentChange(totals.total_tokens ?? 0, oldTotals?.total_tokens)}
                    />,
                  ],
                  [
                    (totals.total_cost_usd ?? 0) > 0
                      ? `$${totals.total_cost_usd!.toFixed(2)}`
                      : t('nodeUsage.unpriced'),
                    t('nodeUsage.recordedCost'),
                    t('nodeUsage.costHint'),
                  ],
                  [
                    selected
                      ? (totals.total_tokens ?? 0) > 0
                        ? '1'
                        : '0'
                      : `${history.current.members.filter((m) => m.kind === 'human' && m.current && (m.total_tokens ?? 0) > 0).length} / ${history.member_count}`,
                    t('nodeUsage.activeMembers'),
                    t('nodeUsage.aiSeparate'),
                  ],
                  [
                    String(totals.turns ?? 0),
                    t('nodeUsage.turns'),
                    <Delta value={percentChange(totals.turns ?? 0, oldTotals?.turns)} />,
                  ],
                ].map(([value, label, sub], i) => (
                  <div
                    key={i}
                    className="min-w-[140px] flex-1 rounded-lg bg-[var(--surface-chip)] px-3 py-2"
                  >
                    <div className="text-16 font-medium">{value}</div>
                    <div className="text-12 text-[var(--text-secondary)]">{label}</div>
                    <div className="mt-1 text-11 text-[var(--text-tertiary)]">{sub}</div>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card
            title={t('nodeUsage.trend')}
            extra={
              <select
                aria-label={t('nodeUsage.metric')}
                className={`${button} bg-[var(--surface-elevated)]`}
                value={metric}
                onChange={(e) => setMetric(e.target.value as typeof metric)}
              >
                <option value="total_tokens">Token</option>
                <option value="turns">{t('nodeUsage.turns')}</option>
                <option disabled={!(totals.total_cost_usd ?? 0)} value="total_cost_usd">
                  {t('nodeUsage.recordedCost')}
                </option>
              </select>
            }
          >
            <Trend
              points={currentDaily}
              previous={oldDaily}
              metric={metric}
              locale={i18n.language}
              onDay={history.granularity === 'day' ? inspectDay : undefined}
            />
            <p className="mt-2 text-11 text-[var(--text-tertiary)]">
              {t('nodeUsage.trendHint')} ·{' '}
              {t(history.granularity === 'hour' ? 'nodeUsage.hourly' : 'nodeUsage.daily')}
            </p>
          </Card>
          {!selected && history.previous && drivers[0] && drivers[0].delta !== 0 && (
            <Card title={t('nodeUsage.changeSource')}>
              <button
                className="max-w-full break-words text-left text-13"
                disabled={!drivers[0].member.user_id}
                onClick={() => chooseMember(drivers[0].member.user_id!)}
              >
                {t('nodeUsage.topChange', {
                  name: drivers[0].member.name,
                  direction: t(drivers[0].delta > 0 ? 'nodeUsage.more' : 'nodeUsage.less'),
                  tokens: fmt(Math.abs(drivers[0].delta)),
                })}
              </button>
            </Card>
          )}
          {!history.previous && (
            <p className="mb-3 text-12 text-[var(--text-tertiary)]">{t('nodeUsage.noPrevious')}</p>
          )}
          {!selected && (
            <Card
              title={t('nodeUsage.details')}
              extra={
                <>
                  {['members', 'models', 'engines'].map((k) => (
                    <button
                      key={k}
                      className={button}
                      aria-pressed={tab === k}
                      onClick={() => setTab(k)}
                    >
                      {t(`nodeUsage.${k}`)}
                    </button>
                  ))}
                </>
              }
            >
              {tab === 'members' ? (
                <>
                  <div className="mb-3 flex flex-wrap gap-2">
                    <input
                      maxLength={128}
                      className={`${button} min-w-0 flex-1 bg-[var(--surface-elevated)]`}
                      aria-label={t('nodeUsage.search')}
                      placeholder={t('nodeUsage.search')}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    <select
                      className={`${button} bg-[var(--surface-elevated)]`}
                      aria-label={t('nodeUsage.kind')}
                      value={kind}
                      onChange={(e) => setKind(e.target.value)}
                    >
                      {['all', 'human', 'ai', 'historical'].map((k) => (
                        <option key={k} value={k}>
                          {t(`nodeUsage.${k}`)}
                        </option>
                      ))}
                    </select>
                    <select
                      className={`${button} bg-[var(--surface-elevated)]`}
                      aria-label={t('nodeUsage.sort')}
                      value={sort}
                      onChange={(e) => setSort(e.target.value)}
                    >
                      <option value="tokens">{t('nodeUsage.byTokens')}</option>
                      <option value="delta">{t('nodeUsage.byDelta')}</option>
                    </select>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse">
                      <thead>
                        <tr>
                          {['member', 'tokens', 'share', 'delta', 'turns', 'recordedCost'].map(
                            (k) => (
                              <th key={k} className={th}>
                                {t(`nodeUsage.${k}`)}
                              </th>
                            ),
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {memberRows.map((m, i) => (
                          <tr key={m.user_id ?? `${m.name}-${i}`}>
                            <td className={`${cell} w-full max-w-0 text-left`}>
                              <button
                                disabled={!m.user_id}
                                className="block w-full truncate text-left font-medium"
                                title={m.name}
                                onClick={() => chooseMember(m.user_id!)}
                              >
                                {m.name}
                              </button>
                              <span className="text-11 text-[var(--text-tertiary)]">
                                {t(`nodeUsage.${m.kind}`)}
                                {!m.current ? ` · ${t('nodeUsage.pastMember')}` : ''}
                              </span>
                            </td>
                            <td className={cell}>{fmt(m.total_tokens)}</td>
                            <td className={cell}>
                              {(
                                ((m.total_tokens ?? 0) /
                                  (history.current.totals.total_tokens || 1)) *
                                100
                              ).toFixed(1)}
                              %
                            </td>
                            <td className={cell}>
                              {history.previous
                                ? fmt(
                                    (m.total_tokens ?? 0) -
                                      (previousMembers.get(m.account_key)?.total_tokens ?? 0),
                                  )
                                : '—'}
                            </td>
                            <td className={cell}>{m.turns ?? 0}</td>
                            <td className={cell}>
                              {(m.total_cost_usd ?? 0) > 0
                                ? `$${m.total_cost_usd!.toFixed(2)}`
                                : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!memberRows.length && <p className="py-4 text-13">{t('nodeUsage.empty')}</p>}
                  </div>
                </>
              ) : (
                <Breakdown history={history} engines={tab === 'engines'} />
              )}
            </Card>
          )}
          {selected && memberPayload && (
            <>
              <Card title={t('usageHistory.byAgent.title')}>
                <UsageAgentTable rows={buildAgentRows(memberPayload)} rangeLabel={rangeLabel} />
              </Card>
              <Card title={t('usageHistory.byModel.title')}>
                <div className="overflow-x-auto">
                  <UsageModelTable
                    rows={buildModelRows(memberPayload)}
                    rangeLabel={rangeLabel}
                    colorOrder={buildModelRows(memberPayload).map(
                      (m) => `${m.agentKind} ${m.model}`,
                    )}
                  />
                </div>
              </Card>
            </>
          )}
          <Card title={t('nodeUsage.composition')}>
            <div className="flex h-2 overflow-hidden rounded-full">
              {(
                [
                  'input_tokens',
                  'output_tokens',
                  'cache_read_tokens',
                  'cache_creation_tokens',
                ] as const
              ).map((k, i) => (
                <div
                  key={k}
                  title={`${t(`nodeUsage.${k}`)} ${fmt(totals[k])}`}
                  style={{
                    width: `${((totals[k] ?? 0) / (totals.total_tokens || 1)) * 100}%`,
                    background: `var(--usage-model-${i + 1})`,
                  }}
                />
              ))}
            </div>
            <div className="mt-3 flex flex-wrap justify-between gap-2 text-12 text-[var(--text-secondary)]">
              {(
                [
                  'input_tokens',
                  'output_tokens',
                  'cache_read_tokens',
                  'cache_creation_tokens',
                ] as const
              ).map((k) => (
                <span key={k}>
                  {t(`nodeUsage.${k}`)} {fmt(totals[k])}
                </span>
              ))}
            </div>
          </Card>
          {selected && payload && (
            <Card
              title={t('usageHistory.heatmap.title')}
              extra={
                <button className={button} onClick={() => setHeatmap((v) => !v)}>
                  {t(heatmap ? 'nodeUsage.collapse' : 'nodeUsage.expand')}
                </button>
              }
            >
              {heatmap && (
                <UsageHeatmap
                  days={payload.days}
                  todayKey={today}
                  windowDays={140}
                  metric="tokens"
                />
              )}
            </Card>
          )}
        </>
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
  const max = Math.max(1, ...values, ...old);
  const h = 120;
  const w = 840;
  const x = (i: number) => (values.length <= 1 ? w / 2 : (i / (values.length - 1)) * w);
  return (
    <>
      <svg
        viewBox={`0 0 ${w} ${h + 24}`}
        role="img"
        aria-label={t('nodeUsage.trend')}
        style={{ width: '100%', height: 160 }}
      >
        {[0, 0.5, 1].map((v) => (
          <line
            key={v}
            x1={0}
            x2={w}
            y1={h - v * h}
            y2={h - v * h}
            stroke="var(--border-default)"
          />
        ))}
        {values.map((v, i) => (
          <rect
            key={points[i].day}
            x={Math.max(0, x(i) - Math.min(9, w / Math.max(values.length, 1) / 3))}
            y={h - (v / max) * h}
            width={Math.min(18, (w / Math.max(values.length, 1)) * 0.6)}
            height={Math.max(v > 0 ? 2 : 0, (v / max) * h)}
            rx={2}
            fill="var(--process-agent-task-icon)"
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
            <title>
              {points[i].day}: {v.toLocaleString(locale)}
            </title>
          </rect>
        ))}
        {old.length === values.length && old.length > 0 && (
          <polyline
            points={old.map((v, i) => `${x(i)},${h - (v / max) * h}`).join(' ')}
            fill="none"
            stroke="var(--text-secondary)"
            strokeWidth={1.5}
            strokeDasharray="5 4"
          />
        )}
        <text x={0} y={h + 18} fill="var(--text-tertiary)" fontSize={11}>
          {points[0]?.day}
        </text>
        <text x={w} y={h + 18} textAnchor="end" fill="var(--text-tertiary)" fontSize={11}>
          {points.at(-1)?.day}
        </text>
      </svg>
      {focus != null && points[focus] && (
        <div className="text-12 text-[var(--text-secondary)]">
          {points[focus].day} · {values[focus].toLocaleString(locale)}
        </div>
      )}
    </>
  );
}
function Breakdown({ history, engines }: { history: History; engines: boolean }) {
  const { t } = useTranslation();
  const rows = new Map<
    string,
    { name: string; engine: string; tokens: number; turns: number; cost: number }
  >();
  for (const m of history.current.models) {
    const key = engines ? m.engine : `${m.engine}:${m.model}`;
    const old = rows.get(key) ?? {
      name: engines ? m.engine : m.model,
      engine: m.engine,
      tokens: 0,
      turns: 0,
      cost: 0,
    };
    old.tokens += m.total_tokens ?? 0;
    old.turns += m.turns ?? 0;
    old.cost += m.total_cost_usd ?? 0;
    rows.set(key, old);
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead>
          <tr>
            {['name', 'engines', 'tokens', 'share', 'recordedCost'].map((k) => (
              <th key={k} className={th}>
                {t(`nodeUsage.${k}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {[...rows.values()]
            .sort((a, b) => b.tokens - a.tokens)
            .map((r) => (
              <tr key={`${r.engine}:${r.name}`}>
                <td className={`${cell} w-full max-w-0 truncate text-left`} title={r.name}>
                  {r.name}
                </td>
                <td className={cell}>{r.engine}</td>
                <td className={cell}>{fmt(r.tokens)}</td>
                <td className={cell}>
                  {((r.tokens / (history.current.totals.total_tokens || 1)) * 100).toFixed(1)}%
                </td>
                <td className={cell}>{r.cost > 0 ? `$${r.cost.toFixed(2)}` : '—'}</td>
              </tr>
            ))}
        </tbody>
      </table>
      {!rows.size && <p className="py-4 text-13">{t('nodeUsage.empty')}</p>}
    </div>
  );
}
