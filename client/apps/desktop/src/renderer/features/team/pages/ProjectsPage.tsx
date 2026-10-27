/**
 * 项目列表（照 Multica projects-page）：页头照 Solo 自动化页（图标、大标题、个数、右侧「新建项目」）；
 * 表格放在和 Solo 设置页同款的不透明卡片里（壁纸上也读得清），列为（名称 | 优先级 | 状态 | 进度 | 负责人 | 任务数 | 创建时间），窄了先收起创建时间、任务数，再窄收起负责人；
 * 状态后面标出运行信号：红色「运行失败 N」、「N 个在工作」（不用点进去就知道哪个项目出了问题、哪个有人在干活），名称列只放名字；
 * 搜索；行菜单（ProjectMenu，和详情页头同一份）和 Solo 侧栏项目菜单同一套说法；没有项目时是图标 + 「新建项目」。
 */
import { AlertTriangle, FolderKanban, Pin, Plus, Search } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';

import { qs, teamApi } from '../api';
import { useContextMenu } from '../components/contextMenu';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { EmptyState } from '../inbox/EmptyState';
import { PriorityIcon } from '../issues/icons';
import { ActorAvatar } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { ProgressBar } from '../projects/controls';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { ProjectIcon, ProjectStatusIcon } from '../projects/pickers';
import { ProjectMenu } from '../projects/ProjectMenu';
import {
  type ProjectRunSignal,
  type TeamProject,
  actorName,
  canDeleteProject,
  usePinnedProjects,
  useProjectRunSignals,
  useSpaceActors,
} from '../projects/model';

/** 状态后面的运行信号：红色「⚠ 运行失败 N」、跳动圆点 +「N 个在工作」 */
function RunSignals({ signal }: { signal?: ProjectRunSignal }) {
  const { t } = useTranslation('teamProjects');
  if (!signal) return null;
  return (
    <>
      {signal.failed > 0 && (
        <span
          className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-[var(--error-bg)] px-1.5 text-xs font-medium text-[var(--error-fg)]"
          title={t('page.failedHint', { count: signal.failed })}
          data-testid="project-row-failed"
        >
          <AlertTriangle className="h-3 w-3" aria-hidden />
          {t('page.failed', { count: signal.failed })}
        </span>
      )}
      {signal.working.length > 0 && (
        <span
          className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-[color-mix(in_srgb,var(--warning-accent)_14%,transparent)] px-2 text-xs font-medium text-[var(--warning-accent)]"
          title={t('page.workingHint', { names: signal.working.join('、') })}
          data-testid="project-row-working"
        >
          <span className="session-status-breathing h-1.5 w-1.5 rounded-full bg-[var(--warning-accent)]" aria-hidden />
          {t('page.working', { count: signal.working.length })}
        </span>
      )}
    </>
  );
}

/** 表格宽度不到这些值时收起次要列 */
const SHOW_META_WIDTH = 760;
const SHOW_LEAD_WIDTH = 600;

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

/** 名称格里就地改名：回车 / 失焦保存，Esc 放弃。 */
function RenameInput({ initial, label, onDone }: { initial: string; label: string; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const finished = useRef(false);
  const finish = (title: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(title);
  };
  return (
    <input
      autoFocus
      aria-label={label}
      value={value}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) finish(value);
        if (e.key === 'Escape') finish(null);
      }}
      className="h-7 min-w-0 flex-1 rounded-md bg-[var(--surface-elevated)] px-1.5 text-sm outline-none ring-1 ring-[var(--border-default)]"
    />
  );
}

