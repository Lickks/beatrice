/**
 * 项目详情（照 Multica project-detail）：顶栏是面包屑「项目 › 项目名」（点「项目」回列表）+ 置顶 + 「⋮」（和列表行同一份菜单）+「属性」开关；
 * 主栏是图标按钮 + 单行大号标题（超长省略、悬停看全名、点了或菜单「重命名项目」才编辑）和项目内任务
 * （任务页同一个 IssuesView，限定本项目，默认看板、空列折叠成竖条，显示配置按项目单存）；
 * 右栏卡片：属性（状态、优先级、负责人、起止日期、工作流）、进度（含「N 条任务运行失败」和具体原因）、本项目任务挂着的目标、描述（进执行上下文）、资源（拉取失败的标红）。
 * 属性栏用 TeamPage 的「属性」开关收起（记住开合）；页面够宽（ASIDE_MIN_PAGE）时默认常驻、把看板往左挤（看板放不下的列靠右缘「›」和滚动条），
 * 不够宽时默认收起、点开浮在右侧（正文盖遮罩，点遮罩收回）；收起时标题下面留进度和「N 条任务运行失败」，有运行失败时「属性」开关上标红点；
 * 失败是某个资源拉不下来时，点「N 条任务运行失败」直接打开属性栏、滚到那张标红的资源卡（能看到原因和「编辑」）。
 * 项目数据没回来前画标题 + 正文 + 属性栏骨架；请求失败（不是 404）是红字 + 「重试」，404 才写「未找到该项目」。
 */
import { AlertCircle, ChevronRight, Pin } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Textarea } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { TeamPage, WhenAsideHidden } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { ProjectGoals } from '../goals/ProjectGoals';
import { IssueCatalogProvider } from '../issues/catalog';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { IssuesView } from '../issues/IssuesView';
import { DateField } from '../issues/pickers';
import { useFailedRuns } from '../issues/useIssues';
import type { TeamIssue, TeamRun } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';
import { ProgressBar, PropRow } from '../projects/controls';
import {
  type TeamProject,
  type TeamProjectResource,
  canDeleteProject,
  leadKey,
  parseLeadKey,
  resourceFailure,
  resourceMode,
  runErrorDetail,
  usePinnedProjects,
  useSpaceActors,
} from '../projects/model';
import { LeadPicker, ProjectIconPicker, ProjectPriorityPicker, ProjectStatusPicker } from '../projects/pickers';
import { ProjectMenu } from '../projects/ProjectMenu';
import { ResourcesSection } from '../projects/ResourcesSection';
import { ProjectWorkflowRow } from '../workflows/ProjectWorkflowRow';

type ProjectIssue = Pick<TeamIssue, 'id' | 'identifier' | 'title'>;

/** 手动收起属性栏（所有项目共用一个偏好，照 Multica 记在本机） */
const ASIDE_HIDDEN_KEY = 'team.project.asideHidden';
/**
 * 页面（不含左侧导航）宽到这个值就常驻属性栏（照 Multica 的停靠栏）：1600 宽的窗口带 360 的侧栏（页面 1240）也常驻，
 * 资源和描述不用多点一次；再窄才收进「属性」开关。页面不到 ASIDE_WIDE_PAGE 时属性栏收到 288，多给看板一点。
 */
const ASIDE_MIN_PAGE = 1100;
const ASIDE_WIDE_PAGE = 1400;

/** 右栏一组：和 Solo 设置页同款不透明圆角卡片。 */
function Card({ title, extra, children }: { title?: ReactNode; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-3.5">
      {(title || extra) && (
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-[var(--text-secondary)]">{title}</h3>
          {extra}
        </div>
      )}
      {children}
    </section>
  );
}

/** 大号标题：平时是单行纯文本（超长省略，悬停看全名），点一下（或菜单「重命名项目」）才变成输入框；回车 / 失焦保存，Esc 放弃。 */
function ProjectTitle({
  title,
  draft,
  setDraft,
  onSave,
}: {
  title: string;
  /** 正在编辑时的草稿（null = 没在编辑） */
  draft: string | null;
  setDraft: (draft: string | null) => void;
  onSave: (title: string) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const commit = () => {
    const next = draft?.trim();
    setDraft(null);
    if (next && next !== title) onSave(next);
  };
  if (draft !== null) {
    return (
      <input
        autoFocus
        aria-label={t('field.title')}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
          if (e.key === 'Escape') setDraft(null);
        }}
        className="-mx-1.5 min-w-0 flex-1 rounded-md bg-[var(--surface-elevated)] px-1.5 text-xl font-semibold outline-none ring-1 ring-[var(--border-default)]"
      />
    );
  }
  return (
    <h2 className="min-w-0 flex-1 text-xl font-semibold leading-snug" title={title}>
      <button
        type="button"
        title={title}
        className="-mx-1.5 block max-w-full cursor-text truncate rounded-md px-1.5 text-left hover:bg-[var(--surface-hover)]"
        onClick={() => setDraft(title)}
      >
        {title}
      </button>
    </h2>
  );
}

