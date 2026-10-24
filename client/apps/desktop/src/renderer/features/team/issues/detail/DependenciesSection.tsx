/**
 * 任务侧栏「依赖」区：阻塞 / 被阻塞 / 相关三组，点行跳到那个任务，行尾移除；「+」先选关系再搜任务添加。
 * 一对任务只有一条关系，对方看到的是反向关系（A 阻塞 B ⇔ B 被 A 阻塞）。
 * 收到本任务或关联任务的 `issue:updated` / `issue:deleted`、或 `reset` 时重取。
 */
import { Plus, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import type { ActorType, TeamIssue } from '../types';
import { IssueSearchList } from './IssueSearchList';

export type DependencyType = 'blocks' | 'blocked_by' | 'related';
export const DEPENDENCY_TYPES: DependencyType[] = ['blocks', 'blocked_by', 'related'];

export interface IssueDependency {
  id: string;
  type: DependencyType;
  issue: TeamIssue;
  created_by_type: ActorType;
  created_by_id: string;
  created_at: string;
}

const iconButton =
  'flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-sidebar-item-hover hover:text-[var(--text-primary)]';

export function DependenciesSection({ issue }: { issue: TeamIssue }) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const [deps, setDeps] = useState<IssueDependency[]>([]);
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<DependencyType>('blocks');
  const base = `/team/v1/issues/${encodeURIComponent(issue.id)}/dependencies`;

  const load = useCallback(() => {
    teamApi
      .get<IssueDependency[]>(base)
      .then((list) => setDeps(Array.isArray(list) ? list : []))
      .catch(() => setDeps([]));
  }, [base]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset') return load();
    const p = (e.payload ?? {}) as { issue?: { id?: string }; issue_id?: string };
    const id = e.type === 'issue:deleted' ? p.issue_id : e.type === 'issue:updated' ? p.issue?.id : undefined;
    if (id && (id === issue.id || deps.some((d) => d.issue.id === id))) load();
  });

  const add = async (other: TeamIssue) => {
    setOpen(false);
    try {
      const dep = await teamApi.post<IssueDependency>(base, { depends_on_issue_id: other.id, type });
      setDeps((list) => [...list, dep]);
    } catch (e) {
      toast.error(decodeTeamError(e).code === 'team_dependency_exists' ? t('relations.exists') : t('relations.failed'));
    }
  };
  const remove = async (dep: IssueDependency) => {
    try {
      await teamApi.del(`${base}/${encodeURIComponent(dep.id)}`);
      setDeps((list) => list.filter((d) => d.id !== dep.id));
    } catch {
      toast.error(t('relations.failed'));
    }
  };

  return (
    <section className="border-t border-[var(--border-default)] px-4 py-3" aria-label={t('relations.dependencies')}>
      <div className="mb-1 flex items-center gap-1">
        <h2 className="flex-1 text-xs font-medium text-[var(--text-secondary)]">
          {t('relations.dependencies')}
          {deps.length > 0 && <span className="ml-1 text-[var(--text-tertiary)]">{deps.length}</span>}
        </h2>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button type="button" aria-label={t('relations.addDependency')} className={iconButton}>
              <Plus className="h-3.5 w-3.5" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="z-[10001] w-72 p-1">
            <div role="radiogroup" aria-label={t('relations.type')} className="mb-1 flex gap-1">
              {DEPENDENCY_TYPES.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={type === k}
                  className={cn(
                    'h-7 flex-1 rounded-md text-xs',
                    type === k ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                  )}
                  onClick={() => setType(k)}
                >
                  {t(`relations.${k}`)}
                </button>
              ))}
            </div>
            <IssueSearchList
              spaceId={issue.space_id}
              excludeIds={[issue.id, ...deps.map((d) => d.issue.id)]}
              onPick={(other) => void add(other)}
            />
          </PopoverContent>
        </Popover>
      </div>
      {deps.length === 0 ? (
        <p className="text-xs text-[var(--text-tertiary)]">{t('relations.noDependencies')}</p>
      ) : (
        DEPENDENCY_TYPES.map((k) => {
          const group = deps.filter((d) => d.type === k);
          if (!group.length) return null;
          return (
            <div key={k} className="mb-1" data-testid={`deps-${k}`}>
              <div className="py-0.5 text-xs text-[var(--text-tertiary)]">{t(`relations.${k}`)}</div>
              {group.map((d) => (
                <div key={d.id} className="group flex items-center gap-1.5 rounded-md px-1 py-1 text-13 hover:bg-sidebar-item-hover">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    onClick={() => navigate(teamPath(issue.space_id, `issues/${d.issue.id}`))}
                  >
                    <StatusIcon status={catalog.status(d.issue.status)} category={d.issue.status_category} />
                    <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{d.issue.identifier}</span>
                    <span className="min-w-0 truncate">{d.issue.title}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t('relations.remove', { identifier: d.issue.identifier })}
                    className={cn(iconButton, 'opacity-0 focus:opacity-100 group-hover:opacity-100')}
                    onClick={() => void remove(d)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          );
        })
      )}
    </section>
  );
}
