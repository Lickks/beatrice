/**
 * 项目列表（照 Multica projects-page）：表格（名称 | 优先级 | 状态 | 进度 | 负责人 | 任务数 | 创建时间）、
 * 搜索、新建项目、行菜单（置顶 / 删除）。
 */
import { MoreHorizontal, Pin, Plus, Search, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';

import { qs, teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { ProgressBar } from '../projects/controls';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { type TeamProject, actorName, canDeleteProject, usePinnedProjects, useSpaceActors } from '../projects/model';

export function ProjectsPage() {
  const { t } = useTranslation('teamProjects');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const { actors, role } = useSpaceActors(spaceId);
  const { pinned, toggle } = usePinnedProjects(spaceId);
  const [projects, setProjects] = useState<TeamProject[]>([]);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<TeamProject[]>(`/team/v1/spaces/${spaceId}/projects${qs({ q: query.trim() })}`)
      .then((list) => {
        setProjects(Array.isArray(list) ? list : []);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, [spaceId, query]);
  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || e.type.startsWith('project') || e.type.startsWith('issue:')) refresh();
  });

  const remove = async (project: TeamProject) => {
    const ok = confirm
      ? await confirm.confirm({
          title: t('action.deleteTitle', { name: project.title }),
          description: t('action.deleteHint'),
          confirmText: t('action.delete'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    await teamApi.del(`/team/v1/projects/${project.id}`).catch((e: Error) => setError(e.message));
    refresh();
  };

  return (
    <TeamPage
      title={t('page.title')}
      actions={
        <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
          <Plus size={14} /> {t('page.new')}
        </Button>
      }
    >
      <div className="p-4">
        <div className="mb-3 w-72">
          <Input
            value={query}
            onChange={setQuery}
            size="md"
            placeholder={t('page.search')}
            ariaLabel={t('page.search')}
            trailing={<Search size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />}
          />
        </div>
        {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}
        {projects.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">{query ? t('page.noMatch') : t('page.empty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--border-default)] text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-2 font-normal">{t('field.title')}</th>
                  <th className="px-2 font-normal">{t('field.priority')}</th>
                  <th className="px-2 font-normal">{t('field.status')}</th>
                  <th className="px-2 font-normal">{t('field.progress')}</th>
                  <th className="px-2 font-normal">{t('field.lead')}</th>
                  <th className="px-2 font-normal">{t('field.issues')}</th>
                  <th className="px-2 font-normal">{t('field.createdAt')}</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => (
                  <tr
                    key={p.id}
                    className="cursor-pointer border-b border-[var(--border-default)] hover:bg-[var(--surface-hover)]"
                    onClick={() => navigate(teamPath(spaceId, `projects/${p.id}`))}
                  >
                    <td className="max-w-[320px] py-2 pr-2">
                      <span className="flex items-center gap-2">
                        <span className="w-5 shrink-0 text-center">{p.icon || '📁'}</span>
                        <span className="truncate">{p.title}</span>
                        {pinned.has(p.id) && <Pin size={12} className="shrink-0 text-muted-foreground" />}
                      </span>
                    </td>
                    <td className="px-2">{t(`priority.${p.priority}`)}</td>
                    <td className="px-2">{t(`status.${p.status}`)}</td>
                    <td className="px-2">
                      <ProgressBar done={p.done_count} total={p.issue_count} />
                    </td>
                    <td className="px-2">{actorName(actors, p.lead_type, p.lead_id) || '—'}</td>
                    <td className="px-2 tabular-nums">{p.issue_count}</td>
                    <td className="px-2 text-muted-foreground">{new Date(p.created_at).toLocaleDateString()}</td>
                    <td className="pr-1" onClick={(e) => e.stopPropagation()}>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button type="button" aria-label={t('page.rowMenu')} className="rounded p-1 hover:bg-[var(--surface-hover)]">
                            <MoreHorizontal size={14} />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => void toggle(p.id).catch((e: Error) => setError(e.message))}>
                            <Pin size={14} /> {pinned.has(p.id) ? t('action.unpin') : t('action.pin')}
                          </DropdownMenuItem>
                          {canDeleteProject(role) && (
                            <DropdownMenuItem onSelect={() => void remove(p)}>
                              <Trash2 size={14} /> {t('action.delete')}
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <CreateProjectDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        actors={actors}
        onCreated={(p) => navigate(teamPath(spaceId, `projects/${p.id}`))}
      />
    </TeamPage>
  );
}
