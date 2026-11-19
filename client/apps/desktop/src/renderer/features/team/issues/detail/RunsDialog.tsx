/**
 * 「运行记录」弹窗（照 Multica issue-runs-dialog，统计口径换成 token）：执行日志头部的「N 次运行 · token」和迷你 token 柱点开。
 * 上面五项合计（Token / 已花费 / 数字员工工作 / 经过时间 / 运行次数），中间「按次」「累计」两个视图
 * （按次：每次运行一根 token 柱，点柱打开执行记录；累计：任务 token 随时间的阶梯线，点名用得最多的一次），
 * 再下面按员工 / 模型的 token 占比，最后是按日分组的每次运行（状态、触发、时间、用时、费用、模型、tokens、查看记录）。
 * 费用是 Server 按模型价目表估算的；没配单价的模型按 0 计，在底部说明。
 *
 * 任务执行日志和目标右栏都用它；目标传 `budget`，「累计」多一条额度上限虚线。
 *
 *   <RunsDialog open={open} runs={runs} unpriced={models} onClose={close} onTranscript={setTranscript} />
 */
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, Ban, Check, Clock, ScrollText, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { STATE } from '../../stateColors';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { TeamTip } from '../../components/TeamTip';
import { teamPath } from '../../nav';
import { fmtCost, fmtTokens, viewerTz } from '../../usage/model';
import { isActiveRun, type TeamRun } from '../types';
import { barSummary } from './RunCostBars';
import { barRatio, buildRunTimeline, type RunTimeline, type TimelineRun, type TokenShare } from './runTimeline';
import { shortModel, useNow } from './runTime';

type View = 'runs' | 'cumulative';

const dayKey = (ms: number) => new Date(ms).toLocaleDateString('en-CA', { timeZone: viewerTz() });

function StatusIcon({ r }: { r: TimelineRun }) {
  const cls = 'h-3.5 w-3.5 shrink-0';
  if (r.active) return r.run.status === 'running' ? <Spinner size={14} className={STATE.orange.icon} aria-hidden /> : <Clock className={cn(cls, STATE.gray.icon)} aria-hidden />;
  if (r.run.status === 'completed') return <Check className={cn(cls, STATE.green.icon)} aria-hidden />;
  if (r.run.status === 'failed') return <AlertCircle className={cn(cls, STATE.red.icon)} aria-hidden />;
  return <Ban className={cn(cls, 'text-[var(--text-tertiary)]')} aria-hidden />;
}

function barTone(r: TimelineRun): string {
  if (r.active) return cn('animate-pulse opacity-70', STATE.orange.dot);
  if (r.run.status === 'failed') return 'bg-[var(--error-fg)] opacity-80';
  if (r.run.status === 'cancelled') return 'bg-[var(--text-disabled)] opacity-60';
  return r.priced ? 'bg-[var(--usage-model-1)] opacity-80' : 'border border-dashed border-[var(--text-disabled)]';
}

function PerRunChart({ timeline, onPick }: { timeline: RunTimeline; onPick: (run: TeamRun) => void }) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  return (
    <div className="overflow-x-auto" data-view-panel="runs">
      <div className="flex h-28 items-end gap-0.5" style={{ minWidth: timeline.runs.length * 10 }}>
        {timeline.runs.map((r) => (
          <TeamTip key={r.run.id} text={barSummary(r, t, tc)}>
            <button
              type="button"
              data-bar-status={r.run.status}
              aria-label={`${barSummary(r, t, tc)} · ${t('transcript')}`}
              className={cn('min-w-[6px] flex-1 rounded-[2px] hover:opacity-100', barTone(r))}
              style={{ height: `${Math.max(4, barRatio(r, timeline.maxRunTokens) * 100)}%` }}
              onClick={() => onPick(r.run)}
            />
          </TeamTip>
        ))}
      </div>
    </div>
  );
}

const W = 600;
const H = 140;
const PAD = 6;

