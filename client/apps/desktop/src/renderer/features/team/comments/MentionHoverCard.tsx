/**
 * 悬停卡片（照 Multica issue-hover-card / link-hover-card）：鼠标在提及或链接上停一会儿弹出，移到卡片上不关。
 *
 * - 任务：编号 · 状态、优先级、完整标题、描述前两行、负责人、项目、截止日期（Multica 还有父任务、子任务进度、PR、创建者，这里不取）
 * - 项目：图标 + 名称、状态、描述前三行、负责人
 * - 数字员工：头像 + 名称、描述、所有者；成员：名字 + 角色（Multica 的成员 / 员工卡在头像上，这里挂在提及上）
 * - 外链（TeamMarkdown 里的 http(s) 链接）：地址 + 复制 / 打开
 *
 * 卡片内容只在打开时才挂载，打开前不发请求。
 */
import { Copy, ExternalLink } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { useIssueCatalog } from '../issues/catalog';
import { PriorityIcon, StatusIcon } from '../issues/icons';
import { ActorAvatar, useStatusLabel } from '../issues/pickers';
import type { TeamIssue } from '../issues/types';
import { ProjectIcon } from '../projects/pickers';
import type { TeamProject } from '../projects/model';

const SHOW_DELAY = 500;
const HIDE_DELAY = 150;

// ponytail: 同一对象 30 秒内只取一次，不跟实时事件失效；要秒级跟上改名再接 issue:updated
const TTL_MS = 30_000;
const cache = new Map<string, { at: number; promise: Promise<unknown> }>();

function cached<T>(path: string): Promise<T | null> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise as Promise<T | null>;
  const promise = Promise.resolve()
    .then(() => teamApi.get<T & { id?: string }>(path))
    .then((v) => (v?.id ? v : null))
    .catch(() => null);
  cache.set(path, { at: Date.now(), promise });
  return promise;
}

export const loadIssue = (id: string) => cached<TeamIssue>(`/team/v1/issues/${encodeURIComponent(id)}`);
const loadProject = (id: string) => cached<TeamProject>(`/team/v1/projects/${encodeURIComponent(id)}`);
const loadEmployee = (id: string) =>
  cached<{ id: string; name: string; description?: string; owner_id: string }>(`/team/v1/employees/${encodeURIComponent(id)}`);

/** 测试用 */
export function resetMentionCacheForTest() {
  cache.clear();
}

function useLoaded<T>(load: () => Promise<T | null>, key: string): T | null | undefined {
  const [value, setValue] = useState<T | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void load().then((v) => alive && setValue(v));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return value;
}

/** 停 0.5 秒打开、移开 0.15 秒关；移到卡片上取消关闭 */
function useHoverOpen() {
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const schedule = (next: boolean) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), next ? SHOW_DELAY : HIDE_DELAY);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { open, setOpen, schedule, keep: () => window.clearTimeout(timer.current) };
}

const CARD = 'z-[10001] w-80 max-w-[calc(100vw-1rem)] p-3 text-xs';

export function HoverCard({ label, card, children }: { label: string; card: ReactNode; children: ReactNode }) {
  const hover = useHoverOpen();
  return (
    <Popover open={hover.open} onOpenChange={hover.setOpen}>
      <PopoverAnchor asChild>
        <span className="inline" onMouseEnter={() => hover.schedule(true)} onMouseLeave={() => hover.schedule(false)}>
          {children}
        </span>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        role="dialog"
        aria-label={label}
        className={CARD}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onMouseEnter={hover.keep}
        onMouseLeave={() => hover.schedule(false)}
      >
        {card}
      </PopoverContent>
    </Popover>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="whitespace-nowrap text-[var(--text-tertiary)]">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]">{children}</dd>
    </>
  );
}

