/**
 * 目标被暂停时的横幅：原因和现场、「继续」（管理者）、员工提问 / 交人拍板时的回复框。
 * 目标详情页顶部和收件箱的行内操作共用。
 */
import { PauseCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { fmtTokens } from '../usage/model';
import { goalApi } from './goalApi';
import { ReplyBox, ResumeControl, useGoalRunner } from './GoalActionBits';
import type { TeamGoal } from './model';

/** 暂停原因下面的具体数字 / 停止条件 / 问题 / 决策包 / 评估结论 */
export function PauseDetailView({ goal }: { goal: Pick<TeamGoal, 'pause_reason' | 'pause_detail'> }) {
  const { t } = useTranslation('teamGoals');
  const d = goal.pause_detail ?? {};
  switch (goal.pause_reason) {
    case 'budget':
      return <p className="mt-1 text-13">{t('pause.budgetDetail', { used: fmtTokens(d.used ?? 0), limit: fmtTokens(d.budget ?? 0) })}</p>;
    case 'deadline':
      return <p className="mt-1 text-13">{t('pause.deadlineDetail', { date: d.due_date ?? '' })}</p>;
    case 'stop_condition':
      return (
        <div className="mt-1 space-y-1 text-13">
          {d.condition && (
            <p className="whitespace-pre-wrap break-words">
              <span className="text-[var(--text-secondary)]">{t('pause.condition')}：</span>
              {d.condition}
            </p>
          )}
          {d.detail && <p className="whitespace-pre-wrap break-words">{d.detail}</p>}
        </div>
      );
    case 'evaluation_capped':
      return <p className="mt-1 whitespace-pre-wrap break-words text-13">{t('pause.cappedDetail', { summary: d.summary ?? '' })}</p>;
    case 'done_when_missing':
    case 'installed':
      return <p className="mt-1 text-13">{t(`pause.${goal.pause_reason === 'installed' ? 'installedDetail' : 'doneWhenMissingDetail'}`)}</p>;
    case 'question':
      return <p className="mt-1 whitespace-pre-wrap break-words text-13">{d.question ?? ''}</p>;
    case 'escalated':
      return (
        <div className="mt-1 space-y-1.5 text-13">
          {d.summary && (
            <p className="whitespace-pre-wrap break-words">
              <span className="text-[var(--text-secondary)]">{t('pause.summary')}：</span>
              {d.summary}
            </p>
          )}
          {d.tried && (
            <p className="whitespace-pre-wrap break-words">
              <span className="text-[var(--text-secondary)]">{t('pause.tried')}：</span>
              {d.tried}
            </p>
          )}
          {(d.options ?? []).length > 0 && (
            <div>
              <span className="text-[var(--text-secondary)]">{t('pause.options')}：</span>
              <ul className="mt-0.5 list-disc pl-5">
                {(d.options ?? []).map((o) => (
                  <li key={o}>{o}</li>
                ))}
              </ul>
            </div>
          )}
          {d.recommendation && (
            <p className="whitespace-pre-wrap break-words">
              <span className="text-[var(--text-secondary)]">{t('pause.recommendation')}：</span>
              {d.recommendation}
            </p>
          )}
          {d.partial && (
            <p className="whitespace-pre-wrap break-words">
              <span className="text-[var(--text-secondary)]">{t('pause.partial')}：</span>
              {d.partial}
            </p>
          )}
        </div>
      );
    default:
      return null;
  }
}

export function PauseBanner({ goal, spaceId, canResume }: { goal: TeamGoal; spaceId: string; canResume: boolean }) {
  const { t } = useTranslation('teamGoals');
  const { busy, error, run } = useGoalRunner(spaceId);
  if (!goal.paused || !goal.pause_reason) return null;
  const replying = goal.pause_reason === 'question' || goal.pause_reason === 'escalated';
  return (
    <div role="alert" className="mb-4 rounded-xl border border-[var(--warning-fg)]/30 bg-[var(--warning-bg-soft)] px-4 py-3" data-testid="goal-paused-banner">
      <div className="flex items-center gap-2 text-sm font-medium text-[var(--warning-fg)]">
        <PauseCircle size={15} aria-hidden />
        {t(`pause.reason.${goal.pause_reason}`)}
      </div>
      <PauseDetailView goal={goal} />
      {replying && <ReplyBox placeholder={t('pause.replyPlaceholder')} submitLabel={t('pause.reply')} busy={busy} onSubmit={(text) => run(() => goalApi.comment(goal.id, text))} />}
      {canResume && (
        <div className="mt-2.5">
          <ResumeControl goalId={goal.id} busy={busy} run={run} />
        </div>
      )}
      {error && <p className="mt-1.5 text-xs text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}
