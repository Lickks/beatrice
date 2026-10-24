/**
 * 用量（照 Multica dashboard-page）：页签「用量 | 错误」+ 时间范围 + 项目筛选。
 * 用量页：KPI（费用、tokens、运行时长、运行数）、趋势卡（按天/按周 × 费用/tokens/时长/运行）、按数字员工排行；
 * 错误页：失败 KPI、按天失败、按原因、按数字员工。看不见的私有数字员工合并成「受限」一行。
 * 收到运行结束事件或 `reset` 时重取。
 */
import { BarChart3, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { qs, teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { useTeamSpaceId } from '../nav';
import { BarChart } from '../usage/BarChart';
import {
  bucketize,
  dayKeys,
  fmtCost,
  fmtDuration,
  fmtTokens,
  reasonLabel,
  RESTRICTED,
  sumTotals,
  TIME_RANGES,
  totalTokens,
  viewerTz,
  type DailyUsage,
  type EmployeeUsage,
  type FailureByEmployee,
  type FailureDaily,
  type TimeRange,
  type UsageTotals,
} from '../usage/model';

type Tab = 'usage' | 'errors';
type Metric = 'cost' | 'tokens' | 'time' | 'runs';
type Grain = 'daily' | 'weekly';

interface Data {
  daily: DailyUsage[];
  byEmployee: EmployeeUsage[];
  failuresDaily: FailureDaily[];
  failuresByEmployee: FailureByEmployee[];
}

const EMPTY: Data = { daily: [], byEmployee: [], failuresDaily: [], failuresByEmployee: [] };
const REFRESH_EVENTS = new Set(['run:completed', 'run:failed', 'run:cancelled']);

function grainsFor(days: TimeRange): Grain[] {
  if (days <= 7) return ['daily'];
  if (days >= 180) return ['weekly'];
  return ['daily', 'weekly'];
}

function useUsageData(spaceId: string, days: TimeRange, projectId: string) {
  const [data, setData] = useState<Data>(EMPTY);
  const [loading, setLoading] = useState(true);
  const load = useCallback(() => {
    const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/usage`;
    const q = qs({ days, project_id: projectId || undefined, tz: viewerTz() });
    const get = <T,>(p: string) => teamApi.get<T[]>(`${base}/${p}${q}`).then((r) => (Array.isArray(r) ? r : [])).catch(() => [] as T[]);
    setLoading(true);
    void Promise.all([
      get<DailyUsage>('daily'),
      get<EmployeeUsage>('by-employee'),
      get<FailureDaily>('failures/daily'),
      get<FailureByEmployee>('failures/by-employee'),
    ]).then(([daily, byEmployee, failuresDaily, failuresByEmployee]) => {
      setData({ daily, byEmployee, failuresDaily, failuresByEmployee });
      setLoading(false);
    });
  }, [spaceId, days, projectId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || (REFRESH_EVENTS.has(e.type) && e.space_id === spaceId)) load();
  });
  return { data, loading, reload: load };
}

function useProjects(spaceId: string) {
  const [projects, setProjects] = useState<{ id: string; title: string }[]>([]);
  useEffect(() => {
    teamApi
      .get<{ id: string; title: string }[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/projects`)
      .then((r) => setProjects(Array.isArray(r) ? r : []))
      .catch(() => setProjects([]));
  }, [spaceId]);
  return projects;
}

function Kpi({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 p-4">
      <span className="text-12 text-[var(--text-tertiary)]">{label}</span>
      <span className="text-xl font-semibold tabular-nums">{value}</span>
      {hint && <span className="truncate text-12 text-[var(--text-tertiary)]">{hint}</span>}
    </div>
  );
}

function Card({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-[var(--border-default)] p-4" aria-label={title}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="flex-1 text-13 font-medium">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function UsagePage() {
  const { t } = useTranslation('teamUsage');
  const spaceId = useTeamSpaceId();
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'errors' ? 'errors' : 'usage';
  const [days, setDays] = useState<TimeRange>(30);
  const [projectId, setProjectId] = useState('');
  const projects = useProjects(spaceId);
  const { data, loading, reload } = useUsageData(spaceId, days, projectId);

  const setTab = (next: Tab) => setParams(next === 'usage' ? {} : { tab: next }, { replace: true });

  return (
    <TeamPage
      title={t('page.title')}
      actions={
        <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('page.refresh')} onClick={reload}
          disabled={loading}>
          <RefreshCw size={14} className={cn(loading && 'animate-spin')} />
        </Button>
      }
    >
      <div className="flex h-11 items-center justify-between gap-2 overflow-x-auto border-b border-[var(--border-default)] px-4">
        <div role="tablist" className="flex h-full items-stretch">
          {(['usage', 'errors'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                'border-b-2 px-2.5 text-13',
                tab === id ? 'border-[var(--text-primary)] font-medium' : 'border-transparent text-[var(--text-secondary)]',
              )}
            >
              {t(`tabs.${id}`)}
            </button>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <SegmentedControl
            aria-label={t('page.range')}
            value={String(days)}
            onValueChange={(v) => setDays(Number(v) as TimeRange)}
            options={TIME_RANGES.map((d) => ({ value: String(d), label: t('range.days', { count: d }) }))}
            height={28}
            optionHeight={24}
          />
          <select
            aria-label={t('page.project')}
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            className="h-7 max-w-[180px] rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12"
          >
            <option value="">{t('page.allProjects')}</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
        </div>
      </div>
      <div className="mx-auto flex max-w-6xl flex-col gap-5 p-6">
        {tab === 'usage' ? <UsageTab data={data} days={days} loading={loading} /> : <ErrorsTab data={data} days={days} />}
      </div>
    </TeamPage>
  );
}

function UsageTab({ data, days, loading }: { data: Data; days: TimeRange; loading: boolean }) {
  const { t } = useTranslation('teamUsage');
  const grains = grainsFor(days);
  const [grain, setGrain] = useState<Grain>(grains[0]);
  const [metric, setMetric] = useState<Metric>('cost');
  const activeGrain = grains.includes(grain) ? grain : grains[0];
  const totals = useMemo(() => sumTotals(data.daily), [data.daily]);
  const keys = useMemo(() => dayKeys(days), [days]);
  const byDate = useMemo(() => new Map(data.daily.map((d) => [d.date, d])), [data.daily]);

  if (!loading && data.daily.length === 0 && data.byEmployee.length === 0) {
    return (
      <div className="flex flex-col items-center rounded-lg border border-dashed border-[var(--border-default)] py-12 text-center">
        <BarChart3 size={22} className="text-[var(--text-tertiary)]" />
        <p className="mt-3 text-13 font-medium">{t('empty.title')}</p>
        <p className="mt-1 max-w-md text-12 text-[var(--text-tertiary)]">{t('empty.body')}</p>
      </div>
    );
  }

  const value = (m: Metric, u: UsageTotals | undefined) =>
    !u ? 0 : m === 'cost' ? u.cost_usd : m === 'tokens' ? totalTokens(u) : m === 'time' ? u.total_seconds : u.run_count;
  const format = (m: Metric, v: number) =>
    m === 'cost' ? fmtCost(v) : m === 'tokens' ? fmtTokens(v) : m === 'time' ? fmtDuration(t, v) : String(v);

  return (
    <>
      <div className="grid grid-cols-2 divide-x divide-y divide-[var(--border-default)] rounded-lg border border-[var(--border-default)] lg:grid-cols-4 lg:divide-y-0">
        <Kpi label={t('kpi.cost', { count: days })} value={fmtCost(totals.cost_usd)} />
        <Kpi label={t('kpi.tokens', { count: days })} value={fmtTokens(totalTokens(totals))}
          hint={t('kpi.tokensHint', { input: fmtTokens(totals.input_tokens), output: fmtTokens(totals.output_tokens) })} />
        <Kpi label={t('kpi.time', { count: days })} value={fmtDuration(t, totals.total_seconds)}
          hint={t('kpi.timeHint', { runs: totals.run_count })} />
        <Kpi label={t('kpi.runs', { count: days })} value={totals.run_count}
          hint={t('kpi.runsHint', { failed: totals.failed_count, issues: totals.issue_count })} />
      </div>
      <Card
        title={t('trend.title')}
        actions={
          <>
            {grains.length > 1 && (
              <SegmentedControl aria-label={t('trend.grain')} value={activeGrain} onValueChange={setGrain}
                height={26} optionHeight={22}
                options={grains.map((g) => ({ value: g, label: t(`trend.${g}`) }))} />
            )}
            <SegmentedControl aria-label={t('trend.metric')} value={metric} onValueChange={setMetric}
              height={26} optionHeight={22}
              options={(['cost', 'tokens', 'time', 'runs'] as const).map((m) => ({ value: m, label: t(`trend.${m}`) }))} />
          </>
        }
      >
        <BarChart
          ariaLabel={t('trend.title')}
          buckets={bucketize(keys, (k) => value(metric, byDate.get(k)), activeGrain)}
          format={(v) => format(metric, v)}
        />
      </Card>
      <Card title={t('leaderboard.title')}>
        <Leaderboard rows={data.byEmployee} />
      </Card>
    </>
  );
}

function Leaderboard({ rows }: { rows: EmployeeUsage[] }) {
  const { t } = useTranslation('teamUsage');
  if (rows.length === 0) return <p className="text-12 text-[var(--text-tertiary)]">{t('leaderboard.empty')}</p>;
  const max = Math.max(...rows.map((r) => r.cost_usd), 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-13">
        <thead>
          <tr className="border-b border-[var(--border-default)] text-left text-12 text-[var(--text-tertiary)]">
            <th className="py-2 font-normal">{t('leaderboard.employee')}</th>
            <th className="py-2 text-right font-normal">{t('leaderboard.cost')}</th>
            <th className="py-2 text-right font-normal">{t('leaderboard.tokens')}</th>
            <th className="py-2 text-right font-normal">{t('leaderboard.time')}</th>
            <th className="py-2 text-right font-normal">{t('leaderboard.runs')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.employee_id} className="border-b border-[var(--border-default)] last:border-0">
              <td className="py-2 pr-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className={cn('truncate', r.employee_id === RESTRICTED && 'italic text-[var(--text-secondary)]')}>
                    {r.employee_id === RESTRICTED ? t('leaderboard.restricted') : r.name || t('leaderboard.deleted')}
                  </span>
                  {r.archived && <span className="shrink-0 text-11 text-[var(--text-tertiary)]">{t('leaderboard.archived')}</span>}
                </div>
                <div className="mt-1 h-1 rounded bg-[var(--surface-hover)]">
                  <div className="h-1 rounded bg-[var(--text-secondary)]" style={{ width: max > 0 ? `${(r.cost_usd / max) * 100}%` : 0 }} />
                </div>
              </td>
              <td className="py-2 text-right tabular-nums">{fmtCost(r.cost_usd)}</td>
              <td className="py-2 text-right tabular-nums">{fmtTokens(totalTokens(r))}</td>
              <td className="py-2 text-right tabular-nums">{fmtDuration(t, r.total_seconds)}</td>
              <td className="py-2 text-right tabular-nums">
                {r.run_count}
                {r.failed_count > 0 && <span className="ml-1 text-[var(--error-fg)]">({r.failed_count})</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.some((r) => r.employee_id === RESTRICTED) && (
        <p className="mt-2 text-12 text-[var(--text-tertiary)]">{t('leaderboard.restrictedHint')}</p>
      )}
    </div>
  );
}

function ErrorsTab({ data, days }: { data: Data; days: TimeRange }) {
  const { t } = useTranslation('teamUsage');
  const grains = grainsFor(days);
  const [grain, setGrain] = useState<Grain>(grains[0]);
  const activeGrain = grains.includes(grain) ? grain : grains[0];
  const keys = useMemo(() => dayKeys(days), [days]);

  const { total, failed, byDate, byReason, byEmployee } = useMemo(() => {
    const failedByDate = new Map<string, number>();
    const reasons = new Map<string, number>();
    const emps = new Map<string, { name: string; total: number; failed: number; reasons: Map<string, number> }>();
    let all = 0;
    let bad = 0;
    for (const r of data.failuresDaily) {
      all += r.run_count;
      if (r.status !== 'failed') continue;
      bad += r.run_count;
      failedByDate.set(r.date, (failedByDate.get(r.date) ?? 0) + r.run_count);
      reasons.set(r.failure_reason, (reasons.get(r.failure_reason) ?? 0) + r.run_count);
    }
    for (const r of data.failuresByEmployee) {
      const e = emps.get(r.employee_id) ?? { name: r.name, total: 0, failed: 0, reasons: new Map() };
      e.total += r.run_count;
      if (r.status === 'failed') {
        e.failed += r.run_count;
        e.reasons.set(r.failure_reason, (e.reasons.get(r.failure_reason) ?? 0) + r.run_count);
      }
      emps.set(r.employee_id, e);
    }
    return {
      total: all,
      failed: bad,
      byDate: failedByDate,
      byReason: [...reasons.entries()].sort((a, b) => b[1] - a[1]),
      byEmployee: [...emps.entries()].filter(([, e]) => e.failed > 0).sort((a, b) => b[1].failed - a[1].failed),
    };
  }, [data.failuresDaily, data.failuresByEmployee]);

  const rate = total ? `${((failed / total) * 100).toFixed(1)}%` : '—';
  return (
    <>
      <div className="grid grid-cols-2 divide-x divide-[var(--border-default)] rounded-lg border border-[var(--border-default)]">
        <Kpi label={t('errors.failed', { count: days })} value={failed} hint={t('errors.failedHint', { total })} />
        <Kpi label={t('errors.rate')} value={rate} />
      </div>
      <Card
        title={t('errors.trend')}
        actions={grains.length > 1 && (
          <SegmentedControl aria-label={t('trend.grain')} value={activeGrain} onValueChange={setGrain}
            height={26} optionHeight={22} options={grains.map((g) => ({ value: g, label: t(`trend.${g}`) }))} />
        )}
      >
        <BarChart ariaLabel={t('errors.trend')} tone="error" format={String}
          buckets={bucketize(keys, (k) => byDate.get(k) ?? 0, activeGrain)} />
      </Card>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title={t('errors.byReason')}>
          {byReason.length === 0 ? (
            <p className="text-12 text-[var(--text-tertiary)]">{t('errors.none')}</p>
          ) : (
            <ul className="flex flex-col gap-1.5 text-13">
              {byReason.map(([reason, n]) => (
                <li key={reason} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate" title={reason}>{reasonLabel(t, reason)}</span>
                  <span className="tabular-nums">{n}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title={t('errors.byEmployee')}>
          {byEmployee.length === 0 ? (
            <p className="text-12 text-[var(--text-tertiary)]">{t('errors.none')}</p>
          ) : (
            <ul className="flex flex-col gap-2 text-13">
              {byEmployee.map(([id, e]) => {
                const top = [...e.reasons.entries()].sort((a, b) => b[1] - a[1])[0];
                return (
                  <li key={id} className="flex items-center gap-2">
                    <span className={cn('min-w-0 flex-1 truncate', id === RESTRICTED && 'italic text-[var(--text-secondary)]')}>
                      {id === RESTRICTED ? t('leaderboard.restricted') : e.name || t('leaderboard.deleted')}
                    </span>
                    {top && <span className="truncate text-12 text-[var(--text-tertiary)]">{reasonLabel(t, top[0])}</span>}
                    <span className="shrink-0 tabular-nums">
                      <span className="text-[var(--error-fg)]">{e.failed}</span>/{e.total}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
