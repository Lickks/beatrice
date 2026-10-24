/**
 * 项目详情（照 Multica project-detail）：头部（图标、名称、置顶、删除）；主栏是项目内任务（按项目工作流的列分组），
 * 可就地新建任务；右栏是属性（含工作流）、进度、描述（进执行上下文）与资源。
 */
import { Pin, PinOff, Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input, Textarea } from '@/components/ui/input';

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { DateInput, Field, LeadSelect, PrioritySelect, ProgressBar, StatusSelect } from '../projects/controls';
import {
  type TeamProject,
  type TeamProjectResource,
  actorName,
  canDeleteProject,
  leadKey,
  parseLeadKey,
  usePinnedProjects,
  useSpaceActors,
} from '../projects/model';
import { ResourcesSection } from '../projects/ResourcesSection';
import { ProjectWorkflowRow } from '../workflows/ProjectWorkflowRow';
import { useIssueStatuses } from '../workflows/useIssueStatuses';

interface ProjectIssue {
  id: string;
  identifier: string;
  title: string;
  status: string;
  status_name?: string;
  priority: string;
  assignee_type: string | null;
  assignee_id: string | null;
}

export function ProjectDetailPage() {
  const { t } = useTranslation('teamProjects');
  const spaceId = useTeamSpaceId();
  const projectId = useParams<{ projectId: string }>().projectId ?? '';
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const { actors, role } = useSpaceActors(spaceId);
  const { pinned, toggle } = usePinnedProjects(spaceId);
  const { statuses } = useIssueStatuses(spaceId, projectId);
  const [project, setProject] = useState<TeamProject | null>(null);
  const [resources, setResources] = useState<TeamProjectResource[]>([]);
  const [issues, setIssues] = useState<ProjectIssue[]>([]);
  const [title, setTitle] = useState('');
  const [icon, setIcon] = useState('');
  const [newIssue, setNewIssue] = useState('');
  const [editingDescription, setEditingDescription] = useState(false);
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);

  const loadProject = useCallback(() => {
    teamApi
      .get<TeamProject>(`/team/v1/projects/${projectId}`)
      .then((p) => {
        setProject(p);
        setTitle(p.title);
        setIcon(p.icon);
        setMissing(false);
      })
      .catch(() => setMissing(true));
  }, [projectId]);
  const loadResources = useCallback(() => {
    teamApi
      .get<TeamProjectResource[]>(`/team/v1/projects/${projectId}/resources`)
      .then((list) => setResources(Array.isArray(list) ? list : []))
      .catch(() => setResources([]));
  }, [projectId]);
  const loadIssues = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<{ issues: ProjectIssue[] }>(`/team/v1/spaces/${spaceId}/issues?project=${encodeURIComponent(projectId)}`)
      .then((r) => setIssues(Array.isArray(r?.issues) ? r.issues : []))
      .catch(() => setIssues([]));
  }, [spaceId, projectId]);

  useEffect(() => {
    loadProject();
    loadResources();
    loadIssues();
  }, [loadProject, loadResources, loadIssues]);

  useTeamEvents((e) => {
    const payload = (e.payload ?? {}) as { project_id?: string; project?: { id?: string } };
    if (e.type === 'reset') {
      loadProject();
      loadResources();
      loadIssues();
    } else if (e.type === 'project:deleted' && payload.project_id === projectId) {
      navigate(teamPath(spaceId, 'projects'));
    } else if (e.type.startsWith('project:') && payload.project?.id === projectId) {
      loadProject();
    } else if (e.type.startsWith('project_resource:') && payload.project_id === projectId) {
      loadResources();
      loadProject();
    } else if (e.type.startsWith('issue:')) {
      loadIssues();
      loadProject();
    }
  });

  const update = useCallback(
    async (patch: Record<string, unknown>) => {
      try {
        const next = await teamApi.patch<TeamProject>(`/team/v1/projects/${projectId}`, patch);
        setProject(next);
        setError('');
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [projectId],
  );

  /** 按工作流的列排；不在列里的状态（切换工作流前留下的）排在后面 */
  const grouped = useMemo(() => {
    const groups = new Map<string, ProjectIssue[]>();
    for (const issue of issues) groups.set(issue.status, [...(groups.get(issue.status) ?? []), issue]);
    const order = statuses.map((s) => s.key);
    const rank = (s: string) => (order.includes(s) ? order.indexOf(s) : order.length);
    return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b));
  }, [issues, statuses]);

  const createIssue = async () => {
    if (!newIssue.trim()) return;
    try {
      await teamApi.post(`/team/v1/spaces/${spaceId}/issues`, { title: newIssue.trim(), project_id: projectId });
      setNewIssue('');
      loadIssues();
      loadProject();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const remove = async () => {
    if (!project) return;
    const ok = confirm
      ? await confirm.confirm({
          title: t('action.deleteTitle', { name: project.title }),
          description: t('action.deleteHint'),
          confirmText: t('action.delete'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    try {
      await teamApi.del(`/team/v1/projects/${projectId}`);
      navigate(teamPath(spaceId, 'projects'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (missing) {
    return (
      <TeamPage title={t('page.title')}>
        <p className="p-6 text-sm text-muted-foreground">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (!project) return <TeamPage title={t('page.title')} />;

  const isPinned = pinned.has(project.id);
  const aside = (
    <div>
      <section className="border-b border-[var(--border-default)] p-4">
        <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('detail.properties')}</h3>
        <Field label={t('field.status')}>
          <StatusSelect value={project.status} onChange={(v) => void update({ status: v })} />
        </Field>
        <Field label={t('field.priority')}>
          <PrioritySelect value={project.priority} onChange={(v) => void update({ priority: v })} />
        </Field>
        <Field label={t('field.lead')}>
          <LeadSelect actors={actors} value={leadKey(project.lead_type, project.lead_id)} onChange={(k) => void update(parseLeadKey(k))} />
        </Field>
        <div className="mb-3">
          <ProjectWorkflowRow
            spaceId={spaceId}
            project={{
              id: project.id,
              title: project.title,
              lead_type: project.lead_type,
              lead_id: project.lead_id,
              workflow_id: project.workflow_id ?? null,
            }}
          />
        </div>
        <div className="grid grid-cols-2 gap-x-2">
          <Field label={t('field.startDate')}>
            <DateInput value={project.start_date} onChange={(v) => void update({ start_date: v })} ariaLabel={t('field.startDate')} />
          </Field>
          <Field label={t('field.dueDate')}>
            <DateInput value={project.due_date} onChange={(v) => void update({ due_date: v })} ariaLabel={t('field.dueDate')} />
          </Field>
        </div>
      </section>
      <section className="border-b border-[var(--border-default)] p-4">
        <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('field.progress')}</h3>
        <ProgressBar done={project.done_count} total={project.issue_count} />
      </section>
      <section className="border-b border-[var(--border-default)] p-4">
        <div className="mb-1 flex items-center justify-between">
          <h3 className="text-xs font-medium text-muted-foreground">{t('field.description')}</h3>
          {!editingDescription && (
            <Button
              variant="secondary"
              size="xxs"
              compact
              onClick={() => {
                setDescription(project.description);
                setEditingDescription(true);
              }}
            >
              {t('action.edit')}
            </Button>
          )}
        </div>
        <p className="mb-2 text-xs text-muted-foreground">{t('detail.descriptionHint')}</p>
        {editingDescription ? (
          <>
            <Textarea value={description} onChange={setDescription} rows={6} aria-label={t('field.description')} autoFocus />
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="secondary" size="xs" onClick={() => setEditingDescription(false)}>
                {t('action.cancel')}
              </Button>
              <Button
                variant="primary"
                size="xs"
                onClick={() => void update({ description }).then(() => setEditingDescription(false))}
              >
                {t('action.save')}
              </Button>
            </div>
          </>
        ) : project.description ? (
          <div className="text-sm">
            <MarkdownRenderer content={project.description} workingDir="" />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t('detail.noDescription')}</p>
        )}
      </section>
      <ResourcesSection
        spaceId={spaceId}
        projectId={projectId}
        resources={resources}
        onChanged={() => {
          loadResources();
          loadProject();
        }}
        onError={setError}
      />
    </div>
  );

  return (
    <TeamPage
      title={
        <span className="flex items-center gap-2">
          <span>{project.icon || '📁'}</span>
          <span className="truncate">{project.title}</span>
        </span>
      }
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            compact
            aria-label={isPinned ? t('action.unpin') : t('action.pin')}
            onClick={() => void toggle(project.id).catch((e: Error) => setError(e.message))}
          >
            {isPinned ? <PinOff size={14} /> : <Pin size={14} />}
          </Button>
          {canDeleteProject(role) && (
            <Button variant="secondary" tone="danger" size="sm" compact aria-label={t('action.delete')} onClick={() => void remove()}>
              <Trash2 size={14} />
            </Button>
          )}
        </>
      }
      aside={aside}
    >
      <div className="p-4">
        <div className="mb-4 flex items-center gap-2">
          <div className="w-14">
            <Input value={icon} onChange={setIcon} onBlur={() => icon !== project.icon && void update({ icon })} size="md" ariaLabel={t('field.icon')} placeholder="📁" />
          </div>
          <Input
            className="min-w-0 flex-1"
            value={title}
            onChange={setTitle}
            onBlur={() => (title.trim() && title !== project.title ? void update({ title }) : setTitle(project.title))}
            size="md"
            ariaLabel={t('field.title')}
          />
        </div>
        {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}

        <div className="mb-2 flex items-center gap-2">
          <h2 className="flex-1 text-sm font-medium">
            {t('detail.issues')} <span className="text-muted-foreground">{issues.length}</span>
          </h2>
        </div>
        <form
          className="mb-4 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void createIssue();
          }}
        >
          <Input className="min-w-0 flex-1" value={newIssue} onChange={setNewIssue} size="md" placeholder={t('detail.newIssuePlaceholder')} ariaLabel={t('detail.newIssue')} />
          <Button type="submit" variant="secondary" size="sm" disabled={!newIssue.trim()}>
            <Plus size={14} /> {t('detail.newIssue')}
          </Button>
        </form>

        {issues.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">{t('detail.noIssues')}</p>}
        {grouped.map(([status, list]) => (
          <div key={status} className="mb-4">
            <h3 className="mb-1 text-xs font-medium text-muted-foreground">
              {list[0].status_name || status} · {list.length}
            </h3>
            <ul>
              {list.map((issue) => (
                <li key={issue.id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
                    onClick={() => navigate(teamPath(spaceId, `issues/${issue.id}`))}
                  >
                    <span className="w-16 shrink-0 text-xs tabular-nums text-muted-foreground">{issue.identifier}</span>
                    <span className="min-w-0 flex-1 truncate">{issue.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{actorName(actors, issue.assignee_type, issue.assignee_id)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </TeamPage>
  );
}
