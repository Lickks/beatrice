/**
 * Team 布局的命令面板（照 Multica search-trigger / search-command）：侧栏顶部的入口按钮 + Cmd/Ctrl-K 弹层。
 * 组的顺序：页面、命令、成员、团队空间（切换）、项目、任务、已取消；空查询时只有「新建任务」和最近看过的任务。
 * 页面、命令、成员、团队空间在本地匹配（显示名包含，或别名前缀命中；成员照 Multica matchesMember，选中进成员详情）；
 * 项目和任务搜 `GET /team/v1/spaces/{id}/search?q=`。
 * ↑↓ 选择、回车执行、Esc 关闭。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Check, Clock, Copy, FolderKanban, Monitor, Moon, Plus, Search, Sun, Users, type LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SessionOrdinalBadgeKbd } from '@/features/cc-agent/sidebar/sessionOrdinalBadges';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useTheme, type Theme } from '@/hooks/useTheme';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { qs, teamApi } from '../api';
import { employeeApi, type SpaceMember } from '../employees/types';
import { CreateIssueDialog } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { IssueCatalogProvider } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import type { StatusCategory } from '../issues/types';
import { MemberFace } from '../members/MemberBits';
import { teamPath } from '../nav';
import { NAV_ROW_CLASS, UnreadBadge } from '../NavBits';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { useSpaceActors } from '../projects/model';
import { useTeamShortcut } from '../useTeamShortcut';
import type { TeamSpace } from '../useTeamSpaces';
import { recentIssues, type RecentIssue } from './recentIssues';

export interface SearchPage {
  page: string;
  /** `team:nav.<label>` */
  label: string;
  icon: LucideIcon;
}

interface IssueHit {
  id: string;
  identifier: string;
  title: string;
  status_category?: string | null;
  matched_description_snippet?: string;
  matched_comment_snippet?: string;
}

interface ProjectHit {
  id: string;
  title: string;
  status: string;
  matched_snippet?: string;
}

export interface SearchResult {
  issues: IssueHit[];
  projects: ProjectHit[];
}

interface Item {
  key: string;
  group: string;
  label: string;
  hint?: string;
  snippet?: string;
  icon?: ReactNode;
  trailing?: ReactNode;
  /** 上一次查询留下的结果：照画但不能选，免得回车跳到已经打过去的结果 */
  disabled?: boolean;
  run: () => void;
}

/** 页面的别名（照 Multica PAGE_KEYWORDS），前缀匹配。 */
const PAGE_KEYWORDS: Record<string, string[]> = {
  inbox: ['inbox', 'notifications', '收件箱', '通知'],
  'my-issues': ['my', 'issues', 'assigned', 'mine', '我的', '任务'],
  chat: ['chat', 'messages', 'conversation', '聊天', '消息', '对话'],
  issues: ['issues', 'tasks', 'bugs', '任务'],
  projects: ['projects', 'kanban', '项目'],
  autopilots: ['autopilot', 'autopilots', 'automation', 'schedule', 'cron', 'webhook', '自动化', '定时'],
  employees: ['employees', 'agents', 'bots', 'ai', '数字员工', '员工', '智能体'],
  squads: ['squads', 'teams', '小队', '团队'],
  skills: ['skills', 'library', '技能'],
  usage: ['usage', 'analytics', 'stats', 'metrics', '统计', '分析', '用量'],
  settings: ['settings', 'config', 'preferences', '设置', '配置'],
};
const SPACE_KEYWORDS = ['switch', 'workspace', 'space', '切换', '团队空间'];
/** 照 Multica：至少 3 个字母、是这几个词的前缀时列出全部成员（另加中文「成员」） */
const ALL_MEMBERS_KEYWORDS = ['members', 'people', 'users', 'team'];
const MEMBER_LIMIT = 10;

/** 照 Multica matchesMember：名字或用户名（Multica 是邮箱）包含，3 个字母起也认角色前缀 */
export function matchesMember(m: SpaceMember, q: string): boolean {
  return (
    (m.display_name || m.username).toLowerCase().includes(q) ||
    m.username.toLowerCase().includes(q) ||
    (q.length >= 3 && m.role.startsWith(q))
  );
}

