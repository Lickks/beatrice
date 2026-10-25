/**
 * 任务页：保存的视图、范围页签、筛选排序、列表 / 看板 / 表格 / 泳道 / 甘特、批量操作、新建任务（照 Multica issues-page）。
 * 标题旁显示任务总数；在列表组 / 看板列上点「+」新建时预填那一组的值；建好后提示一下，并在列表里滚到新任务、短暂高亮。
 */
import { Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';

import { TeamPage } from '../components/TeamPage';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { IssueCatalogProvider } from '../issues/catalog';
import { IssuesView } from '../issues/IssuesView';
import type { TeamIssue } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';

export function IssuesPage() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  useEffect(() => {
    if (!created) return;
    const h = setTimeout(() => setCreated(null), 2000);
    return () => clearTimeout(h);
  }, [created]);
  const onTotal = useCallback((n: number) => setTotal(n), []);
  const onCreated = (issue: TeamIssue) => {
    setCreated(issue.id);
    toast.success(t('create.done', { id: issue.identifier }), {
      duration: 4000,
      action: { label: t('create.open'), onClick: () => navigate(teamPath(spaceId, `issues/${issue.id}`)) },
    });
  };
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <TeamPage
        title={
          <span className="flex items-baseline gap-2">
            {t('page.issues')}
            {total !== null && <span className="text-xs font-normal text-[var(--text-tertiary)]">{t('list.count', { count: total })}</span>}
          </span>
        }
        actions={
          <Button variant="cta" size="sm" compact onClick={() => setCreating({})}>
            <Plus className="h-3.5 w-3.5" />
            {t('create.button')}
          </Button>
        }
      >
        <IssuesView
          key={spaceId}
          spaceId={spaceId}
          savedViews
          onCreate={(defaults) => setCreating(defaults as Partial<IssueDraft>)}
          onTotal={onTotal}
          highlightId={created}
        />
      </TeamPage>
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(open) => !open && setCreating(null)}
        defaults={creating ?? undefined}
        onCreated={onCreated}
      />
    </IssueCatalogProvider>
  );
}
