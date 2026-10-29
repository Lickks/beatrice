/**
 * 「合并请求」区：员工提的合并请求。待批的管理者可批准 / 驳回，其余显示状态和 GitLab 链接。
 */
import { useTranslation } from 'react-i18next';

import { MergeDecision, useGoalRunner } from './GoalActionBits';
import type { GoalMergeRequest } from './model';

export function MergeRequestItem({ mr, spaceId, canManage }: { mr: GoalMergeRequest; spaceId: string; canManage: boolean }) {
  const { t } = useTranslation('teamGoals');
  const { busy, error, run } = useGoalRunner(spaceId);
  return (
    <li className="px-3 py-2" data-mr-id={mr.id} data-mr-state={mr.state}>
      <div className="flex flex-wrap items-center gap-x-2 text-sm">
        <span className="font-medium">{mr.title}</span>
        <span className="text-xs text-[var(--text-secondary)]">{t(`merge.state.${mr.state}`)}</span>
        {mr.mr_url && (
          <a href={mr.mr_url} target="_blank" rel="noreferrer" className="text-xs text-[var(--accent-cta-bg)] hover:underline">
            {t('merge.openGitlab')}
          </a>
        )}
      </div>
      <div className="mt-0.5 text-xs text-[var(--text-secondary)]">
        {[mr.project_name, `${mr.source_branch} → ${mr.target_branch}`, mr.issue_identifier, mr.employee_name].filter(Boolean).join(' · ')}
      </div>
      {mr.state === 'rejected' && mr.reason && <p className="mt-1 text-xs text-[var(--text-secondary)]">{t('merge.rejectedReason', { reason: mr.reason })}</p>}
      {mr.state === 'failed' && mr.error && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-[var(--error-fg)]">{mr.error}</p>}
      {mr.state === 'pending' && canManage && <MergeDecision mr={mr} busy={busy} run={run} />}
      {error && <p className="mt-1 text-xs text-[var(--error-fg)]">{error}</p>}
    </li>
  );
}

export function MergeRequests({ items, spaceId, canManage }: { items: GoalMergeRequest[]; spaceId: string; canManage: boolean }) {
  const { t } = useTranslation('teamGoals');
  return (
    <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]" aria-label={t('merge.title')}>
      {items.map((mr) => (
        <MergeRequestItem key={mr.id} mr={mr} spaceId={spaceId} canManage={canManage} />
      ))}
    </ul>
  );
}