export function filterMembers(members: SpaceMember[], query: string): SpaceMember[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const all = (q.length >= 3 && ALL_MEMBERS_KEYWORDS.some((k) => k.startsWith(q))) || '成员'.startsWith(q);
  return members.filter((m) => m.kind !== 'ai' && (all || matchesMember(m, q))).slice(0, MEMBER_LIMIT);
}

/** 照 Multica matchesRow：显示名任意位置包含，别名只认前缀。 */
export function matchesRow(label: string, keywords: string[], q: string): boolean {
  return label.toLowerCase().includes(q) || keywords.some((k) => k.startsWith(q));
}

const isCancelled = (category?: string | null) => category === 'closed';
const isIssueDirectHit = (i: IssueHit, q: string) =>
  i.identifier.toLowerCase() === q || i.title.trim().toLowerCase() === q || (/^\d+$/.test(q) && i.identifier.endsWith(`-${q}`));

/** 照 Multica partitionAggregatedSearchResults：未取消的项目 → 未取消的任务 → 已取消（项目再任务）；直接命中的不降。 */
export function partitionResults(r: SearchResult, query: string) {
  const q = query.trim().toLowerCase();
  const demoteIssue = (i: IssueHit) => isCancelled(i.status_category) && !isIssueDirectHit(i, q);
  const demoteProject = (p: ProjectHit) => p.status === 'cancelled' && p.title.trim().toLowerCase() !== q;
  return {
    projects: r.projects.filter((p) => !demoteProject(p)),
    issues: r.issues.filter((i) => !demoteIssue(i)),
    cancelledProjects: r.projects.filter(demoteProject),
    cancelledIssues: r.issues.filter(demoteIssue),
  };
}

const ICON = 'h-4 w-4 shrink-0 text-[var(--text-tertiary)]';

/** 新建任务弹窗，建好提示「已创建 · 查看」、留在当前页（命令面板和左侧导航「新建任务」共用）。 */
export function NewIssueDialog({ spaceId, onClose }: { spaceId: string; onClose: () => void }) {
  const onCreated = useIssueCreatedToast(spaceId);
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <CreateIssueDialog spaceId={spaceId} open onOpenChange={(v) => !v && onClose()} onCreated={onCreated} />
    </IssueCatalogProvider>
  );
}

function NewProjectDialog({ spaceId, onClose }: { spaceId: string; onClose: () => void }) {
  const navigate = useNavigate();
  const { actors } = useSpaceActors(spaceId);
  return (
    <CreateProjectDialog
      open
      onOpenChange={(v) => !v && onClose()}
      spaceId={spaceId}
      actors={actors}
      onCreated={(p) => navigate(teamPath(spaceId, `projects/${p.id}`))}
    />
  );
}

