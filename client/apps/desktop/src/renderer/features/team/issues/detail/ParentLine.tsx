/**
 * 子任务标题下的「属于父任务」一行（照 Multica issue-detail）：父任务状态图标 + 编号 + 标题 + 完成进度环，
 * 点一下回父任务。从评论创建的子任务有自己的来源条（SourceContextBadge），不重复画。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import { ProgressRing } from '../../issue-views/display';
import { teamPath, useTeamSpaceId } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import type { TeamIssue } from '../types';
import type { ChildrenResult } from './useIssueDetail';

/** 父任务的子任务完成数：到达 done / closed 类状态的个数，和子任务区同一口径 */
export function useParentProgress(parentId: string) {
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const load = () =>
    teamApi
      .get<ChildrenResult>(`/team/v1/issues/${parentId}/children`)
      .then((v) => setProgress({ done: v.groups.reduce((n, g) => n + g.closed, 0), total: v.groups.reduce((n, g) => n + g.total, 0) }))
      .catch(() => {});
  useEffect(() => {
    setProgress(null);
    void load();
  }, [parentId]); // eslint-disable-line react-hooks/exhaustive-deps
  // 兄弟任务改了状态 / 新增 / 删除，进度跟着变
  useTeamEvents((e) => {
    if (e.type === 'reset') return void load();
    const issue = (e.payload as { issue?: { parent_id?: string } } | undefined)?.issue;
    if (e.type.startsWith('issue:') && (issue?.parent_id === parentId || e.type === 'issue:deleted')) void load();
  });
  return progress;
}

export function ParentLine({ parent }: { parent: TeamIssue }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const progress = useParentProgress(parent.id);
  return (
    <button
      type="button"
      className="group/parent mt-2 flex max-w-full min-w-0 items-center gap-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
      onClick={() => navigate(teamPath(spaceId, `issues/${parent.id}`))}
      data-parent-line
    >
      <span className="shrink-0 font-medium">{t('sourceContext.subIssueOf')}</span>
      <StatusIcon status={catalog.status(parent.status)} className="h-3.5 w-3.5 shrink-0" />
      <span className="shrink-0 tabular-nums">{parent.identifier}</span>
      <span className="truncate">{parent.title}</span>
      {progress && progress.total > 0 && (
        <span
          className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 tabular-nums"
          data-parent-progress
        >
          <ProgressRing done={progress.done} total={progress.total} size={11} />
          {progress.done}/{progress.total}
        </span>
      )}
    </button>
  );
}