export function ProjectsPage() {
  const { t } = useTranslation('teamProjects');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const { actors, role } = useSpaceActors(spaceId);
  const { pinned, toggle } = usePinnedProjects(spaceId);
  const signals = useProjectRunSignals(spaceId);
  const [projects, setProjects] = useState<TeamProject[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  // 行上右键弹「⋮」那份菜单：整张表一份，记住右键的是哪个项目
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const { ref, width } = useWidth();
  const showMeta = width >= SHOW_META_WIDTH;
  const showLead = width >= SHOW_LEAD_WIDTH;

  const refresh = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<TeamProject[]>(`/team/v1/spaces/${spaceId}/projects${qs({ q: query.trim() })}`)
      .then((list) => {
        setProjects(Array.isArray(list) ? list : []);
        setError('');
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoaded(true));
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

  const rename = async (project: TeamProject, title: string | null) => {
    setRenaming(null);
    const next = title?.trim();
    if (!next || next === project.title) return;
    setProjects((list) => list.map((p) => (p.id === project.id ? { ...p, title: next } : p)));
    await teamApi.patch(`/team/v1/projects/${project.id}`, { title: next }).catch((e: Error) => setError(e.message));
    refresh();
  };

  const empty = loaded && projects.length === 0 && !query;
  const th = 'whitespace-nowrap px-2 py-2 font-normal';
  const td = 'whitespace-nowrap px-2';

  return (
    <TeamPage
      title={t('page.title')}
      icon={FolderKanban}
      count={loaded ? t('page.count', { count: projects.length }) : undefined}
      actions={
        !empty && (
          <Button variant="cta" size="md" compact onClick={() => setCreating(true)}>
            <Plus className="h-3.5 w-3.5" />
            {t('page.new')}
          </Button>
        )
      }
    >
      <div ref={ref} className="flex h-full flex-col px-6 py-4">
        {empty ? (
          <EmptyState
            icon={FolderKanban}
            title={t('page.empty')}
            hint={t('page.emptyHint')}
            action={
              <Button variant="cta" size="sm" compact onClick={() => setCreating(true)}>
                <Plus className="h-3.5 w-3.5" />
                {t('page.new')}
              </Button>
            }
          />
        ) : (
          <>
            <div className="mb-3 w-72 max-w-full">
              <Input
                value={query}
                onChange={setQuery}
                size="md"
                placeholder={t('page.search')}
                ariaLabel={t('page.search')}
                trailing={<Search size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />}
              />
            </div>
            {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}
            {loaded && projects.length === 0 ? (
              <p className="py-12 text-center text-sm text-[var(--text-secondary)]">{t('page.noMatch')}</p>
            ) : (
              <div className="min-h-0 overflow-auto rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-[var(--border-default)] text-left text-xs text-[var(--text-secondary)]">
                      <th className="py-2 pl-4 pr-2 font-normal">{t('field.title')}</th>
                      <th className={th}>{t('field.priority')}</th>
                      <th className={th}>{t('field.status')}</th>
                      <th className={th}>{t('field.progress')}</th>
                      {showLead && <th className={th}>{t('field.lead')}</th>}
                      {showMeta && <th className={th}>{t('field.issues')}</th>}
                      {showMeta && <th className={th}>{t('field.createdAt')}</th>}
                      <th className="w-10" />
                    </tr>
                  </thead>
                  <tbody>
                    {projects.map((p) => {
                      const lead = actorName(actors, p.lead_type, p.lead_id);
                      return (
                        <tr
                          key={p.id}
                          className="group cursor-pointer border-b border-[var(--border-default)] last:border-b-0 hover:bg-[var(--surface-hover)]"
                          onClick={() => renaming !== p.id && navigate(teamPath(spaceId, `projects/${p.id}`))}
                          onContextMenu={(e) => {
                            setMenuId(p.id);
                            ctx.onContextMenu(e);
                          }}
                        >
                          <td className="w-full max-w-0 py-2 pl-4 pr-2">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="flex w-5 shrink-0 justify-center">
                                <ProjectIcon value={p.icon} />
                              </span>
                              {renaming === p.id ? (
                                <RenameInput initial={p.title} label={t('field.title')} onDone={(title) => void rename(p, title)} />
                              ) : (
                                <span className="truncate" title={p.title}>
                                  {p.title}
                                </span>
                              )}
                              {pinned.has(p.id) && <Pin size={12} className="shrink-0 text-[var(--text-tertiary)]" fill="currentColor" />}
                            </span>
                          </td>
                          <td className={td}>
                            <span className="flex items-center gap-1.5">
                              <PriorityIcon priority={p.priority} />
                              {t(`priority.${p.priority}`)}
                            </span>
                          </td>
                          <td className={td}>
                            <span className="flex items-center gap-1.5">
                              <ProjectStatusIcon status={p.status} />
                              {t(`status.${p.status}`)}
                              <RunSignals signal={signals.get(p.id)} />
                            </span>
                          </td>
                          <td className={td}>
                            <ProgressBar done={p.done_count} total={p.issue_count} />
                          </td>
                          {showLead && (
                            <td className={td}>
                              {lead ? (
                                <span className="flex max-w-40 items-center gap-1.5">
                                  <ActorAvatar name={lead} type={p.lead_type} />
                                  <span className="truncate">{lead}</span>
                                </span>
                              ) : (
                                <span className="text-[var(--text-tertiary)]">—</span>
                              )}
                            </td>
                          )}
                          {showMeta && <td className={`${td} tabular-nums`}>{p.issue_count}</td>}
                          {showMeta && <td className={`${td} text-[var(--text-secondary)]`}>{new Date(p.created_at).toLocaleDateString()}</td>}
                          <td className="pr-2" onClick={(e) => e.stopPropagation()}>
                            <ProjectMenu
                              pinned={pinned.has(p.id)}
                              onRename={() => setRenaming(p.id)}
                              onTogglePin={() => void toggle(p.id).catch((e: Error) => setError(e.message))}
                              onDelete={canDeleteProject(role) ? () => void remove(p) : undefined}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
      {(() => {
        const p = menuId ? projects.find((x) => x.id === menuId) : undefined;
        return (
          p && (
            <ProjectMenu
              ctx={ctx}
              pinned={pinned.has(p.id)}
              onRename={() => setRenaming(p.id)}
              onTogglePin={() => void toggle(p.id).catch((e: Error) => setError(e.message))}
              onDelete={canDeleteProject(role) ? () => void remove(p) : undefined}
            />
          )
        );
      })()}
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
