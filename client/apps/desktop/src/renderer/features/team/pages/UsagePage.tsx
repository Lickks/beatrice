/**
 * 用量（照 Multica dashboard-page）：页签「用量 | 错误」+ 时间范围 + 项目筛选。
 * 用量页：概览 KPI（费用、tokens、运行时长、运行数）、趋势卡（按天/按周 × 费用/tokens/时长/运行）、按数字员工排行；
 * 错误页：失败 KPI、按天失败、按原因、按数字员工（行点进数字员工详情）。看不见的私有数字员工合并成「受限」一行。
 * 卡片、KPI 小块、柱图、下拉都照 Solo 设置 → 用量历史的样式。费用全为 0 而有 tokens 时写「未计价」；趋势默认看 Tokens（照 Multica）。
 * 收到运行结束事件或 `reset` 时重取。
 */
import { ArrowDown, ArrowUp, BarChart3, Lock, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { qs, teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { teamPath, useTeamSpaceId } from '../nav';
import { BarChart } from '../usage/BarChart';
import { TeamSelect } from './settings/TeamSelect';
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

/** KPI 小块：照 Solo 用量历史「概览」的灰底小块（数值在上、说明在下）。 */
function Kpi({ label, value, hint, muted }: { label: string; value: ReactNode; hint?: string; muted?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-lg bg-[var(--surface-chip)] px-3 py-2">
      <span className={cn('text-16 font-medium leading-[1.4] tabular-nums', muted ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]')}>
        {value}
      </span>
      <span className="text-12 leading-[1.5] text-[var(--text-secondary)]">{label}</span>
      {hint && <span className="text-12 leading-[1.5] text-[var(--text-tertiary)]">{hint}</span>}
    </div>
  );
}

/** 实底卡片：照 Solo 用量历史的 Card（圆角、实底、内边距；标题 14px）。 */
function Card({ title, subtitle, actions, children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4" aria-label={title}>
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-14 font-medium text-[var(--text-primary)]">{title}</h2>
        {subtitle && <span className="text-12 text-[var(--text-tertiary)]">{subtitle}</span>}
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

const ALL_PROJECTS = '__all__';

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
          <TeamSelect
            size="sm"
            className="w-[180px]"
            ariaLabel={t('page.project')}
            value={projectId || ALL_PROJECTS}
            onValueChange={(v) => setProjectId(v === ALL_PROJECTS ? '' : v)}
            options={[{ value: ALL_PROJECTS, label: t('page.allProjects') }, ...projects.map((p) => ({ value: p.id, label: p.title }))]}
          />
        </div>
      </div>
      <div className="mx-auto flex max-w-6xl flex-col gap-3.5 p-6">
        {tab === 'usage' ? <UsageTab data={data} days={days} loading={loading} /> : <ErrorsTab data={data} days={days} />}
      </div>
    </TeamPage>
  );
}

const metricValue = (m: Metric, u: UsageTotals | undefined) =>
  !u ? 0 : m === 'cost' ? u.cost_usd : m === 'tokens' ? totalTokens(u) : m === 'time' ? u.total_seconds : u.run_count;

function UsageTab({ data, days, loading }: { data: Data; days: TimeRange; loading: boolean }) {
  const { t } = useTranslation('teamUsage');
  const grains = grainsFor(days);
  const [grain, setGrain] = useState<Grain>(grains[0]);
  const [picked, setPicked] = useState<Metric | null>(null);
  const activeGrain = grains.includes(grain) ? grain : grains[0];
  const totals = useMemo(() => sumTotals(data.daily), [data.daily]);
  const keys = useMemo(() => dayKeys(days), [days]);
  const byDate = useMemo(() => new Map(data.daily.map((d) => [d.date, d])), [data.daily]);

  if (!loading && data.daily.length === 0 && data.byEmployee.length === 0) {
    return (
      <div className="flex flex-col items-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] py-12 text-center">
        <BarChart3 size={22} className="text-[var(--text-tertiary)]" />
        <p className="mt-3 text-13 font-medium">{t('empty.title')}</p>
        <p className="mt-1 max-w-md text-12 text-[var(--text-tertiary)]">{t('empty.body')}</p>
      </div>
    );
  }

  // 有 tokens 但费用全是 0：模型没配单价（照 Multica 按 0 计），费用写「未计价」并说明原因。趋势默认看 Tokens（照 Multica）。
  const unpriced = totals.cost_usd === 0 && totalTokens(totals) > 0;
  const metric: Metric = picked ?? 'tokens';
  const format = (m: Metric, v: number) =>
    m === 'cost' ? fmtCost(v) : m === 'tokens' ? fmtTokens(v) : m === 'time' ? fmtDuration(t, v) : String(v);

  return (
    <>
      <Card title={t('kpi.title')} subtitle={t('range.days', { count: days })}>
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Kpi label={t('kpi.cost', { count: days })} value={unpriced ? t('kpi.unpriced') : fmtCost(totals.cost_usd)}
            muted={unpriced} hint={unpriced ? t('kpi.unpricedHint') : undefined} />
          <Kpi label={t('kpi.tokens', { count: days })} value={fmtTokens(totalTokens(totals))}
            hint={t('kpi.tokensHint', { input: fmtTokens(totals.input_tokens), output: fmtTokens(totals.output_tokens) })} />
          <Kpi label={t('kpi.time', { count: days })} value={fmtDuration(t, totals.total_seconds)}
            hint={t('kpi.timeHint', { runs: totals.run_count })} />
          <Kpi label={t('kpi.runs', { count: days })} value={totals.run_count}
            hint={t('kpi.runsHint', { failed: totals.failed_count, issues: totals.issue_count })} />
        </div>
      </Card>
      <Card
        title={t('trend.title')}
        actions={
          <>
            {grains.length > 1 && (
              <SegmentedControl aria-label={t('trend.grain')} value={activeGrain} onValueChange={setGrain}
                height={26} optionHeight={22}
                options={grains.map((g) => ({ value: g, label: t(`trend.${g}`) }))} />
            )}
            <SegmentedControl aria-label={t('trend.metric')} value={metric} onValueChange={setPicked}
              height={26} optionHeight={22}
              options={(['cost', 'tokens', 'time', 'runs'] as const).map((m) => ({ value: m, label: t(`trend.${m}`) }))} />
          </>
        }
      >
        <BarChart
          ariaLabel={t('trend.title')}
          integer={metric === 'runs'}
          buckets={bucketize(keys, (k) => metricValue(metric, byDate.get(k)), activeGrain)}
          format={(v) => format(metric, v)}
        />
      </Card>
      <Card title={t('leaderboard.title')} subtitle={t('range.days', { count: days })}>
        <Leaderboard rows={data.byEmployee} unpriced={unpriced} />
      </Card>
    </>
  );
}

type SortKey = 'cost' | 'tokens' | 'time' | 'runs' | 'failed';
const SORT_VALUE: Record<SortKey, (r: EmployeeUsage) => number> = {
  cost: (r) => r.cost_usd,
  tokens: totalTokens,
  time: (r) => r.total_seconds,
  runs: (r) => r.run_count,
  failed: (r) => r.failed_count,
};
const NUM_TH = 'w-[88px] whitespace-nowrap border-b border-[var(--border-default)] pb-2 pl-3 text-right text-12 font-medium';
const NUM_TD = 'whitespace-nowrap border-b border-[var(--border-default)] py-2 pl-3 text-right text-13 tabular-nums';

function EmployeeName({ id, name, avatar, archived }: { id: string; name: string; avatar: string; archived?: boolean }) {
  const { t } = useTranslation('teamUsage');
  const restricted = id === RESTRICTED;
  const label = restricted ? t('leaderboard.restricted') : name || t('leaderboard.deleted');
  return (
    <span className="flex min-w-0 items-center gap-2">
      {restricted ? (
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-chip)] text-[var(--text-tertiary)]">
          <Lock size={13} />
        </span>
      ) : (
        <EmployeeAvatar avatar={avatar} name={name} size={24} />
      )}
      <span className={cn('min-w-0 truncate', restricted && 'italic text-[var(--text-secondary)]')} title={label}>{label}</span>
      {archived && <span className="shrink-0 text-11 text-[var(--text-tertiary)]">{t('leaderboard.archived')}</span>}
    </span>
  );
}

/**
 * 按数字员工（照 Multica leaderboard，默认按 Tokens 降序，表头可点排序）：
 * table-fixed，名字列吃剩余宽度并截断，五个数字列各 88px、不换行、右对齐；
 * 名字下的占比条按当前排序指标画，样式同 Solo「按 Agent / harness」。
 */
function Leaderboard({ rows, unpriced }: { rows: EmployeeUsage[]; unpriced: boolean }) {
  const { t } = useTranslation('teamUsage');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'tokens', desc: true });
  const sorted = useMemo(() => {
    const value = SORT_VALUE[sort.key];
    return [...rows].sort((a, b) => (sort.desc ? value(b) - value(a) : value(a) - value(b)));
  }, [rows, sort]);
  if (rows.length === 0) return <p className="text-12 text-[var(--text-tertiary)]">{t('leaderboard.empty')}</p>;
  const total = rows.reduce((s, r) => s + SORT_VALUE[sort.key](r), 0);

  const header = (key: SortKey) => {
    const active = sort.key === key;
    return (
      <th className={cn(NUM_TH, active ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}
        aria-sort={active ? (sort.desc ? 'descending' : 'ascending') : undefined}>
        <button type="button" className="inline-flex items-center gap-0.5"
          onClick={() => setSort(active ? { key, desc: !sort.desc } : { key, desc: true })}>
          {t(`leaderboard.${key}`)}
          {active ? (sort.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />) : null}
        </button>
      </th>
    );
  };

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[600px] table-fixed border-collapse">
        <thead>
          <tr>
            <th className="border-b border-[var(--border-default)] pb-2 text-left text-12 font-medium text-[var(--text-secondary)]">
              {t('leaderboard.employee')}
            </th>
            {header('cost')}
            {header('tokens')}
            {header('time')}
            {header('runs')}
            {header('failed')}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => {
            const share = total > 0 ? SORT_VALUE[sort.key](r) / total : 0;
            return (
              <tr key={r.employee_id}>
                <td className="border-b border-[var(--border-default)] py-2 text-13">
                  <EmployeeName id={r.employee_id} name={r.name} avatar={r.avatar} archived={r.archived} />
                  <div className="ml-8 mt-1 h-1 max-w-[240px] overflow-hidden rounded-[2px] bg-[var(--surface-chip)]">
                    <div className="h-1 rounded-[2px] bg-[var(--usage-model-1)]" style={{ width: `${share * 100}%` }} />
                  </div>
                </td>
                <td className={NUM_TD} title={unpriced ? t('kpi.unpricedHint') : undefined}>
                  {unpriced ? <span className="text-[var(--text-tertiary)]">—</span> : fmtCost(r.cost_usd)}
                </td>
                <td className={NUM_TD}>{fmtTokens(totalTokens(r))}</td>
                <td className={NUM_TD}>{fmtDuration(t, r.total_seconds)}</td>
                <td className={NUM_TD}>{r.run_count}</td>
                <td className={cn(NUM_TD, r.failed_count > 0 ? 'font-medium text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]')}>
                  {r.failed_count}
                </td>
              </tr>
            );
          })}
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
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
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
  const avatarOf = useMemo(() => new Map(data.byEmployee.map((e) => [e.employee_id, e.avatar])), [data.byEmployee]);

  const rate = total ? `${((failed / total) * 100).toFixed(1)}%` : '—';
  const th = 'whitespace-nowrap border-b border-[var(--border-default)] pb-2 text-12 font-medium text-[var(--text-secondary)]';
  const td = 'border-b border-[var(--border-default)] py-2 text-13';
  return (
    <>
      <Card title={t('kpi.title')} subtitle={t('range.days', { count: days })}>
        <div className="grid grid-cols-2 gap-2">
          <Kpi label={t('errors.failed', { count: days })} value={failed} hint={t('errors.failedHint', { total })} />
          <Kpi label={t('errors.rate')} value={rate} />
        </div>
      </Card>
      <Card
        title={t('errors.trend')}
        actions={grains.length > 1 && (
          <SegmentedControl aria-label={t('trend.grain')} value={activeGrain} onValueChange={setGrain}
            height={26} optionHeight={22} options={grains.map((g) => ({ value: g, label: t(`trend.${g}`) }))} />
        )}
      >
        <BarChart ariaLabel={t('errors.trend')} tone="error" format={String} integer
          buckets={bucketize(keys, (k) => byDate.get(k) ?? 0, activeGrain)} />
      </Card>
      <div className="grid gap-3.5 lg:grid-cols-2">
        <Card title={t('errors.byReason')}>
          {byReason.length === 0 ? (
            <p className="text-12 text-[var(--text-tertiary)]">{t('errors.none')}</p>
          ) : (
            <table className="w-full table-fixed border-collapse">
              <thead>
                <tr>
                  <th className={cn(th, 'text-left')}>{t('errors.colReason')}</th>
                  <th className={cn(th, 'w-[88px] pl-3 text-right')}>{t('errors.colFailed')}</th>
                </tr>
              </thead>
              <tbody>
                {byReason.map(([reason, n]) => (
                  <tr key={reason}>
                    <td className={td}><span className="block truncate" title={reason}>{reasonLabel(t, reason)}</span></td>
                    <td className={cn(td, 'pl-3 text-right tabular-nums text-[var(--error-fg)]')}>{n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title={t('errors.byEmployee')}>
          {byEmployee.length === 0 ? (
            <p className="text-12 text-[var(--text-tertiary)]">{t('errors.none')}</p>
          ) : (
            <table className="w-full table-fixed border-collapse">
              <thead>
                <tr>
                  <th className={cn(th, 'text-left')}>{t('leaderboard.employee')}</th>
                  <th className={cn(th, 'w-[56px] pl-3 text-right')}>{t('errors.colFailed')}</th>
                  <th className={cn(th, 'w-[56px] pl-3 text-right')} title={t('errors.colRunsHint')}>{t('errors.colRuns')}</th>
                </tr>
              </thead>
              <tbody>
                {byEmployee.map(([id, e]) => {
                  const top = [...e.reasons.entries()].sort((a, b) => b[1] - a[1])[0];
                  // 能看到的数字员工整行可点，进详情看它的运行和失败原因
                  const open = id === RESTRICTED || !e.name ? undefined : () => navigate(teamPath(spaceId, `employees/${encodeURIComponent(id)}`));
                  return (
                    <tr key={id} onClick={open} title={open ? t('errors.openEmployee') : undefined}
                      tabIndex={open ? 0 : undefined} onKeyDown={open ? (ev) => ev.key === 'Enter' && open() : undefined}
                      className={cn(open && 'cursor-pointer outline-none hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]')}>
                      <td className={td}>
                        <EmployeeName id={id} name={e.name} avatar={avatarOf.get(id) ?? ''} />
                        {top && <div className="ml-8 truncate text-12 text-[var(--text-tertiary)]">{reasonLabel(t, top[0])}</div>}
                      </td>
                      <td className={cn(td, 'pl-3 text-right tabular-nums font-medium text-[var(--error-fg)]')}>{e.failed}</td>
                      <td className={cn(td, 'pl-3 text-right tabular-nums')}>{e.total}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </>
  );
}