function CumulativeChart({ timeline, budget }: { timeline: RunTimeline; budget?: number | null }) {
  const { t, i18n } = useTranslation('teamRuns');
  const pts = timeline.cumulative;
  if (pts.length === 0) return <p className="py-6 text-center text-xs text-[var(--text-tertiary)]" data-view-panel="cumulative">{t('noUsage')}</p>;
  const t0 = timeline.runs[0].startMs;
  const t1 = Math.max(t0 + 1, pts[pts.length - 1].t);
  const x = (ms: number) => PAD + ((ms - t0) / (t1 - t0)) * (W - PAD * 2);
  // 有额度上限时纵轴顶到上限再留一点，虚线不贴边
  const top = budget ? Math.max(timeline.tokens.total, budget) * 1.05 : timeline.tokens.total || 1;
  const y = (c: number) => H - PAD - (c / top) * (H - PAD * 2);
  // 阶梯线：每次运行结束时 token 跳一格
  const d = pts.reduce((acc, p, i) => `${acc}${i === 0 ? `M${x(t0)},${y(0)}` : ''}L${x(p.t)},${y(pts[i - 1]?.tokens ?? 0)}L${x(p.t)},${y(p.tokens)}`, '');
  const when = (ms: number) => new Date(ms).toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <div data-view-panel="cumulative">
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-36 w-full" role="img" aria-label={t('chartAria')} preserveAspectRatio="none">
          {budget ? (
            <line x1={PAD} x2={W - PAD} y1={y(budget)} y2={y(budget)} stroke="var(--quota-bar-warn)" strokeWidth={1.5} strokeDasharray="6 4" vectorEffect="non-scaling-stroke" data-budget-line />
          ) : null}
          <path d={d} fill="none" stroke="var(--usage-model-1)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
          {pts.map((p) => (
            <circle key={p.t + ':' + p.tokens} cx={x(p.t)} cy={y(p.tokens)} r={3} fill="var(--usage-model-1)">
              <title>{`${when(p.t)} · ${t('tooltipTotal', { tokens: fmtTokens(p.tokens) })}`}</title>
            </circle>
          ))}
        </svg>
        {budget ? (
          <span className="absolute right-1 text-[11px] text-[var(--quota-bar-warn)]" style={{ top: `calc(${(y(budget) / H) * 100}% - 16px)` }}>
            {t('budgetLimit', { tokens: fmtTokens(budget) })}
          </span>
        ) : null}
      </div>
      <p className="mt-1 flex justify-between text-[11px] text-[var(--text-tertiary)]">
        <span>{when(t0)}</span>
        <span>{t('legendCumulative')}</span>
        <span>{when(t1)}</span>
      </p>
      {timeline.peak && (
        <p className="mt-1 text-xs text-[var(--text-secondary)]" data-peak>
          {t('peak', {
            name: timeline.peak.run.employee_name,
            tokens: fmtTokens(timeline.peak.tokens),
            percent: Math.round((timeline.peak.tokens / (timeline.tokens.total || 1)) * 100),
          })}
        </p>
      )}
    </div>
  );
}

