/**
 * 目标被暂停时的横幅：原因和现场、「继续」（管理者）、员工提问时的回复框。
 * 目标详情页顶部和收件箱的行内操作共用。
 */
import { PauseCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { fmtTokens } from '../usage/model';
import { goalApi } from './goalApi';
import { ReplyBox, ResumeControl, useGoalRunner } from './GoalActionBits';
import type { TeamGoal } from './model';

/** 暂停原因下面的具体数字 / 文件 / 问题 */
export function PauseDetailView({ goal }: { goal: Pick<TeamGoal, 'pause_reason' | 'pause_detail'> }) {
  const { t } = useTranslation('teamGoals');
  const d = goal.pause_detail ?? {};
  switch (goal.pause_reason) {
    case 'budget':
      return <p className="mt-1 text-13">{t('pause.budgetDetail', { used: fmtTokens(d.used ?? 0), limit: fmtTokens(d.budget ?? 0) })}</p>;
    case 'failures':
      return (
        <>
          <p className="mt-1 text-13">{t('pause.failuresDetail', { count: d.count ?? 0, limit: d.limit ?? 0 })}</p>
          {d.last_failure && <p className="mt-1 whitespace-pre-wrap break-words font-mono text-xs text-[var(--text-secondary)]">{d.last_failure}</p>}
        </>
      );
    case 'deadline':
      return <p className="mt-1 text-13">{t('pause.deadlineDetail', { date: d.due_date ?? '' })}</p>;
    case 'protected_paths':
      return (
        <>
          <p className="mt-1 text-13">{t('pause.protectedDetail', { issue: d.issue_identifier ?? '' })}</p>
          <ul className="mt-1 list-disc pl-5 font-mono text-xs">
            {(d.files ?? []).map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </>
      );
    case 'question':
      return <p className="mt-1 whitespace-pre-wrap break-words text-13">{d.question ?? ''}</p>;
    default:
      return null;
  }
}

export function PauseBanner({ goal, spaceId, canResume }: { goal: TeamGoal; spaceId: string; canResume: boolean }) {
  const { t } = useTranslation('teamGoals');
  const { busy, error, run } = useGoalRunner(spaceId);
  if (!goal.paused || !goal.pause_reason) return null;
  const asking = goal.pause_reason === 'question';
  return (
    <div role="alert" className="mb-4 rounded-xl border border-[var(--warning-fg)]/30 bg-[var(--warning-bg-soft)] px-4 py-3" data-testid="goal-paused-banner">
      <div className="flex items-center gap-2 text-sm font-medium text-[var(--warning-fg)]">
        <PauseCircle size={15} aria-hidden />
        {t(`pause.reason.${goal.pause_reason}`)}
      </div>
      <PauseDetailView goal={goal} />
      {asking && <ReplyBox placeholder={t('pause.replyPlaceholder')} submitLabel={t('pause.reply')} busy={busy} onSubmit={(text) => run(() => goalApi.comment(goal.id, text))} />}
      {canResume && (
        <div className="mt-2.5">
          <ResumeControl goalId={goal.id} busy={busy} run={run} />
        </div>
      )}
      {error && <p className="mt-1.5 text-xs text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}
