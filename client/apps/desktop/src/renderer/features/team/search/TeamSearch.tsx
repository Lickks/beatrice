/**
 * Team 布局的命令面板（照 Multica search-trigger / search-command）：侧栏顶部的入口按钮 + Cmd/Ctrl-K 弹层。
 * 组的顺序：页面、命令、成员、团队空间（切换）、项目、任务、已取消；空查询时只有「新建任务」和最近看过的任务。
 * 页面、命令、成员、团队空间在本地匹配（显示名包含，或别名前缀命中；成员照 Multica matchesMember，选中进成员详情）；
 * 项目和任务搜 `GET /team/v1/spaces/{id}/search?q=`；服务端结果回来前，先在内存里的任务目录、项目列表上按编号 / 标题秒出
 * （`localSearch.ts`，偏离 Multica 的本地索引，见 ADR-0024 第 44 条）。
 * 结果里命中词标黄（照 Multica HighlightText）；任务行尾带负责人头像，命中描述 / 评论的片段前带文档 / 评论图标。
 * ↑↓ 选择、回车执行、Esc 关闭；Ctrl/Cmd + 点击或回车把任务开在独立窗口（Multica 是开新标签页）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Bot, Check, ChevronsDownUp, ChevronsUpDown, Clock, Copy, FileText, Link2, MessageSquare, Monitor, Moon, Plus, Search, Sun, Users, type LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Spinner } from '@/components/ui/spinner';
import { SessionOrdinalBadgeKbd } from '@/features/cc-agent/sidebar/sessionOrdinalBadges';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useTheme, type Theme } from '@/hooks/useTheme';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, qs, teamApi } from '../api';
import { movePicker, pickerStep } from '../components/pickerKeys';
import { matchesPinyin } from '../employees/activity';
import { employeeApi, type SpaceMember } from '../employees/types';
import { CreateIssueDialog } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { IssueCatalogProvider } from '../issues/catalog';
import { foldAllThreads, unfoldAllThreads } from '../issues/detail/threadFold';
import { StatusIcon } from '../issues/icons';
import type { StatusCategory } from '../issues/types';
import { Avatar } from '@/components/avatar/Avatar';
import { teamPath } from '../nav';
import { NAV_ROW_CLASS, UnreadBadge } from '../NavBits';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { useSpaceActors } from '../projects/model';
import { ProjectIcon } from '../projects/pickers';
import { teamQueryClient } from '../query/client';
import { projectListOptions, searchCatalogOptions } from '../query/queries';
import { useTeamShortcut } from '../useTeamShortcut';
import type { TeamSpace } from '../useTeamSpaces';
import { searchLocalIssues, searchLocalProjects } from './localSearch';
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
  assignee_type?: string | null;
  assignee_id?: string | null;
  matched_description_snippet?: string;
  matched_comment_snippet?: string;
}

interface ProjectHit {
  id: string;
  title: string;
  icon: string;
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
  /** 命中描述 / 评论的片段，前面带各自的图标 */
  snippets?: { kind: 'description' | 'comment'; text: string }[];
  icon?: ReactNode;
  trailing?: ReactNode;
  /** 上一次查询留下的结果：照画但不能选，免得回车跳到已经打过去的结果 */
  disabled?: boolean;
  run: () => void;
  /** Ctrl/Cmd + 点击或回车：开在独立窗口（只有任务有） */
  openWindow?: () => void;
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
    matchesPinyin(m.display_name || m.username, q) ||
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
  return label.toLowerCase().includes(q) || keywords.some((k) => k.startsWith(q)) || matchesPinyin(label, q);
}

/** 照 Multica HighlightText：整串查询命中标黄，多个词时每个词也各自标黄；大小写不敏感。 */
export function splitHighlight(text: string, query: string): { text: string; hit: boolean }[] {
  const q = query.trim();
  if (!q) return [{ text, hit: false }];
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [escape(q)];
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length > 1) for (const term of terms) if (!patterns.includes(escape(term))) patterns.push(escape(term));
  const regex = new RegExp(`(${patterns.join('|')})`, 'gi');
  const parts: { text: string; hit: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(regex)) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index), hit: false });
    parts.push({ text: m[0], hit: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), hit: false });
  return parts.length ? parts : [{ text, hit: false }];
}

