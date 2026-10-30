/**
 * 任务页：保存的视图、范围页签、筛选排序、列表 / 看板 / 表格 / 泳道 / 甘特、批量操作、新建任务（照 Multica issues-page）。
 * 页头照 Solo 自动化页一行：图标、大标题、当前显示的条数、右侧「新建任务」（空空间也在，空状态正中只说明任务能做什么）。
 * 在列表组 / 看板列上点「+」新建时预填那一组的值；建好后提示「已创建 · 查看」，留在当前视图，列表里滚到新任务、短暂高亮。
 */
import { ListTodo, Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { TeamPage } from '../components/TeamPage';
import { EmptyState } from '../inbox/EmptyState';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { IssueCatalogProvider } from '../issues/catalog';
import { IssuesView } from '../issues/IssuesView';
import type { TeamIssue } from '../issues/types';
import { useTeamSpaceId } from '../nav';

export function IssuesPage() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const toastCreated = useIssueCreatedToast(spaceId);
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  useEffect(() => {
    if (!created) return;
    const h = setTimeout(() => setCreated(null), 2000);
    return () => clearTimeout(h);
  }, [created]);
  const onTotal = useCallback((n: number) => setTotal(n), []);
  const [refreshing, setRefreshing] = useState(false);
  const onCreated = (issue: TeamIssue) => {
    setCreated(issue.id);
    toastCreated(issue);
  };
  const view = (
    <IssuesView
      key={spaceId}
      spaceId={spaceId}
      savedViews
      defaultMode="board"
      onCreate={(defaults) => setCreating(defaults as Partial<IssueDraft>)}
      onTotal={onTotal}
      onRefreshing={setRefreshing}
      empty={<EmptyState icon={ListTodo} title={t('list.empty')} hint={t('list.emptyHint')} />}
      highlightId={created}
    />
  );
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <TeamPage
        title={t('page.issues')}
        icon={ListTodo}
        count={total !== null ? t('list.count', { count: total }) : undefined}
        refreshing={refreshing}
        actions={
          <Button variant="cta" size="md" compact onClick={() => setCreating({})}>
            <Plus className="h-3.5 w-3.5" />
            {t('create.button')}
          </Button>
        }
      >
        {view}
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