function Shares({ title, rows, total, format = (k) => k }: { title: string; rows: TokenShare[]; total: number; format?: (key: string) => string }) {
  if (rows.length === 0 || total <= 0) return null;
  return (
    <div className="min-w-0 flex-1">
      <p className="mb-1 text-[11px] text-[var(--text-tertiary)]">{title}</p>
      <ul className="space-y-1">
        {rows.slice(0, 5).map((r) => (
          <li key={r.key} className="text-xs">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{format(r.key)}</span>
              <span className="shrink-0 tabular-nums">{fmtTokens(r.tokens)}</span>
            </div>
            <div className="mt-0.5 h-1 rounded bg-[var(--surface-hover)]">
              <div className="h-1 rounded bg-[var(--usage-model-1)]" style={{ width: `${(r.tokens / total) * 100}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RunsDialog({
  open,
  runs,
  unpriced,
  budget,
  scope,
  onClose,
  onTranscript,
}: {
  open: boolean;
  runs: TeamRun[];
  /** 没配单价的模型（按 0 计费），底部说明 */
  unpriced: string[];
  /** 目标的额度上限：「累计」里画一条虚线，Token 合计下写上限 */
  budget?: number | null;
  scope?: {
    includeChildren: boolean;
    onChange: (includeChildren: boolean) => void;
    loading: boolean;
    retry?: () => void;
  };
  onClose: () => void;
  onTranscript: (run: TeamRun) => void;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const [view, setView] = useState<View>('runs');
  const now = useNow(open && runs.some(isActiveRun));
  const timeline = useMemo(() => buildRunTimeline(runs, now), [runs, now]);

  const today = dayKey(now);
  const yesterday = dayKey(now - 86_400_000);
  const dayLabel = (key: string, ms: number) =>
    key === today ? t('dayToday') : key === yesterday ? t('dayYesterday') : new Date(ms).toLocaleDateString(i18n.language, { month: 'long', day: 'numeric' });
  const groups = useMemo(() => {
    const out: { key: string; ms: number; rows: TimelineRun[] }[] = [];
    for (const r of [...timeline.runs].reverse()) {
      const key = dayKey(r.startMs);
      const g = out.at(-1);
      if (g?.key === key) g.rows.push(r);
      else out.push({ key, ms: r.startMs, rows: [r] });
    }
    return out;
  }, [timeline.runs]);

  const counts = [
    timeline.failedCount > 0 && t('countFailed', { count: timeline.failedCount }),
    timeline.cancelledCount > 0 && t('countCancelled', { count: timeline.cancelledCount }),
    timeline.activeCount > 0 && t('countActive', { count: timeline.activeCount }),
  ].filter(Boolean);
  const tok = timeline.tokens;
  const stats: { id: string; label: string; value: string; hint?: string }[] = [
    {
      id: 'tokens',
      label: t('statTokens'),
      value: tok.total > 0 ? fmtTokens(tok.total) : '—',
      hint: budget ? t('budgetLimit', { tokens: fmtTokens(budget) }) : tok.total > 0 ? t('tokensBreakdown', { input: fmtTokens(tok.input), output: fmtTokens(tok.output), cached: fmtTokens(tok.cacheRead + tok.cacheWrite) }) : undefined,
    },
    { id: 'spent', label: t('statSpent'), value: timeline.pricedCount > 0 ? fmtCost(timeline.totalCost) : '—' },
    { id: 'agent', label: t('statAgentTime'), value: timeline.agentMs > 0 ? formatSessionDuration(timeline.agentMs, tc) : '—' },
    { id: 'elapsed', label: t('statElapsed'), value: timeline.elapsedMs > 0 ? formatSessionDuration(timeline.elapsedMs, tc) : '—' },
    { id: 'runs', label: t('statRuns'), value: String(timeline.runs.length), hint: counts.join(' · ') || undefined },
  ];
  const toggle = 'h-6 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] aria-pressed:bg-[var(--surface-hover)] aria-pressed:text-[var(--text-primary)]';

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[85vh] w-[760px] max-w-[calc(100vw-32px)] flex-col gap-3 overflow-y-auto p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div className="flex items-center gap-2">
            <Dialog.Title className="text-sm font-medium">{t('timelineTitle')}</Dialog.Title>
            <span className="flex-1" />
            {scope && (
              <label className="flex min-h-7 cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                <input type="checkbox" checked={scope.includeChildren} onChange={(event) => scope.onChange(event.currentTarget.checked)} />
                {t('includeChildren')}
              </label>
            )}
            <Dialog.Close aria-label={t('close')} className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          {scope?.loading && <div aria-busy="true" className="flex justify-center"><Spinner size={16} /></div>}
          {scope?.retry && (
            <button type="button" className="self-start text-xs text-[var(--error-fg)] underline" onClick={scope.retry}>
              {t('scopeRetry')}
            </button>
          )}
          {!scope?.loading && !scope?.retry && <dl className="grid grid-cols-5 gap-3" data-run-stats>
            {stats.map((s) => (
              <div key={s.id} className="min-w-0" title={s.hint} data-stat={s.id}>
                <dt className="truncate text-[11px] text-[var(--text-tertiary)]">{s.label}</dt>
                <dd className="truncate text-sm font-medium tabular-nums">{s.value}</dd>
                {s.hint && <p className="truncate text-[11px] text-[var(--text-tertiary)]">{s.hint}</p>}
              </div>
            ))}
          </dl>}
          {timeline.runs.length > 0 && (
            <>
              <div className="flex items-center gap-1" role="group" aria-label={t('viewLabel')}>
                <button type="button" aria-pressed={view === 'runs'} className={toggle} onClick={() => setView('runs')}>
                  {t('viewRuns')}
                </button>
                <button type="button" aria-pressed={view === 'cumulative'} className={toggle} onClick={() => setView('cumulative')}>
                  {t('viewCumulative')}
                </button>
              </div>
              {view === 'runs' ? <PerRunChart timeline={timeline} onPick={onTranscript} /> : <CumulativeChart timeline={timeline} budget={budget} />}
              <div className="flex gap-6">
                <Shares title={t('byEmployee')} rows={timeline.tokensByEmployee} total={timeline.tokens.total} />
                <Shares title={t('byModel')} rows={timeline.tokensByModel} total={timeline.tokens.total} format={shortModel} />
              </div>
            </>
          )}
          <ol className="flex flex-col gap-2" aria-label={t('runList')}>
            {groups.map((g) => (
              <li key={g.key}>
                <p className="mb-0.5 text-[11px] font-medium text-[var(--text-tertiary)]">{dayLabel(g.key, g.ms)}</p>
                <ul>
                  {g.rows.map((r) => (
                    <li key={r.run.id} className="group flex items-center gap-2 py-1 text-xs" data-timeline-run={r.run.id}>
                      <ActorAvatar name={r.run.employee_name} type="employee" id={r.run.employee_id} hoverCard />
                      <span className="min-w-0 flex-1 truncate">
                        <span className="font-medium">{r.run.employee_name}</span>
                        <span className="text-[var(--text-secondary)]">
                          {' · '}
                          {t(`trigger.${r.run.trigger_source}`, { defaultValue: r.run.trigger_source })}
                        </span>
                        {r.run.source_issue && (
                          <Link className="ml-1 text-[var(--text-secondary)] hover:underline"
                            to={teamPath(r.run.space_id, `issues/${encodeURIComponent(r.run.source_issue.id)}`)}
                            title={r.run.source_issue.title}>
                            {r.run.source_issue.identifier}
                          </Link>
                        )}
                        <span className="text-[var(--text-tertiary)]">
                          {' · '}
                          {new Date(r.startMs).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' })}
                          {r.workedMs != null && ` · ${formatSessionDuration(r.workedMs, tc)}`}
                          {r.priced && r.cost > 0 && ` · ${fmtCost(r.cost)}`}
                          {r.run.model && ` · ${shortModel(r.run.model)}`}
                        </span>
                      </span>
                      <StatusIcon r={r} />
                      <span className="w-14 shrink-0 text-right tabular-nums">{r.priced ? fmtTokens(r.tokens) : '—'}</span>
                      <TeamTip text={t('transcript')}>
                        <button
                          type="button"
                          aria-label={`${t('transcript')} · ${r.run.employee_name}`}
                          className="shrink-0 rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                          onClick={() => onTranscript(r.run)}
                        >
                          <ScrollText className="h-3.5 w-3.5" />
                        </button>
                      </TeamTip>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
          {unpriced.length > 0 && (
            <p className="text-[11px] text-[var(--text-tertiary)]">{t('noteUnmapped', { models: unpriced.join(', ') })}</p>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
