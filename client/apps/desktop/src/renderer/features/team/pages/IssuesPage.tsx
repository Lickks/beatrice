/** 任务页：保存的视图、范围页签、筛选排序、列表 / 看板 / 表格 / 泳道 / 甘特、批量操作、新建任务（照 Multica issues-page）。 */
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { TeamPage } from '../components/TeamPage';
import { CreateIssueDialog } from '../issues/CreateIssueDialog';
import { IssueCatalogProvider } from '../issues/catalog';
import { IssuesView } from '../issues/IssuesView';
import { useTeamSpaceId } from '../nav';

export function IssuesPage() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const [creating, setCreating] = useState(false);
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <TeamPage
        title={t('page.issues')}
        actions={
          <Button variant="primary" size="sm" compact onClick={() => setCreating(true)}>
            <Plus className="h-3.5 w-3.5" />
            {t('create.button')}
          </Button>
        }
      >
        <IssuesView key={spaceId} spaceId={spaceId} savedViews />
      </TeamPage>
      <CreateIssueDialog spaceId={spaceId} open={creating} onOpenChange={setCreating} />
    </IssueCatalogProvider>
  );
}