/**
 * 「N 条任务运行失败」：点开列出这些任务、失败原因和报错里的具体原因（如「地址无法解析」），点一条进任务详情。
 * 给了 onClick 就不弹列表，点了交给调用方（属性栏收起时用来打开属性栏、定位到出错的资源卡）。
 */
function FailedIssues({
  issues,
  runs,
  onOpen,
  onClick,
  className,
}: {
  issues: ProjectIssue[];
  runs: Map<string, TeamRun>;
  onOpen: (id: string) => void;
  onClick?: () => void;
  className?: string;
}) {
  const { t } = useTranslation('teamProjects');
  const tr = useTranslation('teamRuns').t;
  const failed = issues.filter((i) => runs.has(i.id));
  if (!failed.length) return null;
  const reason = (run: TeamRun) => {
    const code = run.failure_reason ?? 'agent_error.unknown';
    return tr(`failure.${code}`, { defaultValue: code });
  };
  const trigger = (
    <button
      type="button"
      className={cn('flex items-center gap-1.5 rounded-md text-xs text-[var(--error-fg)] hover:underline', className)}
      data-testid="project-failed-runs"
      onClick={onClick}
    >
      <AlertCircle size={13} />
      {t('detail.failedRuns', { count: failed.length })}
    </button>
  );
  if (onClick) return trigger;
  return (
    <Popover>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] w-80 p-1">
        {failed.map((issue) => {
          const run = runs.get(issue.id)!;
          const detail = runErrorDetail(run.error, t);
          return (
            <button
              key={issue.id}
              type="button"
              className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
              onClick={() => onOpen(issue.id)}
            >
              <span className="flex w-full min-w-0 items-center gap-2 text-sm">
                <span className="shrink-0 text-xs tabular-nums text-[var(--text-secondary)]">{issue.identifier}</span>
                <span className="min-w-0 truncate">{issue.title}</span>
              </span>
              <span className="w-full truncate text-xs text-[var(--error-fg)]">
                {run.employee_name} · {reason(run)}
              </span>
              {detail && (
                <span className="line-clamp-2 w-full break-words text-xs text-[var(--text-secondary)]" title={run.error ?? undefined}>
                  {detail}
                </span>
              )}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

export function ProjectDetailPage() {
  const { t } = useTranslation('teamProjects');
  const spaceId = useTeamSpaceId();
  const projectId = useParams<{ projectId: string }>().projectId ?? '';
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const { actors, role } = useSpaceActors(spaceId);
  const { pinned, toggle } = usePinnedProjects(spaceId);
  const failedRuns = useFailedRuns(spaceId);
  const [project, setProject] = useState<TeamProject | null>(null);
  const [resources, setResources] = useState<TeamProjectResource[]>([]);
  const [issues, setIssues] = useState<ProjectIssue[]>([]);
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [editingDescription, setEditingDescription] = useState(false);
  const [description, setDescription] = useState('');
  const [missing, setMissing] = useState(false);
  /** 没拿到项目、又不是 404（断网 / 服务端出错）：给「重试」 */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const fixed = useMemo(() => ({ project: [projectId] }), [projectId]);
  const projectFailed = useMemo(() => issues.flatMap((i) => failedRuns.get(i.id) ?? []), [issues, failedRuns]);
  const failingResource = useMemo(() => resources.find((r) => resourceFailure(r, projectFailed)), [resources, projectFailed]);
  /** 要打开属性栏并滚到的资源卡；n 每点一次加一，重复点也会再滚一次 */
  const [focusResource, setFocusResource] = useState<{ id: string; n: number; edit?: boolean } | null>(null);
  // ?fix=repo（自动化「去项目改仓库地址」）：打开属性栏，直接编辑出问题的仓库资源。参数留在地址里，
  // 同一次进入（location.key）只打开一次，资源列表刷新不会再弹编辑
  const location = useLocation();
  const fixHandled = useRef<string | null>(null);
  useEffect(() => {
    if (fixHandled.current === location.key || new URLSearchParams(location.search).get('fix') !== 'repo') return;
    const target = failingResource ?? resources.find((r) => resourceMode(r) === 'worktree');
    if (!target) return;
    fixHandled.current = location.key;
    setFocusResource((f) => ({ id: target.id, n: (f?.n ?? 0) + 1, edit: true }));
  }, [location.key, location.search, resources, failingResource]);

  const loadProject = useCallback(() => {
    teamApi
      .get<TeamProject>(`/team/v1/projects/${projectId}`)
      .then((p) => {
        setProject(p);
        setMissing(false);
        setLoadError(null);
      })
      .catch((error) => {
        const e = decodeTeamError(error);
        if (e.status === 404 || e.status === 403) setMissing(true);
        else setLoadError(e.message);
      });
  }, [projectId]);
  const loadResources = useCallback(() => {
    teamApi
      .get<TeamProjectResource[]>(`/team/v1/projects/${projectId}/resources`)
      .then((list) => setResources(Array.isArray(list) ? list : []))
      .catch(() => setResources([]));
  }, [projectId]);
  // 只给「N 条任务运行失败」用（编号、标题）；任务区自己取数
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

  useEffect(() => {
    if (!created) return;
    const h = setTimeout(() => setCreated(null), 2000);
    return () => clearTimeout(h);
  }, [created]);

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

  const projectRef = useRef(project);
  projectRef.current = project;
  /** 先显示新值，失败只退回这次改的字段并 toast（照 Multica useUpdateProject 的乐观更新）；返回是否成功 */
  const update = useCallback(
    async (patch: Record<string, unknown>) => {
      const before = projectRef.current;
      setProject((cur) => (cur ? { ...cur, ...patch } : cur));
      try {
        const next = await teamApi.patch<TeamProject>(`/team/v1/projects/${projectId}`, patch);
        setProject(next);
        return true;
      } catch (e) {
        const back = Object.fromEntries(Object.keys(patch).map((k) => [k, before?.[k as keyof TeamProject]]));
        setProject((cur) => (cur ? { ...cur, ...back } : cur));
        toast.error(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [projectId],
  );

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
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const breadcrumb = (
    <span className="flex min-w-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
      <button
        type="button"
        className="shrink-0 rounded px-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        onClick={() => navigate(teamPath(spaceId, 'projects'))}
      >
        {t('page.title')}
      </button>
      {project && (
        <>
          <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />
          <span className="truncate" title={project.title}>{project.title}</span>
        </>
      )}
    </span>
  );

  if (missing) {
    return (
      <TeamPage title={breadcrumb}>
        <p className="p-6 text-sm text-[var(--text-secondary)]">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (!project) {
    return (
      <TeamPage title={breadcrumb}>
        {loadError ? <LoadFailed message={loadError} onRetry={() => { setLoadError(null); loadProject(); }} /> : <SkeletonDetail aside />}
      </TeamPage>
    );
  }

  const isPinned = pinned.has(project.id);
  const openIssue = (id: string) => navigate(teamPath(spaceId, `issues/${id}`));
  const aside = (
    <div className="space-y-3 p-3">
      <Card title={t('detail.properties')}>
        <PropRow label={t('field.status')}>
          <ProjectStatusPicker value={project.status} onChange={(v) => void update({ status: v })} />
        </PropRow>
        <PropRow label={t('field.priority')}>
          <ProjectPriorityPicker value={project.priority} onChange={(v) => void update({ priority: v })} />
        </PropRow>
        <PropRow label={t('field.lead')}>
          <LeadPicker actors={actors} value={leadKey(project.lead_type, project.lead_id)} onChange={(k) => void update(parseLeadKey(k))} />
        </PropRow>
        <PropRow label={t('field.startDate')}>
          <DateField value={project.start_date} onChange={(v) => void update({ start_date: v })} ariaLabel={t('field.startDate')} />
        </PropRow>
        <PropRow label={t('field.dueDate')}>
          <DateField value={project.due_date} onChange={(v) => void update({ due_date: v })} ariaLabel={t('field.dueDate')} />
        </PropRow>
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
      </Card>
      <Card title={t('field.progress')}>
        <ProgressBar done={project.done_count} total={project.issue_count} wide />
        <FailedIssues issues={issues} runs={failedRuns} onOpen={openIssue} className="mt-2" />
      </Card>
      <ProjectGoals spaceId={spaceId} projectId={projectId} />
      <Card
        title={t('field.description')}
        extra={
          !editingDescription && (
            <Button
              variant="secondary"
              tone="quiet"
              size="xxs"
              compact
              onClick={() => {
                setDescription(project.description);
                setEditingDescription(true);
              }}
            >
              {t('action.edit')}
            </Button>
          )
        }
      >
        {editingDescription ? (
          <>
            <Textarea value={description} onChange={setDescription} rows={6} aria-label={t('field.description')} autoFocus />
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="secondary" size="xs" onClick={() => setEditingDescription(false)}>
                {t('action.cancel')}
              </Button>
              <Button variant="primary" size="xs" onClick={() => void update({ description }).then(() => setEditingDescription(false))}>
                {t('action.save')}
              </Button>
            </div>
          </>
        ) : project.description ? (
          <div className="text-sm">
            <MarkdownRenderer content={project.description} workingDir="" />
          </div>
        ) : (
          <p className="text-sm text-[var(--text-secondary)]">{t('detail.noDescription')}</p>
        )}
        <p className="mt-2 text-xs text-[var(--text-secondary)]">{t('detail.descriptionHint')}</p>
      </Card>
      <Card>
        <ResourcesSection
          spaceId={spaceId}
          projectId={projectId}
          resources={resources}
          failedRuns={projectFailed}
          focus={focusResource}
          onChanged={() => {
            loadResources();
            loadProject();
          }}
          onError={toast.error}
        />
      </Card>
    </div>
  );

  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <TeamPage
        title={breadcrumb}
        actions={
          <>
            <Button
              variant="secondary"
              tone="quiet"
              size="sm"
              compact
              aria-label={isPinned ? t('action.unpin') : t('action.pin')}
              title={isPinned ? t('action.unpin') : t('action.pin')}
              aria-pressed={isPinned}
              onClick={() => void toggle(project.id).catch((e: Error) => toast.error(e.message))}
            >
              <Pin size={14} fill={isPinned ? 'currentColor' : 'none'} />
            </Button>
            <ProjectMenu
              className="flex h-7 w-7 items-center justify-center"
              pinned={isPinned}
              onRename={() => setTitleDraft(project.title)}
              onTogglePin={() => void toggle(project.id).catch((e: Error) => toast.error(e.message))}
              onDelete={canDeleteProject(role) ? () => void remove() : undefined}
            />
          </>
        }
        aside={aside}
        asideCollapseKey={ASIDE_HIDDEN_KEY}
        asideMinPage={ASIDE_MIN_PAGE}
        asideWidePage={ASIDE_WIDE_PAGE}
        asideNarrowWidth={288}
        asideBadge={projectFailed.length > 0}
        asideOpenRequest={focusResource?.n}
      >
        <div className="flex h-full flex-col">
          <div className="flex shrink-0 items-start gap-2 px-5 pb-2 pt-4">
            <ProjectIconPicker value={project.icon} onChange={(icon) => void update({ icon })} size="lg" />
            <div className="flex min-h-9 min-w-0 flex-1 items-center">
              <ProjectTitle title={project.title} draft={titleDraft} setDraft={setTitleDraft} onSave={(title) => void update({ title })} />
            </div>
          </div>
          <WhenAsideHidden>
            <div className="flex shrink-0 items-center gap-4 px-5 pb-2" data-testid="project-summary">
              <div className="w-48">
                <ProgressBar done={project.done_count} total={project.issue_count} wide />
              </div>
              <FailedIssues
                issues={issues}
                runs={failedRuns}
                onOpen={openIssue}
                onClick={
                  failingResource && (() => setFocusResource((f) => ({ id: failingResource.id, n: (f?.n ?? 0) + 1 })))
                }
              />
            </div>
          </WhenAsideHidden>
          <div className="min-h-0 flex-1">
            <IssuesView
              key={projectId}
              spaceId={spaceId}
              fixed={fixed}
              storageKey={`team.issues.view.${spaceId}.project.${projectId}`}
              defaultMode="board"
              onCreate={(defaults) => setCreating(defaults as Partial<IssueDraft>)}
              highlightId={created}
            />
          </div>
        </div>
      </TeamPage>
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(open) => !open && setCreating(null)}
        defaults={{ ...creating, project_id: projectId }}
        onCreated={(issue) => setCreated(issue.id)}
      />
    </IssueCatalogProvider>
  );
}
