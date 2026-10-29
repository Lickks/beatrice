/**
 * 用量（照 Multica dashboard-page）：页签「概览 | 错误」+ 时间范围 + 项目筛选。
 * 概览：总计 KPI（费用、tokens、运行时长、运行数）、趋势卡（按天/按周 × 费用/tokens/时长/运行）、按数字员工排行；
 * 按数字员工的行点进员工详情。趋势默认看所选时间内第一个有数据的指标（Tokens → 费用 → 时长 → 运行），
 * 「运行」按成功 / 失败 / 已停止堆叠，指标全为 0 时图里写一句说明。
 * 错误页：失败 KPI、按天失败、按原因（上面是失败构成条：原因码按 Multica 归成认证 / 限流 / 超时 / 模型服务 / 运行时 / 智能体 / 其他）、
 * 按数字员工（可切按失败数 / 失败率排，失败率不足 10 次的样本沉底）；点原因或员工那一行，下面列出对应的失败运行并滚到它
 * （任务编号 + 标题；不在任务上的写「对话：名字」或「任务已删除」），点一条去任务 / 对话，「执行记录」直接打开那次运行的记录。
 * 列不出来的（私有数字员工、别人的私聊、已删除的对话）按缘由分别计数；失败数旁的提示写「可查看 N / 共 M」。
 * 看不见的私有数字员工合并成「受限」一行。
 * 卡片、KPI 小块、柱图、下拉都照 Solo 设置 → 用量历史的样式。费用为 0（没配单价）时一律写「未计价 / —」。
 * 选了项目时筛选器旁有「×」回到全部项目，项目下拉里每项带项目图标。收到运行结束事件或 `reset` 时重取。
 * 头部右侧写「时区偏移 · 更新于 HH:MM」（按个人资料里的时区，时间是最近一次取数成功的时刻）；
 * 第一次取数前画骨架块（不画 0 值 KPI 和空状态），取数失败给「加载失败 + 重试」，不把失败当成「没有用量」。
 */
