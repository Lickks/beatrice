/** 我的任务：分配给我 / 我创建的 / 我参与的（我的数字员工或我所在小队负责的）。 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { TeamPage } from '../components/TeamPage';
import { IssueCatalogProvider } from '../issues/catalog';
import { IssuesView } from '../issues/IssuesView';
import type { MyIssuesScope } from '../issues/useIssues';
import { useTeamSpaceId } from '../nav';

const SCOPES: MyIssuesScope[] = ['assigned', 'created', 'involved'];

export function MyIssuesPage() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const [scope, setScope] = useState<MyIssuesScope>('assigned');
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <TeamPage
        title={t('page.myIssues')}
        actions={
          <div role="tablist" className="flex items-center gap-1">
            {SCOPES.map((s) => (
              <button
                key={s}
                type="button"
                role="tab"
                aria-selected={scope === s}
                className={cn(
                  'h-7 rounded-md px-2 text-xs',
                  scope === s ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                )}
                onClick={() => setScope(s)}
              >
                {t(`my.${s}`)}
              </button>
            ))}
          </div>
        }
      >
        <IssuesView key={`${spaceId}.${scope}`} spaceId={spaceId} scope={scope} />
      </TeamPage>
    </IssueCatalogProvider>
  );
}
