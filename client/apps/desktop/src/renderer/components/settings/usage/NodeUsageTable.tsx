import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Avatar } from '@/components/avatar/Avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SelectField } from '@/components/ui/select';
import {
  quotaRemaining,
  quotaState,
  usageTokens,
  type History,
  type QuotaMember,
  type Quotas,
  type Totals,
} from './nodeUsageModel';

export type UsagePerson = { userId: string; name: string; kind: string; current: boolean };
type Row = Totals & {
  key: string;
  name: string;
  userId?: string;
  kind: string;
  current: boolean;
  quota?: QuotaMember;
  difference?: number;
  engine?: string;
};
type View = 'members' | 'ai' | 'models' | 'engines';
type Order = 'tokens' | 'delta' | 'quota';
const PAGE_SIZE = 8;
const heading =
  'whitespace-nowrap px-3 py-1.5 text-right text-12 font-medium text-[var(--text-secondary)]';
const cell = 'whitespace-nowrap px-3 py-2 text-right text-13 tabular-nums';
const hint = 'text-12 text-[var(--text-secondary)]';

function formatShare(percent: number, digits: number) {
  if (percent > 0 && percent < 0.1) return '<0.1%';
  return percent.toFixed(percent > 0 && percent < 1 ? 1 : digits) + '%';
}

function accountRows(quotas: Quotas | null, history: History | null): Row[] {
  const previous = new Map(history?.previous?.members.map((m) => [m.account_key, m]));
  const current = new Map(history?.current.members.map((m) => [m.account_key, m]));
  const rows = new Map<string, Row>();
  for (const [key, m] of [...previous, ...current]) {
    const now = current.get(key);
    rows.set(key, {
      key,
      name: m.name,
      userId: m.user_id ?? undefined,
      kind: m.kind,
      current: m.current,
      total_tokens: now?.total_tokens ?? 0,
      turns: now?.turns ?? 0,
      total_cost_usd: now?.total_cost_usd,
      difference: history?.previous
        ? (now?.total_tokens ?? 0) - (previous.get(key)?.total_tokens ?? 0)
        : undefined,
    });
  }
  for (const quota of quotas?.members ?? []) {
    const key = quota.user_id;
    rows.set(key, {
      ...rows.get(key),
      key,
      name: quota.name,
      userId: key,
      kind: 'human',
      current: true,
      difference: history?.previous
        ? (current.get(key)?.total_tokens ?? 0) - (previous.get(key)?.total_tokens ?? 0)
        : undefined,
      quota,
    });
  }
  return [...rows.values()];
}

function modelRows(history: History | null, view: View): Row[] {
  const rows = new Map<string, Row>();
  for (const m of history?.current.models ?? []) {
    const key = view === 'engines' ? m.engine : m.engine + ':' + m.model;
    const row = rows.get(key) ?? {
      key,
      name: view === 'engines' ? m.engine : m.model,
      kind: 'model',
      engine: m.engine,
      current: true,
    };
    row.total_tokens = (row.total_tokens ?? 0) + (m.total_tokens ?? 0);
    row.total_cost_usd = (row.total_cost_usd ?? 0) + (m.total_cost_usd ?? 0);
    rows.set(key, row);
  }
  return [...rows.values()];
}

function utilization(q?: QuotaMember) {
  return q && quotaState(q) !== 'unavailable' && q.token_quota_limit
    ? (q.token_quota_used ?? 0) / q.token_quota_limit
    : -1;
}

