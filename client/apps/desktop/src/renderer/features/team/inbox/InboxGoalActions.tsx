/**
 * 收件箱里目标通知的行内操作（放在右侧目标详情上方）：
 * 员工提问、阶梯走完找人 → 回复（回复就是留言，目标自动继续）；其它原因的暂停 → 继续。
 */
import { useTranslation } from 'react-i18next';

import { goalApi } from '../goals/goalApi';
import { ReplyBox, ResumeControl, useGoalRunner } from '../goals/GoalActionBits';
import type { InboxItem } from './inboxModel';

export function InboxGoalActions({ item, spaceId }: { item: InboxItem; spaceId: string }) {
  const { t } = useTranslation('teamInbox');
  const { busy, error, run } = useGoalRunner(spaceId);
  const goalId = String(item.details?.goal_id ?? item.goal_id ?? '');
  let body = null;
  const reason = String(item.details?.reason ?? '');
  if (item.type === 'goal_paused' && (reason === 'question' || reason === 'escalated'))
    body = <ReplyBox placeholder={t('actions.replyPlaceholder')} submitLabel={t('actions.reply')} busy={busy} onSubmit={(text) => run(() => goalApi.comment(goalId, text))} />;
  else if (item.type === 'goal_paused') body = <ResumeControl goalId={goalId} busy={busy} run={run} />;
  if (!body) return null;
  return (
    <div className="shrink-0 border-b border-[var(--border-default)] px-4 py-2.5" data-testid="inbox-goal-actions">
      {body}
      {error && <p className="mt-1.5 text-xs text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}
