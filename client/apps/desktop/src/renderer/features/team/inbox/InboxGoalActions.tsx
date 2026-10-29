/**
 * 收件箱里目标委托单通知的行内操作（放在右侧目标详情上方）：
 * 合并审批 → 批准 / 驳回；目标暂停 → 继续；员工提问 → 回复。
 */
import { useTranslation } from 'react-i18next';

import { goalApi } from '../goals/goalApi';
import { MergeDecision, ReplyBox, ResumeControl, useGoalRunner } from '../goals/GoalActionBits';
import type { InboxItem } from './inboxModel';

export function InboxGoalActions({ item, spaceId }: { item: InboxItem; spaceId: string }) {
  const { t } = useTranslation('teamInbox');
  const { busy, error, run } = useGoalRunner(spaceId);
  const goalId = String(item.details?.goal_id ?? item.goal_id ?? '');
  const mergeId = String(item.details?.merge_request_id ?? '');
  let body = null;
  if (item.type === 'merge_approval' && mergeId) body = <MergeDecision mr={{ id: mergeId }} busy={busy} run={run} />;
  else if (item.type === 'goal_paused') body = <ResumeControl goalId={goalId} busy={busy} run={run} />;
  else if (item.type === 'goal_question')
    body = <ReplyBox placeholder={t('actions.replyPlaceholder')} submitLabel={t('actions.reply')} busy={busy} onSubmit={(text) => run(() => goalApi.comment(goalId, text))} />;
  if (!body) return null;
  return (
    <div className="shrink-0 border-b border-[var(--border-default)] px-4 py-2.5" data-testid="inbox-goal-actions">
      {body}
      {error && <p className="mt-1.5 text-xs text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}
