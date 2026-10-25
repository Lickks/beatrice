/**
 * 任务详情侧栏的「用量」区：累计费用 / tokens / 时长，展开看每次运行的费用与累计（照 Multica 执行记录里的
 * 每次运行用量 + 累计图）。运行结束（`run:completed|failed|cancelled`）时重取。
 *
 *   <IssueUsageSection issueId={issue.id} />
 */
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { fmtCost, fmtDuration, fmtTokens, totalTokens, type IssueUsage } from './model';

const ENDED = new Set(['run:completed', 'run:failed', 'run:cancelled']);

export function IssueUsageSection({ issueId }: { issueId: string }) {
  const { t, i18n } = useTranslation('teamUsage');
  const [usage, setUsage] = useState<IssueUsage | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    teamApi
      .get<IssueUsage>(`/team/v1/issues/${encodeURIComponent(issueId)}/usage`)
      .then(setUsage)
      .catch(() => setUsage(null));
  }, [issueId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || (ENDED.has(e.type) && (e.payload as { issue_id?: string } | undefined)?.issue_id === issueId)) load();
  });

  if (!usage || usage.totals.all_run_count === 0) return null;
  const { totals } = usage;
  const ended = usage.runs.filter((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
  const max = Math.max(0, ...ended.map((r) => r.cost_usd));
  let running = 0;
  // 没配单价的模型：费用按 0 计，说明放在金额的悬停提示里
  const unpriced = usage.unpriced_models.length ? t('issue.unpriced', { models: usage.unpriced_models.join(', ') }) : undefined;

  return (
    <section className="border-t border-[var(--border-default)] px-4 py-3" aria-label={t('issue.title')}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="mb-1 flex w-full items-center gap-1 text-xs font-medium text-[var(--text-secondary)]">
        {t('issue.title')}
        <ChevronRight className={cn('h-3 w-3 transition-transform', open && 'rotate-90')} />
        <span
          className={cn('ml-auto font-normal tabular-nums text-[var(--text-primary)]', unpriced && 'cursor-help underline decoration-dotted underline-offset-2')}
          title={unpriced}
          data-unpriced={unpriced ? '' : undefined}
        >
          {fmtCost(totals.cost_usd)}
        </span>
      </button>
      <div className="text-xs text-[var(--text-tertiary)]">
        {t('issue.summary', {
          runs: totals.run_count,
          tokens: fmtTokens(totalTokens(totals)),
          time: fmtDuration(t, totals.total_seconds),
        })}
      </div>
      {open && (
        <ol className="mt-2 flex flex-col gap-1.5" aria-label={t('issue.runs')}>
          {ended.map((r, i) => {
            running += r.cost_usd;
            return (
              <li key={r.id} className="text-xs">
                <div className="flex items-center gap-2">
                  <span className="w-5 shrink-0 text-[var(--text-tertiary)]">#{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate">{r.employee_name || '—'}</span>
                  <span className={cn('shrink-0', r.status === 'failed' && 'text-[var(--error-fg)]')}>
                    {t(`status.${r.status}`, { defaultValue: r.status })}
                  </span>
                  <span className="w-14 shrink-0 text-right tabular-nums">{fmtCost(r.cost_usd)}</span>
                </div>
                <div className="ml-7 flex items-center gap-2 text-[var(--text-tertiary)]">
                  <div className="h-1 flex-1 rounded bg-[var(--surface-hover)]">
                    <div className="h-1 rounded bg-[var(--text-secondary)]" style={{ width: max > 0 ? `${(r.cost_usd / max) * 100}%` : 0 }} />
                  </div>
                  <span className="shrink-0 tabular-nums" title={r.completed_at ? new Date(r.completed_at).toLocaleString(i18n.language) : ''}>
                    {fmtTokens(totalTokens(r))} · {fmtDuration(t, r.duration_seconds)} · {t('issue.cumulative', { cost: fmtCost(running) })}
                  </span>
                </div>
              </li>
            );
          })}
          {usage.runs.length > ended.length && (
            <li className="text-xs text-[var(--text-tertiary)]">{t('issue.inFlight', { count: usage.runs.length - ended.length })}</li>
          )}
        </ol>
      )}
    </section>
  );
}