function Highlight({ text, query }: { text: string; query: string }) {
  return (
    <>
      {splitHighlight(text, query).map((part, i) =>
        part.hit ? (
          <mark key={i} className="rounded-sm bg-yellow-200 text-inherit dark:bg-yellow-900/60">
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

/** 负责人头像：成员取名册里的头像 / 首字，数字员工机器人，小队多人图标（搜索面板在任务目录之外，名字不额外取） */
function AssigneeFace({ type, id, members }: { type?: string | null; id?: string | null; members: SpaceMember[] }) {
  if (!type || !id) return null;
  const box = 'flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]';
  if (type === 'employee') return <span aria-hidden className={box}><Bot size={10} strokeWidth={1.8} /></span>;
  if (type === 'squad') return <span aria-hidden className={box}><Users size={10} strokeWidth={1.8} /></span>;
  const m = members.find((x) => x.user_id === id);
  return <Avatar kind="member" avatar={m?.avatar} name={m?.display_name || m?.username || ''} size="xs" />;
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
  const tp = useTranslation('teamProjects').t;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<{ query: string; failed?: boolean } & SearchResult>({ query: '', issues: [], projects: [] });
  const [active, setActive] = useState(0);
  const [creating, setCreating] = useState<'issue' | 'project' | null>(null);
  const [members, setMembers] = useState<SpaceMember[]>([]);

  useTeamShortcut('team-search', () => setOpen((v) => !v));
  // 进空间先把任务目录拉好，第一次打开面板就能秒出；之后任务的实时事件把它标过期，开着面板时才重取
  useEffect(() => void teamQueryClient.prefetchQuery(searchCatalogOptions(spaceId)), [spaceId]);
  const catalog = useQuery({ ...searchCatalogOptions(spaceId), enabled: open }, teamQueryClient).data;
  const projectList = useQuery({ ...projectListOptions(spaceId), enabled: open }, teamQueryClient).data;
  const searchKey = useAppShortcutDisplay('team-search');

  useEffect(() => {
    const q = query.trim();
    if (!open || !q) return setResults({ query: '', issues: [], projects: [] });
    let alive = true;
    const timer = setTimeout(() => {
      teamApi
        .get<SearchResult>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/search${qs({ q })}`)
        .then((r) => alive && setResults({ query: q, issues: r?.issues ?? [], projects: r?.projects ?? [] }))
        .catch(() => alive && setResults({ query: q, issues: [], projects: [], failed: true }));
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
      snippets: [
        ...((i as IssueHit).matched_description_snippet ? [{ kind: 'description' as const, text: (i as IssueHit).matched_description_snippet! }] : []),
        ...((i as IssueHit).matched_comment_snippet ? [{ kind: 'comment' as const, text: (i as IssueHit).matched_comment_snippet! }] : []),
      ],
      icon: <StatusIcon category={(i.status_category ?? undefined) as StatusCategory | undefined} />,
      trailing: <AssigneeFace type={(i as IssueHit).assignee_type} id={(i as IssueHit).assignee_id} members={members} />,
      disabled,
      run: go(`issues/${i.id}`),
      openWindow: () =>
        void window.electronAPI.team.openIssueWindow(spaceId, i.id).catch((e) => toast.error(decodeTeamError(e).message)),
    });
    const projectItem = (p: ProjectHit, group: string, disabled: boolean): Item => ({
      key: `${group}:project:${p.id}`,
      group,
      label: p.title,
      snippets: p.matched_snippet ? [{ kind: 'description' as const, text: p.matched_snippet }] : [],
      icon: (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-sm leading-none">
          <ProjectIcon value={p.icon} size={16} />
        </span>
      ),
      trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{tp(`status.${p.status}`, { defaultValue: p.status })}</span>,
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
          }, {
            // 桌面端没有网页地址（ADR-0024 第 17 条）：「链接」就是任务提及，粘贴进评论、描述会变成任务卡片
            key: 'copy-issue-link', label: t('search.commands.copyLink'),
            keywords: ['copy', 'link', 'share', 'url', 'mention', '复制', '链接', current.identifier.toLowerCase()], icon: <Link2 className={ICON} />,
            // 动态引入：mentions 连着整套 Markdown 渲染，不让命令面板的首屏背上它
            run: () =>
              void import('../issues/mentions')
                .then(({ mentionMarkdown }) => navigator.clipboard.writeText(mentionMarkdown('issue', current.id, current.identifier)))
                .then(() => toast.success(t('search.linkCopied')))
                .catch(() => {}),
          }]
        : []),
      ...(issueId
        ? [
            { key: 'fold-all-comments', label: t('search.commands.foldAllComments'), keywords: ['fold', 'collapse', 'comments', '收起', '折叠', '评论'],
              icon: <ChevronsDownUp className={ICON} />, run: () => foldAllThreads(decodeURIComponent(issueId)) },
            { key: 'unfold-all-comments', label: t('search.commands.unfoldAllComments'), keywords: ['unfold', 'expand', 'comments', '展开', '评论'],
              icon: <ChevronsUpDown className={ICON} />, run: () => unfoldAllThreads(decodeURIComponent(issueId)) },
          ]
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
    // 服务端结果还是上一次查询的：有任务目录就先用本地按编号 / 标题秒出的，没有才照画旧结果（不能选）
    const fresh = results.query.toLowerCase() === q;
    const stale = !fresh && !(catalog && projectList);
    const parts = !fresh && catalog && projectList
      ? partitionResults({ issues: searchLocalIssues(catalog, q), projects: searchLocalProjects(projectList, q) }, q)
      : partitionResults(results, results.query);
    return [
      ...pages
        .filter((p) => matchesRow(t(`nav.${p.label}`), PAGE_KEYWORDS[p.page] ?? [], q))
        .map((p) => ({ key: `page:${p.page}`, group: 'pages', label: t(`nav.${p.label}`), icon: <p.icon className={ICON} />, run: go(p.page) })),
      ...commands.filter((c) => matchesRow(c.label, c.keywords, q)).map((c) => ({ ...c, group: 'commands' })),
      ...filterMembers(members, q).map((m) => ({
        key: `member:${m.user_id}`, group: 'members', label: m.display_name || m.username,
        icon: <Avatar kind="member" avatar={m.avatar} name={m.display_name || m.username} size="xs" />,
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
  }, [open, query, results, catalog, projectList, pages, members, spaces, unread, spaceId, pathname, theme, setTheme, navigate, t]);

  useEffect(() => setActive(0), [open, query, results]);

  const run = (item: Item | undefined, newWindow = false) => {
    if (!item || item.disabled) return;
    close(false);
    (newWindow && item.openWindow ? item.openWindow : item.run)();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const next = movePicker(e, active, items.length);
    if (next !== null) {
      setActive(next);
      // 键盘移动高亮时跟着滚进可视区（鼠标悬停改 active 不滚，免得列表抖）
      document.getElementById(`team-search-${next}`)?.scrollIntoView?.({ block: 'nearest' });
    } else if (pickerStep(e)) {
      e.preventDefault(); // 没有候选时也别让 Ctrl+K 之类漏到全局
      e.stopPropagation();
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation(); // Ctrl+回车别再漏给全局快捷键
      run(items[active], e.ctrlKey || e.metaKey);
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
              {query.trim() !== '' && results.query !== query.trim() && <Spinner size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
            </div>
            <div id="team-search-results" role="listbox" data-picker-keys="" aria-label={t('search.placeholder')} className="min-h-0 flex-1 overflow-auto p-1">
              {items.map((item, index) => (
                <div key={item.key}>
                  {(index === 0 || items[index - 1].group !== item.group) && (
                    <div className="flex items-center gap-1.5 px-3 pb-0.5 pt-2 text-xs text-[var(--text-tertiary)]">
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
                      'flex cursor-pointer flex-col gap-0.5 rounded-lg px-3 py-2.5 text-sm',
                      index === active && 'bg-[var(--surface-hover)]',
                      item.disabled && 'opacity-50',
                    )}
                    onMouseMove={() => setActive(index)}
                    onClick={(e) => run(item, e.ctrlKey || e.metaKey)}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {item.icon}
                      {item.hint && <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{item.hint}</span>}
                      <span className="min-w-0 flex-1 truncate">
                        <Highlight text={item.label} query={query} />
                      </span>
                      {item.trailing}
                    </div>
                    {item.snippets?.map((sn) => (
                      <div key={sn.kind} className="flex items-start gap-2 pl-6 text-xs text-[var(--text-tertiary)]">
                        {sn.kind === 'comment' ? <MessageSquare className="mt-0.5 h-3 w-3 shrink-0" /> : <FileText className="mt-0.5 h-3 w-3 shrink-0" />}
                        <span className="truncate">
                          <Highlight text={sn.text} query={query} />
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {results.failed && results.query === query.trim() && (
                <p className="px-2 py-4 text-center text-sm text-[var(--text-tertiary)]">{t('search.failed')}</p>
              )}
              {query.trim() && !items.length && results.query === query.trim() && !results.failed && (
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
