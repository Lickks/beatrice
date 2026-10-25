/**
 * 我的任务：分配给我 / 我创建的 / 我参与的（我的数字员工或我所在小队负责的）。
 * 页签紧跟标题，选中的页签在地址 `?scope=` 上（从任务详情返回时还在原页签）。
 * 一个任务都没有时居中空状态 + 「新建任务」（在「分配给我」里新建默认分给自己）。
 */
import { ListTodo, Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { TeamPage } from '../components/TeamPage';
import { EmptyState } from '../inbox/EmptyState';
import { IssueCatalogProvider } from '../issues/catalog';
import { CreateIssueDialog } from '../issues/CreateIssueDialog';
import { IssuesView } from '../issues/IssuesView';
import type { MyIssuesScope } from '../issues/useIssues';
import { useTeamSpaceId } from '../nav';
import { useTeamMe } from '../useTeamMe';

const SCOPES: MyIssuesScope[] = ['assigned', 'created', 'involved'];

export function MyIssuesPage() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const me = useTeamMe();
  const [params, setParams] = useSearchParams();
  const raw = params.get('scope') as MyIssuesScope | null;
  const scope: MyIssuesScope = raw && SCOPES.includes(raw) ? raw : 'assigned';
  const [creating, setCreating] = useState(false);
  const setScope = (s: MyIssuesScope) =>
    setParams(
      (p) => {
        if (s === 'assigned') p.delete('scope');
        else p.set('scope', s);
        return p;
      },
      { replace: true },
    );
  const title = (
    <span className="flex min-w-0 items-center gap-3">
      <span className="shrink-0">{t('page.myIssues')}</span>
      <span role="tablist" className="flex min-w-0 items-center gap-0.5 font-normal" style={WINDOW_NO_DRAG_STYLE}>
        {SCOPES.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={scope === s}
            className={cn(
              'h-7 shrink-0 rounded-md px-2 text-xs',
              scope === s ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
            )}
            onClick={() => setScope(s)}
          >
            {t(`my.${s}`)}
          </button>
        ))}
      </span>
    </span>
  );
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <TeamPage title={title}>
        <IssuesView
          key={`${spaceId}.${scope}`}
          spaceId={spaceId}
          scope={scope}
          empty={
            <EmptyState
              icon={ListTodo}
              title={t(`my.empty.${scope}`)}
              hint={t('my.emptyHint')}
              action={
                <Button variant="primary" size="sm" compact onClick={() => setCreating(true)}>
                  <Plus className="h-3.5 w-3.5" />
                  {t('create.button')}
                </Button>
              }
            />
          }
        />
      </TeamPage>
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating}
        onOpenChange={setCreating}
        defaults={scope === 'assigned' && me ? { assignee_type: 'member', assignee_id: me.id } : undefined}
      />
    </IssueCatalogProvider>
  );
}