const plain = (md: string) =>
  md
    .replace(/\[@?([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#*>`_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function Missing({ label }: { label: string }) {
  const { t } = useTranslation('teamIssues');
  return (
    <div className="flex flex-col gap-1">
      <span className="font-medium text-[var(--text-secondary)]">{label}</span>
      <span className="text-[var(--text-tertiary)]">{t('hoverCard.notFound')}</span>
    </div>
  );
}

const Loading = () => <div className="h-10 animate-pulse rounded bg-[var(--surface-chip)]" aria-busy />;

function IssueCard({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const issue = useLoaded(() => loadIssue(id), id);
  if (issue === undefined) return <Loading />;
  if (!issue) return <Missing label={label} />;
  const status = catalog.status(issue.status);
  const assignee = issue.assignee_type && issue.assignee_id ? catalog.actorName(issue.assignee_type, issue.assignee_id) : '';
  const project = catalog.projects.find((p) => p.id === issue.project_id);
  const preview = plain(issue.description || '');
  return (
    <div className="flex flex-col gap-2" data-hover-card="issue">
      <div className="flex items-center justify-between gap-3 text-[var(--text-secondary)]">
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusIcon status={status} category={issue.status_category} />
          <span className="shrink-0 font-medium">{issue.identifier}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{statusLabel(status, issue.status)}</span>
        </span>
        {issue.priority && issue.priority !== 'none' && (
          <span className="flex shrink-0 items-center gap-1">
            <PriorityIcon priority={issue.priority} />
            {t(`priority.${issue.priority}`)}
          </span>
        )}
      </div>
      <p className="break-words text-sm font-medium text-[var(--text-primary)]">{issue.title}</p>
      {preview && <p className="line-clamp-2 text-[var(--text-secondary)]">{preview}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 border-t border-[var(--border-default)] pt-2">
        <Row label={t('field.assignee')}>
          {assignee ? (
            <>
              <ActorAvatar name={assignee} type={issue.assignee_type} id={issue.assignee_id} />
              <span className="truncate">{assignee}</span>
            </>
          ) : (
            <span className="text-[var(--text-tertiary)]">{t('hoverCard.unassigned')}</span>
          )}
        </Row>
        {project && (
          <Row label={t('field.project')}>
            <ProjectIcon value={project.icon} size={13} />
            <span className="truncate">{project.title}</span>
          </Row>
        )}
        {issue.due_date && <Row label={t('field.dueDate')}>{issue.due_date}</Row>}
      </dl>
    </div>
  );
}

function ProjectCard({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation('teamIssues');
  const { t: tp } = useTranslation('teamProjects');
  const catalog = useIssueCatalog();
  const project = useLoaded(() => loadProject(id), id);
  if (project === undefined) return <Loading />;
  if (!project) return <Missing label={label} />;
  const lead = project.lead_type && project.lead_id ? catalog.actorName(project.lead_type, project.lead_id) : '';
  const preview = plain(project.description || '');
  return (
    <div className="flex flex-col gap-2" data-hover-card="project">
      <div className="flex min-w-0 items-center gap-1.5">
        <ProjectIcon value={project.icon} size={14} />
        <span className="truncate text-sm font-medium text-[var(--text-primary)]">{project.title}</span>
        <span className="ml-auto shrink-0 text-[var(--text-secondary)]">{tp(`status.${project.status}`)}</span>
      </div>
      {preview && <p className="line-clamp-3 text-[var(--text-secondary)]">{preview}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 border-t border-[var(--border-default)] pt-2">
        <Row label={t('hoverCard.lead')}>
          {lead ? (
            <>
              <ActorAvatar name={lead} type={project.lead_type} id={project.lead_id} />
              <span className="truncate">{lead}</span>
            </>
          ) : (
            <span className="text-[var(--text-tertiary)]">{t('hoverCard.unassigned')}</span>
          )}
        </Row>
        <Row label={t('hoverCard.issues')}>
          {t('hoverCard.issueProgress', { done: project.done_count, total: project.issue_count })}
        </Row>
      </dl>
    </div>
  );
}

function EmployeeCard({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const emp = useLoaded(() => loadEmployee(id), id);
  if (emp === undefined) return <Loading />;
  if (!emp) return <Missing label={label} />;
  const owner = catalog.actorName('member', emp.owner_id);
  return (
    <div className="flex flex-col gap-2" data-hover-card="employee">
      <div className="flex min-w-0 items-center gap-2">
        <ActorAvatar name={emp.name} type="employee" id={emp.id} className="h-6 w-6 text-xs" />
        <span className="truncate text-sm font-medium text-[var(--text-primary)]">{emp.name}</span>
        <span className="ml-auto shrink-0 text-[var(--text-secondary)]">{t('mention.kind.employee')}</span>
      </div>
      {emp.description && <p className="line-clamp-3 text-[var(--text-secondary)]">{emp.description}</p>}
      {owner && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 border-t border-[var(--border-default)] pt-2">
          <Row label={t('hoverCard.owner')}>
            <ActorAvatar name={owner} type="member" />
            <span className="truncate">{owner}</span>
          </Row>
        </dl>
      )}
    </div>
  );
}

function MemberCard({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation('teamSpaces');
  const member = useIssueCatalog().members.find((m) => m.user_id === id);
  if (!member) return <Missing label={label} />;
  const name = member.display_name || member.username;
  return (
    <div className="flex min-w-0 items-center gap-2" data-hover-card="member">
      <ActorAvatar name={name} type="member" className="h-6 w-6 text-xs" />
      <span className="truncate text-sm font-medium text-[var(--text-primary)]">{name}</span>
      <span className="ml-auto shrink-0 text-[var(--text-secondary)]">{t(`roles.${member.role}`)}</span>
    </div>
  );
}

/** 有悬停卡片的提及种类；其余（小队、自动化、@all）只是 chip */
export function mentionCard(kind: string, id: string, label: string): ReactNode | null {
  switch (kind) {
    case 'issue':
      return <IssueCard id={id} label={label} />;
    case 'project':
      return <ProjectCard id={id} label={label} />;
    case 'employee':
      return <EmployeeCard id={id} label={label} />;
    case 'member':
      return <MemberCard id={id} label={label} />;
    default:
      return null;
  }
}

/**
 * 容器里 http(s) 外链的悬停卡片（照 Multica useLinkHover）：在容器上监听 mouseover，不改 Markdown 渲染。
 * 提及 chip 不是 <a>，不会弹。
 */
export function useLinkHoverCard(container: RefObject<HTMLElement | null>): ReactNode {
  const { t } = useTranslation('teamIssues');
  const hover = useHoverOpen();
  const [link, setLink] = useState<{ href: string; rect: DOMRect } | null>(null);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const over = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.('a');
      const href = a?.getAttribute('href') ?? '';
      if (!a || !/^https?:\/\//i.test(href)) return;
      setLink({ href, rect: a.getBoundingClientRect() });
      hover.schedule(true);
    };
    const out = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest?.('a')) hover.schedule(false);
    };
    el.addEventListener('mouseover', over);
    el.addEventListener('mouseout', out);
    return () => {
      el.removeEventListener('mouseover', over);
      el.removeEventListener('mouseout', out);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [container]);
  if (!link) return null;
  const { href, rect } = link;
  return (
    <Popover open={hover.open} onOpenChange={hover.setOpen}>
      {createPortal(
        <PopoverAnchor asChild>
          <span aria-hidden style={{ position: 'fixed', left: rect.left, top: rect.top, width: rect.width, height: rect.height, pointerEvents: 'none' }} />
        </PopoverAnchor>,
        document.body,
      )}
      <PopoverContent
        align="start"
        role="dialog"
        aria-label={t('hoverCard.link')}
        className="z-[10001] flex w-auto max-w-[min(28rem,calc(100vw-1rem))] items-center gap-1 p-1 pl-2.5 text-xs"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onMouseEnter={hover.keep}
        onMouseLeave={() => hover.schedule(false)}
        data-hover-card="link"
      >
        <span className="min-w-0 truncate text-[var(--text-secondary)]" title={href}>
          {href}
        </span>
        <button
          type="button"
          aria-label={t('hoverCard.copyLink')}
          title={t('hoverCard.copyLink')}
          className="shrink-0 rounded p-1 hover:bg-[var(--surface-hover)]"
          onClick={() =>
            void navigator.clipboard
              ?.writeText(href)
              .then(() => toast.success(t('hoverCard.linkCopied')))
              .catch(() => {})
          }
        >
          <Copy className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label={t('hoverCard.openLink')}
          title={t('hoverCard.openLink')}
          className="shrink-0 rounded p-1 hover:bg-[var(--surface-hover)]"
          onClick={() => void window.electronAPI?.openExternal(href)}
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </button>
      </PopoverContent>
    </Popover>
  );
}