export function NodeUsageTable({
  history,
  quotas,
  quotaLoading,
  historyLoading,
  comparison,
  period,
  onSelect,
}: {
  history: History | null;
  quotas: Quotas | null;
  quotaLoading: boolean;
  historyLoading: boolean;
  comparison: string | null;
  period: string;
  onSelect: (person: UsagePerson) => void;
}) {
  const { t, i18n } = useTranslation();
  const [view, setView] = useState<View>('members');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState('all');
  const [order, setOrder] = useState<Order>('tokens');
  const accounts = view === 'members' || view === 'ai';
  const showQuota = view === 'members';
  const quotaTimes = [
    ...new Set(
      quotas?.members.filter((q) => utilization(q) >= 0).map((q) => q.token_quota_resets_at!),
    ),
  ];
  const resetTime = (epoch: number) => {
    const reset = new Date(epoch * 1000);
    const sameDay = reset.toDateString() === new Date().toDateString();
    return reset.toLocaleString(i18n.language, {
      ...(sameDay ? {} : { month: 'short', day: 'numeric' }),
      hour: '2-digit',
      minute: '2-digit',
    });
  };
  const needle = query.trim().toLocaleLowerCase();
  const source = accounts
    ? accountRows(quotas, history).filter((r) =>
        view === 'ai' ? r.kind === 'ai' : r.kind !== 'ai',
      )
    : modelRows(history, view);
  const showResetPerRow = showQuota && quotaTimes.length > 1;
  const quotaMissing = (r: Row) =>
    r.quota ? quotaState(r.quota) === 'unavailable' : r.current && !quotaLoading;
  const unavailableCount = showQuota ? source.filter(quotaMissing).length : 0;
  const rows = source.filter(
    (r) =>
      (!needle ||
        r.name.toLocaleLowerCase().includes(needle) ||
        r.quota?.username.toLocaleLowerCase().includes(needle)) &&
      (!showQuota ||
        filter === 'all' ||
        (filter === 'attention' && utilization(r.quota) >= 0.8) ||
        (filter === 'unavailable' && quotaMissing(r))),
  );
  const sort =
    order === 'delta' && comparison && accounts
      ? (r: Row) => r.difference ?? 0
      : order === 'quota' && showQuota
        ? (r: Row) => utilization(r.quota)
        : (r: Row) => r.total_tokens ?? 0;
  rows.sort((a, b) => sort(b) - sort(a) || a.name.localeCompare(b.name, i18n.language));
  const last = Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1);
  const index = Math.min(page, last);
  const shown = rows.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE);
  const visibleCost = !accounts || source.some((r) => (r.total_cost_usd ?? 0) > 0);
  const header = (label: string, sortBy: Order) => (
    <Button
      size="xs"
      variant="secondary"
      tone="quiet"
      compact
      title={t('nodeUsage.sort')}
      onClick={() => {
        setOrder(sortBy);
        setPage(0);
      }}
      className="-mr-1.5 inline-flex gap-1"
    >
      {label}
      {order === sortBy && <ArrowDown size={12} aria-hidden="true" />}
    </Button>
  );
  return (
    <section
      aria-label={t('nodeUsage.details')}
      className="overflow-hidden rounded-xl border border-[var(--border-default)]"
      style={{ backgroundColor: 'var(--surface-elevated)' }}
    >
      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5">
        <SegmentedControl
          aria-label={t('nodeUsage.details')}
          value={view}
          height={32}
          optionHeight={28}
          onValueChange={(v) => {
            setView(v);
            setQuery('');
            setPage(0);
            setOrder('tokens');
          }}
          options={(['members', 'ai', 'models', 'engines'] as const).map((value) => ({
            value,
            label: t('nodeUsage.' + value),
          }))}
        />
        <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
          <Input
            size="sm"
            className="w-36 max-w-full"
            ariaLabel={t('nodeUsage.search')}
            placeholder={t('nodeUsage.search')}
            maxLength={128}
            value={query}
            onChange={(v) => {
              setQuery(v);
              setPage(0);
            }}
          />
          {showQuota && (
            <SelectField
              size="sm"
              ariaLabel={t('nodeUsage.currentQuota')}
              value={filter}
              onValueChange={(v) => {
                setFilter(v);
                setPage(0);
              }}
              options={['all', 'attention', 'unavailable'].map((value) => ({
                value,
                label:
                  t('nodeUsage.' + value) +
                  (value === 'unavailable' && unavailableCount
                    ? ' (' + unavailableCount + ')'
                    : ''),
              }))}
            />
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[590px] border-collapse">
          <thead>
            {showQuota && (
              <tr className="border-t border-[var(--border-default)] bg-[var(--surface-chip)]">
                <th
                  rowSpan={2}
                  scope="col"
                  className={cn(heading, 'w-full min-w-[132px] pl-4 text-left align-bottom')}
                >
                  {t('nodeUsage.member')}
                </th>
                <th
                  scope="colgroup"
                  colSpan={showResetPerRow ? 3 : 2}
                  className="px-3 pt-2 text-left text-13 font-medium"
                >
                  {t('nodeUsage.currentQuota')}
                  {quotaTimes.length === 1 && (
                    <span className={hint + ' ml-2 inline-block whitespace-nowrap font-normal'}>
                      {t('nodeUsage.resetsAt', { time: resetTime(quotaTimes[0]) })}
                    </span>
                  )}
                </th>
                <th
                  scope="colgroup"
                  colSpan={2 + Number(!!comparison) + Number(visibleCost)}
                  className="border-l border-[var(--border-default)] px-3 pt-2 text-left text-13 font-medium"
                >
                  {t('nodeUsage.history')}{' '}
                  <span className={hint + ' ml-1 font-normal'}>{period}</span>
                </th>
              </tr>
            )}
            <tr className="bg-[var(--surface-chip)]">
              {!showQuota && (
                <th scope="col" className={cn(heading, 'w-full pl-4 text-left')}>
                  {t(accounts ? 'nodeUsage.ai' : 'nodeUsage.name')}
                </th>
              )}
              {showQuota && (
                <>
                  <th
                    scope="col"
                    aria-sort={order === 'quota' ? 'descending' : undefined}
                    className={heading + ' min-w-[180px]'}
                  >
                    {header(t('nodeUsage.quotaReadings'), 'quota')}
                  </th>
                  <th scope="col" className={heading}>
                    {t('nodeUsage.remaining')}
                  </th>
                  {showResetPerRow && (
                    <th scope="col" className={heading}>
                      {t('nodeUsage.reset')}
                    </th>
                  )}
                </>
              )}
              {view === 'models' && (
                <th scope="col" className={heading}>
                  {t('nodeUsage.engines')}
                </th>
              )}
              <th
                scope="col"
                aria-sort={order === 'tokens' ? 'descending' : undefined}
                className={heading + (showQuota ? ' border-l border-[var(--border-default)]' : '')}
              >
                {header(t(accounts ? 'nodeUsage.tokensAndShare' : 'nodeUsage.tokens'), 'tokens')}
              </th>
              {comparison && accounts && (
                <th
                  scope="col"
                  className={heading}
                  aria-sort={order === 'delta' ? 'descending' : undefined}
                  title={
                    t('nodeUsage.delta') +
                    ' · ' +
                    t('nodeUsage.compareDates', { dates: comparison })
                  }
                >
                  {header(t('nodeUsage.changeVsDates', { dates: comparison }), 'delta')}
                </th>
              )}
              <th scope="col" className={heading}>
                {t(accounts ? 'nodeUsage.turns' : 'nodeUsage.share')}
              </th>
              {visibleCost && (
                <th scope="col" className={heading}>
                  {t('nodeUsage.recordedCost')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const q = row.quota;
              const state = q && quotaState(q);
              const ratio = utilization(q) * 100;
              const color =
                state === 'near'
                  ? 'var(--quota-bar-warn)'
                  : state === 'exhausted'
                    ? 'var(--quota-bar-crit)'
                    : 'var(--quota-bar-fill)';
              const tokens = history ? (row.total_tokens ?? 0) : null;
              const share = ((tokens ?? 0) / (history?.current.totals.total_tokens || 1)) * 100;
              return (
                <tr
                  key={row.key}
                  className="border-t border-[var(--border-default)] transition-colors hover:bg-[var(--surface-hover)] focus-within:bg-[var(--surface-hover)]"
                >
                  <td className={cn(cell, 'max-w-0 pl-4 text-left')}>
                    <div className="flex min-w-0 items-center gap-2">
                      {accounts && (
                        <Avatar
                          size="sm"
                          kind={row.kind === 'ai' ? 'employee' : 'member'}
                          name={row.name}
                        />
                      )}
                      {row.userId ? (
                        <button
                          className="min-w-0 truncate rounded-sm text-left font-medium hover:underline focus-visible:outline focus-visible:outline-[var(--text-secondary)]"
                          title={q ? q.name + ' · ' + q.username : row.name}
                          onClick={() =>
                            onSelect({
                              userId: row.userId!,
                              name: row.name,
                              kind: row.kind,
                              current: row.current,
                            })
                          }
                        >
                          {row.name}
                        </button>
                      ) : (
                        <span className="truncate font-medium" title={row.name}>
                          {row.name}
                        </span>
                      )}
                    </div>
                  </td>
                  {showQuota && (
                    <>
                      <td className={cell}>
                        {q && ratio >= 0 ? (
                          <>
                            <div className="flex justify-between gap-2">
                              <span className="font-medium">
                                {usageTokens(q.token_quota_used)}{' '}
                                <span className={hint + ' font-normal'}>
                                  / {usageTokens(q.token_quota_limit)}
                                </span>
                              </span>
                              <span
                                style={{ color }}
                                title={
                                  state === 'near' || state === 'exhausted'
                                    ? t('nodeUsage.' + state)
                                    : undefined
                                }
                              >
                                {formatShare(ratio, 0)}
                              </span>
                            </div>
                            <div className="mt-0.5 h-[3px] rounded-full bg-[var(--quota-bar-track)]">
                              <div
                                className="h-full rounded-full"
                                style={{ background: color, width: Math.min(ratio, 100) + '%' }}
                              />
                            </div>
                          </>
                        ) : (
                          <span className={hint}>
                            {state === 'unlimited' ? (
                              t('nodeUsage.unlimited')
                            ) : quotaMissing(row) ? (
                              <>
                                <span aria-hidden="true" title={t('nodeUsage.unavailable')}>
                                  —
                                </span>
                                <span className="sr-only">{t('nodeUsage.unavailable')}</span>
                              </>
                            ) : (
                              '—'
                            )}
                          </span>
                        )}
                      </td>
                      <td className={cell}>{q ? usageTokens(quotaRemaining(q)) : '—'}</td>
                      {showResetPerRow && (
                        <td className={cell}>
                          {ratio >= 0 && q?.token_quota_resets_at
                            ? resetTime(q.token_quota_resets_at)
                            : '—'}
                        </td>
                      )}
                    </>
                  )}
                  {view === 'models' && <td className={cell}>{row.engine}</td>}
                  <td
                    className={cell + (showQuota ? ' border-l border-[var(--border-default)]' : '')}
                  >
                    <span className={tokens ? 'font-medium' : 'text-[var(--text-tertiary)]'}>
                      {usageTokens(tokens)}
                    </span>
                    {accounts && !!tokens && (
                      <span className={hint + ' ml-2'}>{formatShare(share, 1)}</span>
                    )}
                  </td>
                  {comparison && accounts && (
                    <td className={cn(cell, !row.difference && 'text-[var(--text-tertiary)]')}>
                      {row.difference && row.difference > 0 ? '+' : ''}
                      {usageTokens(row.difference)}
                    </td>
                  )}
                  <td className={cn(cell, accounts && !row.turns && 'text-[var(--text-tertiary)]')}>
                    {accounts
                      ? history
                        ? (row.turns ?? 0).toLocaleString(i18n.language)
                        : '—'
                      : share.toFixed(1) + '%'}
                  </td>
                  {visibleCost && (
                    <td className={cell}>
                      {row.total_cost_usd ? '$' + row.total_cost_usd.toFixed(2) : '—'}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!rows.length && (
        <p className={hint + ' px-3 py-4'}>
          {t(
            historyLoading || (quotaLoading && showQuota) ? 'nodeUsage.loading' : 'nodeUsage.empty',
          )}
        </p>
      )}
      {last > 0 && (
        <footer className="flex items-center gap-2 border-t border-[var(--border-default)] px-4 py-1.5">
          <span className={hint}>
            {t('nodeUsage.pageCount', {
              from: index * PAGE_SIZE + 1,
              to: Math.min((index + 1) * PAGE_SIZE, rows.length),
              total: rows.length,
            })}
          </span>
          <div className="ml-auto flex gap-1">
            <Button
              size="sm"
              variant="secondary"
              compact
              aria-label={t('nodeUsage.previousPage')}
              disabled={index === 0}
              onClick={() => setPage(index - 1)}
            >
              <ChevronLeft size={14} />
            </Button>
            <Button
              size="sm"
              variant="secondary"
              compact
              aria-label={t('nodeUsage.nextPage')}
              disabled={index === last}
              onClick={() => setPage(index + 1)}
            >
              <ChevronRight size={14} />
            </Button>
          </div>
        </footer>
      )}
    </section>
  );
}