export function TeamSearch({
  spaceId,
  pages,
  spaces = [],
  unread = {},
}: {
  spaceId: string;
  pages: SearchPage[];
  /** 我加入的团队空间（切换用） */
  spaces?: TeamSpace[];
  unread?: Record<string, number>;
}) {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<{ query: string } & SearchResult>({ query: '', issues: [], projects: [] });
  const [active, setActive] = useState(0);
  const [creating, setCreating] = useState<'issue' | 'project' | null>(null);
  const [members, setMembers] = useState<SpaceMember[]>([]);

  useTeamShortcut('team-search', () => setOpen((v) => !v));
  const searchKey = useAppShortcutDisplay('team-search');

  useEffect(() => {
    const q = query.trim();
    if (!open || !q) return setResults({ query: '', issues: [], projects: [] });
    let alive = true;
    const timer = setTimeout(() => {
      teamApi
        .get<SearchResult>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/search${qs({ q })}`)
        .then((r) => alive && setResults({ query: q, issues: r?.issues ?? [], projects: r?.projects ?? [] }))
        .catch(() => alive && setResults({ query: q, issues: [], projects: [] }));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, query, spaceId]);

  // 成员在本地匹配：开始输入时取一次名册（空查询不问服务端）
  const wantMembers = open && query.trim() !== '';
  useEffect(() => {
    if (!wantMembers) return;
    let alive = true;
    void (async () => {
      let list: unknown = [];
      try {
        list = await employeeApi.members(spaceId);
      } catch {
        // 取不到就不列成员
      }
      if (alive) setMembers(Array.isArray(list) ? list : []);
    })();
    return () => {
      alive = false;
    };
  }, [wantMembers, spaceId]);

  const close = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  };

  const items = useMemo<Item[]>(() => {
    if (!open) return [];
    const q = query.trim().toLowerCase();
    const go = (page: string) => () => navigate(teamPath(spaceId, page));
    const recent = recentIssues(spaceId);
    const issueId = pathname.match(/\/issues\/([^/]+)$/)?.[1];
    const current = issueId ? recent.find((i) => i.id === decodeURIComponent(issueId)) : undefined;
    const issueItem = (i: IssueHit | RecentIssue, group: string, disabled = false): Item => ({
      key: `${group}:issue:${i.id}`,
      group,
      label: i.title,
      hint: i.identifier,
      snippet: (i as IssueHit).matched_description_snippet ?? (i as IssueHit).matched_comment_snippet,
      icon: <StatusIcon category={(i.status_category ?? undefined) as StatusCategory | undefined} />,
      disabled,
      run: go(`issues/${i.id}`),
    });
    const projectItem = (p: ProjectHit, group: string, disabled: boolean): Item => ({
      key: `${group}:project:${p.id}`,
      group,
      label: p.title,
      snippet: p.matched_snippet,
      icon: <FolderKanban className={ICON} />,
      disabled,
      run: go(`projects/${p.id}`),
    });
    const themeItem = (value: Theme, label: string, Icon: LucideIcon, keywords: string[]) => ({
      key: `theme-${value}`, label, keywords, icon: <Icon className={ICON} />,
      trailing: theme === value ? <Check aria-label={t('search.commands.currentTheme')} className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" /> : undefined,
      run: () => setTheme(value),
    });
    const commands = [
      { key: 'new-issue', label: t('search.commands.newIssue'), keywords: ['new', 'issue', 'create', 'add', '新建', '任务'],
        icon: <Plus className={ICON} />, run: () => setCreating('issue') },
      { key: 'new-project', label: t('search.commands.newProject'), keywords: ['new', 'project', 'create', 'add', '新建', '项目'],
        icon: <Plus className={ICON} />, run: () => setCreating('project') },
      ...(current
        ? [{
            key: 'copy-identifier', label: t('search.commands.copyIdentifier', { identifier: current.identifier }),
            keywords: ['copy', 'id', 'identifier', '复制', current.identifier.toLowerCase()], icon: <Copy className={ICON} />,
            run: () =>
              void navigator.clipboard
                ?.writeText(current.identifier)
                .then(() => toast.success(t('search.copied', { identifier: current.identifier })))
                .catch(() => {}),
          }]
        : []),
      themeItem('light', t('search.commands.light'), Sun, ['light', 'theme', 'appearance', 'mode', 'bright', '浅色', '主题']),
      themeItem('dark', t('search.commands.dark'), Moon, ['dark', 'theme', 'appearance', 'mode', 'night', '深色', '主题']),
      themeItem('system', t('search.commands.system'), Monitor, ['system', 'theme', 'appearance', 'mode', 'auto', '系统', '主题']),
    ];
    if (!q) {
      return [
        ...commands.filter((c) => c.key === 'new-issue').map((c) => ({ ...c, group: 'commands' })),
        ...recent.map((i) => issueItem(i, 'recent')),
      ];
    }
    const stale = results.query.toLowerCase() !== q;
    const parts = partitionResults(results, results.query);
    return [
      ...pages
        .filter((p) => matchesRow(t(`nav.${p.label}`), PAGE_KEYWORDS[p.page] ?? [], q))
        .map((p) => ({ key: `page:${p.page}`, group: 'pages', label: t(`nav.${p.label}`), icon: <p.icon className={ICON} />, run: go(p.page) })),
      ...commands.filter((c) => matchesRow(c.label, c.keywords, q)).map((c) => ({ ...c, group: 'commands' })),
      ...filterMembers(members, q).map((m) => ({
        key: `member:${m.user_id}`, group: 'members', label: m.display_name || m.username,
        icon: <MemberFace avatar={m.avatar} name={m.display_name || m.username} className="h-4 w-4 text-[9px]" />,
        run: go(`members/${encodeURIComponent(m.user_id)}`),
      })),
      ...spaces
        .filter((s) => s.id !== spaceId && (matchesRow(s.name, SPACE_KEYWORDS, q) || s.slug.toLowerCase().includes(q)))
        .map((s) => ({
          key: `space:${s.id}`, group: 'spaces', label: s.name, icon: <Users className={ICON} />,
          trailing: <UnreadBadge count={unread[s.id] ?? 0} />,
          run: () => navigate(teamPath(s.id, 'issues')),
        })),
      ...parts.projects.map((p) => projectItem(p, 'projects', stale)),
      ...parts.issues.map((i) => issueItem(i, 'issues', stale)),
      ...parts.cancelledProjects.map((p) => projectItem(p, 'cancelled', stale)),
      ...parts.cancelledIssues.map((i) => issueItem(i, 'cancelled', stale)),
    ];
  }, [open, query, results, pages, members, spaces, unread, spaceId, pathname, theme, setTheme, navigate, t]);

  useEffect(() => setActive(0), [open, query, results]);

  const run = (item: Item | undefined) => {
    if (!item || item.disabled) return;
    close(false);
    item.run();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      run(items[active]);
    }
  };

  return (
    <>
      <Dialog.Root open={open} onOpenChange={close}>
        <Dialog.Trigger asChild>
          <button type="button" className={NAV_ROW_CLASS}>
            <Search size={15} strokeWidth={1.8} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">{t('search.trigger')}</span>
            {searchKey && <SessionOrdinalBadgeKbd label={searchKey} />}
          </button>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
          <Dialog.Content
            aria-describedby={undefined}
            className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto flex max-h-[60vh] w-[600px] max-w-[calc(100vw-32px)] flex-col overflow-hidden p-0"
            style={WINDOW_NO_DRAG_STYLE}
          >
            <Dialog.Title className="sr-only">{t('search.trigger')}</Dialog.Title>
            <div className="flex items-center gap-2 border-b border-[var(--border-default)] px-3">
              <Search className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
              <input
                autoFocus
                role="combobox"
                aria-expanded={items.length > 0}
                aria-controls="team-search-results"
                aria-activedescendant={items[active] ? `team-search-${active}` : undefined}
                aria-label={t('search.placeholder')}
                placeholder={t('search.placeholder')}
                className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onKeyDown}
              />
            </div>
            <div id="team-search-results" role="listbox" aria-label={t('search.placeholder')} className="min-h-0 flex-1 overflow-auto p-1">
              {items.map((item, index) => (
                <div key={item.key}>
                  {(index === 0 || items[index - 1].group !== item.group) && (
                    <div className="flex items-center gap-1.5 px-2 pb-0.5 pt-2 text-xs text-[var(--text-tertiary)]">
                      {item.group === 'recent' && <Clock className="h-3 w-3" />}
                      {t(`search.groups.${item.group}`)}
                    </div>
                  )}
                  <div
                    id={`team-search-${index}`}
                    role="option"
                    aria-selected={index === active}
                    aria-disabled={item.disabled || undefined}
                    className={cn(
                      'flex cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-sm',
                      index === active && 'bg-[var(--surface-hover)]',
                      item.disabled && 'opacity-50',
                    )}
                    onMouseMove={() => setActive(index)}
                    onClick={() => run(item)}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {item.icon}
                      {item.hint && <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{item.hint}</span>}
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {item.trailing}
                    </div>
                    {item.snippet && <div className="truncate pl-6 text-xs text-[var(--text-tertiary)]">{item.snippet}</div>}
                  </div>
                </div>
              ))}
              {query.trim() && !items.length && results.query === query.trim() && (
                <p className="px-2 py-6 text-center text-sm text-[var(--text-tertiary)]">{t('search.empty')}</p>
              )}
              {!query.trim() && items.length <= 1 && (
                <p className="px-2 py-4 text-center text-xs text-[var(--text-tertiary)]">{t('search.typeToSearch')}</p>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {creating === 'issue' && <NewIssueDialog spaceId={spaceId} onClose={() => setCreating(null)} />}
      {creating === 'project' && <NewProjectDialog spaceId={spaceId} onClose={() => setCreating(null)} />}
    </>
  );
}
