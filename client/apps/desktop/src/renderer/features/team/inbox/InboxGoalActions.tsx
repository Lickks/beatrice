/**
 * 收件箱里目标通知的行内操作（放在右侧目标详情上方）：
 * 判据待确认 → 确认判据；判据全过 → 验收达成；合并审批 → 批准 / 驳回；
 * 员工提问、阶梯走完找人 → 回复（回复就是留言，目标自动继续）；其它原因的暂停 → 继续。
 */
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { teamApi } from '../api';

import { goalApi } from '../goals/goalApi';
import { MergeDecision, ReplyBox, ResumeControl, useGoalRunner } from '../goals/GoalActionBits';
import type { InboxItem } from './inboxModel';

export function InboxGoalActions({ item, spaceId }: { item: InboxItem; spaceId: string }) {
  const { t } = useTranslation('teamInbox');
  const { busy, error, run } = useGoalRunner(spaceId);
  const goalId = String(item.details?.goal_id ?? item.goal_id ?? '');
  const mergeId = String(item.details?.merge_request_id ?? '');
  let body = null;
  const reason = String(item.details?.reason ?? '');
  if (item.type === 'merge_approval' && mergeId) body = <MergeDecision mr={{ id: mergeId }} busy={busy} run={run} />;
  else if (item.type === 'goal_paused' && (reason === 'question' || reason === 'escalated'))
    body = <ReplyBox placeholder={t('actions.replyPlaceholder')} submitLabel={t('actions.reply')} busy={busy} onSubmit={(text) => run(() => goalApi.comment(goalId, text))} />;
  else if (item.type === 'goal_paused') body = <ResumeControl goalId={goalId} busy={busy} run={run} />;
  else if (item.type === 'goal_verifier_proposed' && goalId)
    body = (
      <Button variant="cta" size="xs" disabled={busy} onClick={() => void run(() => goalApi.confirmVerifier(goalId))}>
        {t('actions.confirmVerifier')}
      </Button>
    );
  else if (item.type === 'goal_verified' && goalId)
    body = (
      <Button variant="cta" size="xs" disabled={busy} onClick={() => void run(() => teamApi.post(`/team/v1/goals/${encodeURIComponent(goalId)}/achieve`))}>
        {t('actions.achieve')}
      </Button>
    );
  if (!body) return null;
  return (
    <div className="shrink-0 border-b border-[var(--border-default)] px-4 py-2.5" data-testid="inbox-goal-actions">
      {body}
      {error && <p className="mt-1.5 text-xs text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}
