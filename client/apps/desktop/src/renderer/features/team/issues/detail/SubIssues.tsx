/**
 * 子任务列表：按阶段分组（阶段 1、2…，未分阶段的最后），显示每组完成数，可新建子任务。
 * 还没有子任务时照 Multica 只在描述下放一个「＋ 添加子任务」文字按钮。
 */
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { teamPath } from '../../nav';
import { CreateIssueDialog } from '../CreateIssueDialog';
import { IssueRow } from '../IssueViews';
import type { TeamIssue } from '../types';
import type { ChildrenResult } from './useIssueDetail';

export function SubIssues({ issue, data }: { issue: TeamIssue; data: ChildrenResult }) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const byId = new Map(data.issues.map((i) => [i.id, i]));
  const total = data.groups.reduce((n, g) => n + g.total, 0);
  const closed = data.groups.reduce((n, g) => n + g.closed, 0);
  const lastStage = [...data.groups].reverse().find((g) => g.stage !== null)?.stage ?? null;
  const dialog = (
    <CreateIssueDialog
      spaceId={issue.space_id}
      open={creating}
      onOpenChange={setCreating}
      defaults={{ parent_id: issue.id, project_id: issue.project_id, stage: lastStage }}
    />
  );
  if (total === 0) {
    return (
      <div className="mt-2">
        <button
          type="button"
          className="flex h-7 items-center gap-1 rounded-md px-1 text-13 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          {t('detail.addSubIssueInline')}
        </button>
        {dialog}
      </div>
    );
  }
  return (
    <section aria-label={t('detail.subIssues')} className="mt-6">
      <header className="flex items-center gap-2 pb-1">
        <h2 className="text-sm font-medium">{t('detail.subIssues')}</h2>
        <span className="text-xs text-[var(--text-tertiary)]">{t('detail.progress', { closed, total })}</span>
        <span className="flex-1" />
        <button
          type="button"
          className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          {t('detail.addSubIssue')}
        </button>
      </header>
      {data.groups.map((g) => (
        <div key={g.stage ?? 'none'} className="mb-2">
          {(data.groups.length > 1 || g.stage !== null) && (
            <div className="flex items-center gap-2 py-1 text-xs text-[var(--text-tertiary)]">
              {g.stage === null ? t('stage.unstaged') : t('stage.label', { n: g.stage })}
              <span>
                {g.closed}/{g.total}
              </span>
            </div>
          )}
          <div className="rounded-md border border-[var(--border-default)]">
            {g.issue_ids.map((id) => {
              const child = byId.get(id);
              return child ? (
                <IssueRow key={id} issue={child} onOpen={(c) => navigate(teamPath(issue.space_id, `issues/${c.id}`))} />
              ) : null;
            })}
          </div>
        </div>
      ))}
      {dialog}
    </section>
  );
}