import { ArrowDown, ArrowUp, BarChart3, ChevronRight, Lock, RefreshCw, ScrollText, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { qs, teamApi } from '../api';
import { timezoneOffset } from '../autopilots/autopilotData';
import { LoadFailed, Skeleton } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { EmployeeQuotaText } from '../employees/EmployeeQuota';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import { teamPath, useTeamSpaceId } from '../nav';
import { ProjectIcon } from '../projects/pickers';
import { BarChart } from '../usage/BarChart';
import { SelectField } from '@/components/ui/select';
import {
  bucketize,
  dayKeys,
  durationScale,
  FAILURE_CLASS_COLOR,
  failureMix,
  fmtCost,
  fmtDuration,
  fmtTokens,
  HIDDEN_CAUSES,
  MIN_RATE_SAMPLE,
  reasonLabel,
  RESTRICTED,
  sortFailures,
  sumTotals,
  TIME_RANGES,
  totalTokens,
  viewerTz,
  type DailyUsage,
  type EmployeeUsage,
  type FailureClass,
  type FailedRun,
  type FailedRunsPage,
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
  failedRuns: FailedRunsPage;
}

const NO_RUNS: FailedRunsPage = { runs: [], hidden: [] };
const EMPTY: Data = { daily: [], byEmployee: [], failuresDaily: [], failuresByEmployee: [], failedRuns: NO_RUNS };
const REFRESH_EVENTS = new Set(['run:completed', 'run:failed', 'run:cancelled']);

function grainsFor(days: TimeRange): Grain[] {
  if (days <= 7) return ['daily'];
  if (days >= 180) return ['weekly'];
  return ['daily', 'weekly'];
}

function useUsageData(spaceId: string, days: TimeRange, projectId: string) {
  const [data, setData] = useState<Data>(EMPTY);
  const [loading, setLoading] = useState(true);
  // 取过一次数才算「有数据」：之前画骨架；失败了给重试，不当成没有用量
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const load = useCallback(() => {
    const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/usage`;
    const q = qs({ days, project_id: projectId || undefined, tz: viewerTz() });
    const get = <T,>(p: string) => teamApi.get<T[]>(`${base}/${p}${q}`).then((r) => (Array.isArray(r) ? r : []));
    setLoading(true);
    void Promise.all([
      get<DailyUsage>('daily'),
      get<EmployeeUsage>('by-employee'),
      get<FailureDaily>('failures/daily'),
      get<FailureByEmployee>('failures/by-employee'),
      teamApi
        .get<FailedRunsPage>(`${base}/failures/runs${q}`)
        .then((r) => (r && Array.isArray(r.runs) ? { runs: r.runs, hidden: Array.isArray(r.hidden) ? r.hidden : [] } : NO_RUNS))
        // 失败运行明细是附带的列表，取不到只当没有，不拖垮整页
        .catch(() => NO_RUNS),
    ])
      .then(([daily, byEmployee, failuresDaily, failuresByEmployee, failedRuns]) => {
        setData({ daily, byEmployee, failuresDaily, failuresByEmployee, failedRuns });
        setFailed(false);
        setLoaded(true);
        setUpdatedAt(new Date());
      })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, [spaceId, days, projectId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || (REFRESH_EVENTS.has(e.type) && e.space_id === spaceId)) load();
  });
  return { data, loading, loaded, failed, updatedAt, reload: load };
}

function useProjects(spaceId: string) {
  const [projects, setProjects] = useState<{ id: string; title: string; icon: string }[]>([]);
  useEffect(() => {
    teamApi
      .get<{ id: string; title: string; icon: string }[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/projects`)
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

/** 第一次取数前的占位：KPI 四块 + 趋势图 + 排行表（和取到数据后的版面同尺寸，不跳）。 */
function UsageSkeleton() {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} className="flex flex-col gap-3.5">
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
        <Skeleton className="mb-3 h-4 w-32" />
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[74px]" />)}
        </div>
      </div>
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
        <Skeleton className="mb-3 h-4 w-24" />
        <Skeleton className="h-48 w-full" />
      </div>
      <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
        <Skeleton className="h-4 w-28" />
        {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-4 w-full" />)}
      </div>
    </div>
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
  const { data, loading, loaded, failed, updatedAt, reload } = useUsageData(spaceId, days, projectId);

  const setTab = (next: Tab) => setParams(next === 'usage' ? {} : { tab: next }, { replace: true });

  return (
    <TeamPage
      title={t('page.title')}
      actions={
        <>
          {updatedAt && (
            <span className="mr-2 text-12 tabular-nums text-[var(--text-tertiary)]">
              {t('page.timezoneUpdated', {
                tz: timezoneOffset(viewerTz()),
                time: updatedAt.toLocaleTimeString('en-GB', { timeZone: viewerTz(), hour: '2-digit', minute: '2-digit' }),
              })}
            </span>
          )}
          <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('page.refresh')} onClick={reload}
            disabled={loading}>
            <RefreshCw size={14} className={cn(loading && 'animate-spin')} />
          </Button>
        </>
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
                'border-b-2 px-2.5 text-13 text-[var(--text-secondary)]',
                tab === id ? 'border-[var(--text-primary)] font-medium text-[var(--text-primary)]' : 'border-transparent hover:text-[var(--text-primary)]',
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
          <div className="flex items-center gap-1">
            <SelectField
              size="sm"
              className="w-[180px]"
              ariaLabel={t('page.project')}
              value={projectId || ALL_PROJECTS}
              onValueChange={(v) => setProjectId(v === ALL_PROJECTS ? '' : v)}
              options={[{ value: ALL_PROJECTS, label: t('page.allProjects') }, ...projects.map((p) => ({ value: p.id, label: p.title, icon: <ProjectIcon value={p.icon} size={14} /> }))]}
            />
            {projectId && (
              <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('page.clearProject')}
                title={t('page.clearProject')} onClick={() => setProjectId('')}>
                <X size={14} />
              </Button>
            )}
          </div>
        </div>
      </div>
      <div className="mx-auto flex max-w-6xl flex-col gap-3.5 p-6">
        {failed ? (
          <LoadFailed onRetry={reload} />
        ) : !loaded ? (
          <UsageSkeleton />
        ) : tab === 'usage' ? (
          <UsageTab data={data} days={days} filtered={Boolean(projectId)} onShowAll={() => setProjectId('')} />
        ) : (
          <ErrorsTab data={data} days={days} />
        )}
      </div>
    </TeamPage>
  );
}

const metricValue = (m: Metric, u: UsageTotals | undefined) =>
  !u ? 0 : m === 'cost' ? u.cost_usd : m === 'tokens' ? totalTokens(u) : m === 'time' ? u.total_seconds : u.run_count;
/** 默认指标的先后：Tokens（照 Multica）→ 费用 → 时长 → 运行 */
const METRIC_ORDER: Metric[] = ['tokens', 'cost', 'time', 'runs'];
/** 「运行」趋势按结果堆叠：成功 / 失败 / 已停止 */
const RUN_SERIES = [
  { id: 'completed', color: 'var(--usage-model-1)' },
  { id: 'failed', color: 'var(--error-fg)' },
  { id: 'cancelled', color: 'var(--text-tertiary)' },
] as const;
const runParts = (u: UsageTotals | undefined) =>
  !u ? [0, 0, 0] : [Math.max(0, u.run_count - u.failed_count - u.cancelled_count), u.failed_count, u.cancelled_count];

function UsageTab({ data, days, filtered, onShowAll }: {
  data: Data;
  days: TimeRange;
  /** 筛了单个项目：空状态说「这个项目没有运行」，给回到全部项目的按钮 */
  filtered: boolean;
  onShowAll: () => void;
}) {
  const { t } = useTranslation('teamUsage');
  const grains = grainsFor(days);
  const [grain, setGrain] = useState<Grain>(grains[0]);
  const [picked, setPicked] = useState<Metric | null>(null);
  const activeGrain = grains.includes(grain) ? grain : grains[0];
  const totals = useMemo(() => sumTotals(data.daily), [data.daily]);
  const keys = useMemo(() => dayKeys(days), [days]);
  const byDate = useMemo(() => new Map(data.daily.map((d) => [d.date, d])), [data.daily]);

  if (data.daily.length === 0 && data.byEmployee.length === 0) {
    return (
      <div className="flex flex-col items-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] py-12 text-center">
        <BarChart3 size={22} className="text-[var(--text-tertiary)]" />
        <p className="mt-3 text-13 font-medium">{t(filtered ? 'empty.projectTitle' : 'empty.title')}</p>
        <p className="mt-1 max-w-md text-12 text-[var(--text-tertiary)]">{t(filtered ? 'empty.projectBody' : 'empty.body')}</p>
        {filtered && (
          <Button size="sm" variant="secondary" className="mt-4" onClick={onShowAll}>{t('empty.showAll')}</Button>
        )}
      </div>
    );
  }

  // 费用是 0：用到的模型没配单价（照 Multica 按 0 计）。KPI 有 tokens 时写「未计价」并说明原因、没有就「—」，
  // 表格一律「—」，不出现 $0.00（筛到单个项目时也一样）。趋势默认看 Tokens（照 Multica）。
  const unpriced = totals.cost_usd === 0;
  const hasTokens = totalTokens(totals) > 0;
  // 没手动选过就看所选时间内第一个有数据的指标（Tokens 优先，照 Multica），不让图只剩一排灰短横
  const metric: Metric = picked ?? METRIC_ORDER.find((m) => metricValue(m, totals) > 0) ?? 'tokens';
  const format = (m: Metric, v: number) =>
    m === 'cost' ? (v > 0 ? fmtCost(v) : '—') : m === 'tokens' ? fmtTokens(v) : m === 'time' ? fmtDuration(t, v) : String(v);
  const buckets = bucketize(keys, (k) => metricValue(metric, byDate.get(k)), activeGrain,
    metric === 'runs' ? (k) => runParts(byDate.get(k)) : undefined);
  // 时长的刻度按秒 / 分钟 / 小时取整档，不出现「<1 分钟」
  const time = metric === 'time' ? durationScale(Math.max(0, ...buckets.map((b) => b.value))) : null;

  return (
    <>
      <Card title={t('kpi.title')} subtitle={t('range.days', { count: days })}>
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Kpi label={t('kpi.cost', { count: days })}
            value={!unpriced ? fmtCost(totals.cost_usd) : hasTokens ? t('kpi.unpriced') : '—'}
            muted={unpriced} hint={unpriced && hasTokens ? t('kpi.unpricedHint') : undefined} />
          <Kpi label={t('kpi.tokens', { count: days })} value={hasTokens ? fmtTokens(totalTokens(totals)) : '—'}
            hint={hasTokens ? t('kpi.tokensHint', { input: fmtTokens(totals.input_tokens), output: fmtTokens(totals.output_tokens) }) : undefined} />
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
          buckets={buckets}
          format={(v) => format(metric, v)}
          scale={time ?? undefined}
          tickFormat={time ? (v) => t(`duration.tick.${time.unit}`, { n: v / time.per }) : undefined}
          series={metric === 'runs' ? RUN_SERIES.map((s) => ({ label: t(`trend.series.${s.id}`), color: s.color })) : undefined}
          emptyText={t(`trend.empty.${metric}`)}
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
const NUM_TH = 'whitespace-nowrap border-b border-[var(--border-default)] pb-2 pl-3 text-right text-12 font-medium';
const NUM_TD = 'whitespace-nowrap border-b border-[var(--border-default)] py-2 pl-3 text-right text-13 tabular-nums';
/** 卡片内容区窄于这个宽度时：数字列收到 72px、名字列最少 120px，全是「—」的费用列不显示 */
const NARROW_TABLE_PX = 640;

/** 元素当前宽度（跟着尺寸变）；量不到时当作很宽。 */
function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width || Number.POSITIVE_INFINITY));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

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
 * table-fixed，名字列吃剩余宽度并截断，五个数字列各 88px、不换行、右对齐；卡片窄于 640px 时数字列收到 72px，
 * 费用全是「—」（没配单价）就不显示费用列，保证「失败」列在卡片里。
 * 名字下的占比条按当前排序指标画，样式同 Solo「按 Agent / harness」。能看到的数字员工整行点进详情。
 */
function Leaderboard({ rows, unpriced }: { rows: EmployeeUsage[]; unpriced: boolean }) {
  const { t } = useTranslation('teamUsage');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [box, width] = useWidth<HTMLDivElement>();
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'tokens', desc: true });
  const sorted = useMemo(() => {
    const value = SORT_VALUE[sort.key];
    return [...rows].sort((a, b) => (sort.desc ? value(b) - value(a) : value(a) - value(b)));
  }, [rows, sort]);
  if (rows.length === 0) return <p className="text-12 text-[var(--text-tertiary)]">{t('leaderboard.empty')}</p>;
  const total = rows.reduce((s, r) => s + SORT_VALUE[sort.key](r), 0);
  const narrow = width < NARROW_TABLE_PX;
  const showCost = !(narrow && unpriced);
  const numWidth = narrow ? 'w-[72px]' : 'w-[88px]';
  const keys: SortKey[] = showCost ? ['cost', 'tokens', 'time', 'runs', 'failed'] : ['tokens', 'time', 'runs', 'failed'];

  const header = (key: SortKey) => {
    const active = sort.key === key;
    return (
      <th key={key} className={cn(NUM_TH, numWidth, active ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}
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
    <div ref={box} className="overflow-x-auto">
      <table className="w-full table-fixed border-collapse" style={{ minWidth: (narrow ? 120 + 72 * keys.length : 160 + 88 * keys.length) }}>
        <thead>
          <tr>
            <th className="border-b border-[var(--border-default)] pb-2 text-left text-12 font-medium text-[var(--text-secondary)]">
              {t('leaderboard.employee')}
            </th>
            {keys.map(header)}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => {
            const share = total > 0 ? SORT_VALUE[sort.key](r) / total : 0;
            const open = r.employee_id === RESTRICTED || !r.name
              ? undefined
              : () => navigate(teamPath(spaceId, `employees/${encodeURIComponent(r.employee_id)}`));
            return (
              <tr key={r.employee_id} onClick={open} title={open ? t('leaderboard.openEmployee') : undefined}
                tabIndex={open ? 0 : undefined} onKeyDown={open ? (ev) => ev.key === 'Enter' && open() : undefined}
                className={cn(open && 'cursor-pointer outline-none hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]')}>
                <td className="border-b border-[var(--border-default)] py-2 text-13">
                  <EmployeeName id={r.employee_id} name={r.name} avatar={r.avatar} archived={r.archived} />
                  {/* 本窗口的 Beatrice 5 小时额度（第 25 项）；受限 / 已删除的行没有 */}
                  {r.employee_id !== RESTRICTED && r.name && (
                    <div className="ml-8 mt-0.5 truncate text-12 text-[var(--text-secondary)]" data-testid="leaderboard-quota">
                      {t('leaderboard.quota')} <EmployeeQuotaText employeeId={r.employee_id} />
                    </div>
                  )}
                  {/* 占比为 0 不画空灰条（看着像骨架屏占位） */}
                  {share > 0 && (
                    <div className="ml-8 mt-1 h-1 max-w-[240px] overflow-hidden rounded-[2px] bg-[var(--surface-chip)]">
                      <div className="h-1 rounded-[2px] bg-[var(--usage-model-1)]" style={{ width: `${share * 100}%` }} />
                    </div>
                  )}
                </td>
                {showCost && (
                  <td className={NUM_TD} title={unpriced ? t('kpi.unpricedHint') : undefined}>
                    {unpriced ? <span className="text-[var(--text-tertiary)]">—</span> : fmtCost(r.cost_usd)}
                  </td>
                )}
                <td className={NUM_TD}>{totalTokens(r) > 0 ? fmtTokens(totalTokens(r)) : <Dash />}</td>
                <td className={NUM_TD}>{r.total_seconds > 0 ? fmtDuration(t, r.total_seconds) : <Dash />}</td>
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

const Dash = () => <span className="text-[var(--text-tertiary)]">—</span>;

/** 错误页签点开的那一组：某个原因，或某个数字员工 */
type Drill = { kind: 'reason'; key: string } | { kind: 'employee'; key: string; name: string };
const inDrill = (d: Drill) => (r: { reason: string; employee_id: string }) =>
  d.kind === 'reason' ? r.reason === d.key : r.employee_id === d.key;

function ErrorsTab({ data, days }: { data: Data; days: TimeRange }) {
  const { t } = useTranslation('teamUsage');
  const grains = grainsFor(days);
  const [grain, setGrain] = useState<Grain>(grains[0]);
  const [drill, setDrill] = useState<Drill | null>(null);
  const [offenderSort, setOffenderSort] = useState<'failed' | 'rate'>('failed');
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
  const offenders = useMemo(() => sortFailures(byEmployee, offenderSort), [byEmployee, offenderSort]);
  const mix = useMemo(() => failureMix(byReason), [byReason]);

  // 换了时间范围 / 项目后，点开的那组没了就收起
  const drillCount = !drill ? 0 : drill.kind === 'reason'
    ? (byReason.find(([r]) => r === drill.key)?.[1] ?? 0)
    : (byEmployee.find(([id]) => id === drill.key)?.[1].failed ?? 0);
  useEffect(() => {
    if (drill && drillCount === 0) setDrill(null);
  }, [drill, drillCount]);
  const pick = (next: Drill) => setDrill(drill?.kind === next.kind && drill.key === next.key ? null : next);
  /** 失败数旁的提示：列不全时写「可查看 N / 共 M」 */
  const countTitle = (group: Drill, total: number) => {
    const shown = data.failedRuns.runs.filter(inDrill(group)).length;
    return shown < total ? t('errors.visibleOf', { shown, total }) : undefined;
  };
  const rowProps = (next: Drill, label: string) => {
    const selected = drill?.kind === next.kind && drill.key === next.key;
    return {
      onClick: () => pick(next),
      onKeyDown: (ev: KeyboardEvent) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), pick(next)),
      tabIndex: 0,
      'aria-expanded': selected,
      'aria-label': `${label} · ${t('errors.showRuns')}`,
      title: t('errors.showRuns'),
      className: cn(
        'cursor-pointer outline-none hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]',
        selected && 'bg-[var(--surface-hover)]',
      ),
    };
  };

  const rate = total ? `${((failed / total) * 100).toFixed(1)}%` : '—';
  const th = 'whitespace-nowrap border-b border-[var(--border-default)] pb-2 text-12 font-medium text-[var(--text-secondary)]';
  const td = 'border-b border-[var(--border-default)] py-2 text-13';
  const chevron = (open: boolean) => (
    <ChevronRight size={13} aria-hidden className={cn('shrink-0 text-[var(--text-tertiary)] transition-transform', open && 'rotate-90')} />
  );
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
        <BarChart ariaLabel={t('errors.trend')} tone="error" format={String} integer emptyText={t('errors.none')}
          buckets={bucketize(keys, (k) => byDate.get(k) ?? 0, activeGrain)} />
      </Card>
      {failed > 0 && !drill && <p className="-mb-1.5 text-12 text-[var(--text-tertiary)]">{t('errors.pickHint')}</p>}
      <div className="grid gap-3.5 lg:grid-cols-2">
        <Card title={t('errors.byReason')}>
          {mix.length > 0 && <FailureMix mix={mix} failed={failed} />}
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
                {byReason.map(([reason, n]) => {
                  const label = reasonLabel(t, reason);
                  const props = rowProps({ kind: 'reason', key: reason }, label);
                  return (
                    <tr key={reason} {...props}>
                      <td className={td}>
                        <span className="flex min-w-0 items-center gap-1.5">
                          {chevron(props['aria-expanded'])}
                          <span className="truncate" title={reason}>{label}</span>
                        </span>
                      </td>
                      <td className={cn(td, 'pl-3 text-right tabular-nums text-[var(--error-fg)]')}>
                        <span title={countTitle({ kind: 'reason', key: reason }, n)}>{n}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
        <Card
          title={t('errors.byEmployee')}
          actions={byEmployee.length > 0 && (
            <SegmentedControl aria-label={t('errors.sortLabel')} value={offenderSort} onValueChange={setOffenderSort}
              height={26} optionHeight={22}
              options={[{ value: 'failed', label: t('errors.sortFailed') }, { value: 'rate', label: t('errors.sortRate') }]} />
          )}
        >
          {byEmployee.length === 0 ? (
            <p className="text-12 text-[var(--text-tertiary)]">{t('errors.none')}</p>
          ) : (
            <table className="w-full table-fixed border-collapse">
              <thead>
                <tr>
                  <th className={cn(th, 'text-left')}>{t('leaderboard.employee')}</th>
                  <th className={cn(th, 'w-[56px] pl-3 text-right')}>{t('errors.colFailed')}</th>
                  <th className={cn(th, 'w-[56px] pl-3 text-right')} title={t('errors.colRunsHint')}>{t('errors.colRuns')}</th>
                  <th className={cn(th, 'w-[64px] pl-3 text-right', offenderSort === 'rate' && 'text-[var(--text-primary)]')}>{t('errors.rate')}</th>
                </tr>
              </thead>
              <tbody>
                {offenders.map(([id, e]) => {
                  const top = [...e.reasons.entries()].sort((a, b) => b[1] - a[1])[0];
                  const name = id === RESTRICTED ? t('leaderboard.restricted') : e.name || t('leaderboard.deleted');
                  const props = rowProps({ kind: 'employee', key: id, name }, name);
                  return (
                    <tr key={id} {...props}>
                      <td className={td}>
                        <span className="flex min-w-0 items-center gap-1.5">
                          {chevron(props['aria-expanded'])}
                          <EmployeeName id={id} name={e.name} avatar={avatarOf.get(id) ?? ''} />
                        </span>
                        {top && <div className="ml-[52px] truncate text-12 text-[var(--text-tertiary)]">{reasonLabel(t, top[0])}</div>}
                      </td>
                      <td className={cn(td, 'pl-3 text-right tabular-nums font-medium text-[var(--error-fg)]')}>
                        <span title={countTitle({ kind: 'employee', key: id, name }, e.failed)}>{e.failed}</span>
                      </td>
                      <td className={cn(td, 'pl-3 text-right tabular-nums')}>{e.total}</td>
                      {/* 样本不足 10 次的失败率灰着写，按失败率排时沉在后面 */}
                      <td className={cn(td, 'pl-3 text-right tabular-nums', e.total < MIN_RATE_SAMPLE && 'text-[var(--text-tertiary)]')}
                        title={e.total < MIN_RATE_SAMPLE ? t('errors.smallSample', { count: MIN_RATE_SAMPLE }) : undefined}>
                        {e.total ? `${((e.failed / e.total) * 100).toFixed(0)}%` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>
      {drill && (
        <FailedRuns
          title={t('errors.runsTitle', { filter: drill.kind === 'reason' ? reasonLabel(t, drill.key) : drill.name })}
          runs={data.failedRuns.runs.filter(inDrill(drill))}
          hidden={data.failedRuns.hidden.filter(inDrill(drill))}
          onClose={() => setDrill(null)}
        />
      )}
    </>
  );
}

/** 失败构成（照 Multica errors-tab ClassComposition）：一条按分类堆满 100% 的红色深浅条 + 图例，分类按次数从多到少 */
function FailureMix({ mix, failed }: { mix: [FailureClass, number][]; failed: number }) {
  const { t } = useTranslation('teamUsage');
  return (
    <div className="mb-3 flex flex-col gap-2">
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]" aria-hidden>
        {mix.map(([c, n]) => (
          <div key={c} className="h-full" style={{ width: `${(n / failed) * 100}%`, backgroundColor: FAILURE_CLASS_COLOR[c] }} />
        ))}
      </div>
      <ul aria-label={t('errors.mix')} className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {mix.map(([c, n]) => (
          <li key={c} className="flex items-center gap-1.5 text-12">
            <span aria-hidden className="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: FAILURE_CLASS_COLOR[c] }} />
            <span>{t(`errors.class.${c}`)}</span>
            <span className="tabular-nums text-[var(--text-tertiary)]">{n}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 点开的那组失败运行：任务编号 + 标题（不在任务上的写「对话：名字」或「任务已删除」）、数字员工、时间、原因；
 * 整行点去任务页 / 那段对话，「执行记录」直接打开那次运行的记录（复用任务详情的执行记录弹窗）。
 * 打开或换了一组时滚到这张卡片。列不出来的按缘由分别写个数（私有数字员工、别人的私聊、已删除的对话、超出上限）。
 */
function FailedRuns({ title, runs, hidden, onClose }: {
  title: string;
  runs: FailedRun[];
  /** 这一组里没列出的，按缘由计数 */
  hidden: FailedRunsPage['hidden'];
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation('teamUsage');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const section = useRef<HTMLElement>(null);
  const [transcript, setTranscript] = useState<FailedRun | null>(null);
  useEffect(() => {
    section.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [title]);
  const parts = HIDDEN_CAUSES.map((cause) => {
    const count = hidden.filter((h) => h.cause === cause).reduce((sum, h) => sum + h.run_count, 0);
    return count > 0 ? t(`errors.hidden.${cause}`, { count }) : null;
  }).filter((p): p is string => p !== null);
  const when = (r: FailedRun) => {
    const d = new Date(r.completed_at ?? r.created_at);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const target = (r: FailedRun) =>
    r.issue_id && !r.issue_deleted
      ? teamPath(spaceId, `issues/${encodeURIComponent(r.issue_id)}`)
      : r.chat_id
        ? teamPath(spaceId, `chat?session=${encodeURIComponent(r.chat_id)}&employee=${encodeURIComponent(r.employee_id)}`)
        : null;
  const label = (r: FailedRun) =>
    r.issue_title ??
    (r.issue_deleted
      ? t('errors.issueDeleted')
      : r.chat_id
        ? t('errors.chat', { title: r.chat_title || t('errors.untitledChat') })
        : t('errors.noIssue'));
  return (
    <section ref={section} aria-label={title}
      className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-14 font-medium text-[var(--text-primary)]">{title}</h2>
        <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('errors.closeRuns')} title={t('errors.closeRuns')}
          onClick={onClose}>
          <X size={14} />
        </Button>
      </div>
      {runs.length === 0 ? (
        <p className="text-12 text-[var(--text-tertiary)]">
          {parts.length ? t('errors.runsEmpty', { parts: parts.join(t('errors.hiddenJoin')) }) : t('errors.none')}
        </p>
      ) : (
        <ul className="flex flex-col">
          {runs.map((r) => {
            const to = target(r);
            const text = label(r);
            return (
              <li key={r.id} data-run-id={r.id}
                className="flex items-center gap-3 border-b border-[var(--border-default)] py-2 text-13 last:border-0">
                <button type="button" disabled={!to} onClick={() => to && navigate(to)} title={to ? t(r.issue_title ? 'errors.openRun' : 'errors.openChat') : undefined}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left enabled:hover:underline">
                  {r.issue_identifier && (
                    <span className="shrink-0 font-mono text-12 text-[var(--text-secondary)]">{r.issue_identifier}</span>
                  )}
                  <span className={cn('min-w-0 truncate', !r.issue_title && 'text-[var(--text-secondary)]')} title={text}>{text}</span>
                </button>
                <span className="hidden max-w-[160px] shrink-0 truncate text-12 text-[var(--text-secondary)] sm:block" title={r.employee_name}>
                  {r.employee_name}
                </span>
                <span className="max-w-[180px] shrink-0 truncate text-12 text-[var(--error-fg)]" title={r.error ?? r.reason}>
                  {reasonLabel(t, r.reason)}
                </span>
                <span className="w-[92px] shrink-0 text-right text-12 tabular-nums text-[var(--text-tertiary)]">{when(r)}</span>
                <Button size="xs" variant="secondary" tone="quiet" onClick={() => setTranscript(r)}>
                  <ScrollText size={13} className="mr-1" />
                  {t('errors.transcript')}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {runs.length > 0 && parts.length > 0 && (
        <p className="mt-2 text-12 text-[var(--text-tertiary)]">{t('errors.runsHidden', { parts: parts.join(t('errors.hiddenJoin')) })}</p>
      )}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </section>
  );
}
