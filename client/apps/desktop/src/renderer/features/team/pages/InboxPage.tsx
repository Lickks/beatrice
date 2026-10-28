/**
 * 收件箱（照 Multica inbox-page）：左侧通知列表（同一任务合并成一行、演员头像、类型文案、未读点、状态图标、筛选、
 * 右键 / 行菜单），右侧嵌所选任务的详情；目标通知（停滞、待决定、计划待确认等，没有任务）行上写目标标题，右侧嵌目标详情。选中即标已读；「标为未读」后即使开着也保持未读。
 * 运行失败的任务行带红色「执行失败」，第二行是归纳后的原因。归档后提示条可「撤销」。
 * 底部进「已归档」视图（恢复）：按组分页、滚到底加载更早的，筛选在服务端做、覆盖全部归档（照 Multica archived/page）。实时收 `inbox:*` / `issue:*` / `goal:*` 重取。
 * 窄窗口（页面宽度不够同时放列表、正文和属性栏）选中后只显示详情，面包屑前「收件箱」返回列表。
 * `?issue=<任务 id 或通知 id>`（`&view=archived`）选中那一项：系统通知横幅点开时带上；
 * 「在任务页打开」前也把当前选中写进地址，从任务页返回时恢复。
 * 评论类通知打开任务时滚到那条评论并高亮；从评论创建子任务交给数字员工失败时，右侧给「保留上下文重试」。
 */
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  ArrowLeft,
  Check,
  CheckCheck,
  ChevronRight,
  CircleDot,
  Filter,
  Inbox,
  MoreHorizontal,
  Settings,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { matchesKeyboardEvent } from '../../../../shared/appShortcuts';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { getAppShortcutCombos } from '@/lib/appShortcutStore';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { useTeamEvents } from '../events';
import { formatResetsAt, parseQuotaResetsAt } from '../employees/EmployeeQuota';
import { ActorAvatar } from '../inbox/ActorAvatar';
import { EmptyState } from '../inbox/EmptyState';
import {
  EMPTY_FILTERS,
  actorKey,
  archiveFilters,
  failureKind,
  filterCount,
  filterItems,
  groupByIssue,
  groupKey,
  toggle,
  type InboxFilters,
  type InboxItem,
  type InboxView,
} from '../inbox/inboxModel';
import { GoalDetailEmbed, IssueDetailEmbed } from '../inbox/IssueDetailEmbed';
import { useActiveIssueIds, type IssueActivity } from '../inbox/useActiveIssueIds';
import { GoalStatusIcon } from '../goals/GoalBits';
import { IssueCatalogProvider, useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import { useStatusLabel } from '../issues/pickers';
import type { StatusCategory } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';
import { useTeamShortcut } from '../useTeamShortcut';

type T = (key: string, opts?: Record<string, unknown>) => string;
/** 状态 key → 状态库里的显示名（和任务详情、我的任务同一个叫法） */
type StatusName = (key: string) => string;

function useStatusName(): StatusName {
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  return (key) => label(catalog.status(key), key);
}

/** 页面比这窄就放不下「列表 360 + 正文 + 属性栏 320」：选中后只显示详情 */
const NARROW_WIDTH = 1000;

function priorityLabel(t: T, key: string): string {
  const label = t(`priorities.${key}`);
  return label === `priorities.${key}` ? key : label;
}

function shortDate(value: string, lang: string): string {
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return value;
  return new Date(y, m - 1, d).toLocaleDateString(lang, { month: 'short', day: 'numeric' });
}

/** 列表第二行：这条通知说了什么（照 Multica inbox-detail-label）。 */
/** 失败行的一句人话；Beatrice 5 小时额度用完带上几点恢复 */
export function failureLabel(t: T, text: string | undefined, lang = 'en'): string {
  const kind = failureKind(text);
  if (kind !== 'window') return t(`failure.${kind}`);
  const time = formatResetsAt(parseQuotaResetsAt(text), lang);
  return time ? t('failure.window', { time }) : t('failure.window_soon');
}

/** 额度通知（第 25 项）：已用多少、几点恢复 */
function quotaLabel(t: T, item: InboxItem, lang: string): string {
  const d = item.details ?? {};
  const time = formatResetsAt(d.resets_at != null ? String(d.resets_at) : null, lang);
  const pct = d.used_pct !== '' && d.used_pct != null ? Math.floor(Number(d.used_pct)) : null;
  if (item.type === 'quota_exhausted') return time ? t('labels.quota_exhausted', { time }) : t('labels.quota_exhausted_soon');
  if (pct == null) return t('types.quota_warning');
  return time ? t('labels.quota_warning', { pct, time }) : t('labels.quota_warning_soon', { pct });
}

export function detailLabel(t: T, item: InboxItem, statusName: StatusName, lang = 'en'): string {
  const d = item.details ?? {};
  const to = d.to != null ? String(d.to) : '';
  switch (item.type) {
    case 'status_changed':
      return to ? `${t('labels.set_status_to')} ${statusName(to)}` : t(`types.${item.type}`);
    case 'priority_changed':
      return to ? `${t('labels.set_priority_to')} ${priorityLabel(t, to)}` : t(`types.${item.type}`);
    case 'issue_assigned':
    case 'assignee_changed':
      return d.new_assignee_name
        ? t('labels.assigned_to', { name: String(d.new_assignee_name) })
        : t(`types.${item.type}`);
    case 'unassigned':
      return t('labels.removed_assignee');
    case 'quota_warning':
    case 'quota_exhausted':
      return quotaLabel(t, item, lang);
    case 'start_date_changed':
      return to ? t('labels.set_start_date_to', { date: shortDate(to, lang) }) : t('labels.removed_start_date');
    case 'due_date_changed':
      return to ? t('labels.set_due_date_to', { date: shortDate(to, lang) }) : t('labels.removed_due_date');
    case 'new_comment':
      return item.body ? item.body.replace(/\s+/g, ' ').trim() : t('types.new_comment');
    case 'reaction_added':
      return d.emoji
        ? t(d.comment_id ? 'labels.reacted_to_comment' : 'labels.reacted_to_issue', { emoji: String(d.emoji) })
        : t('types.reaction_added');
    case 'unblock_request':
      return d.ask ? t('labels.unblock_request', { ask: String(d.ask) }) : t('types.unblock_request');
    case 'children_done': {
      // 带上触发时的子任务数：之后再加的子任务不算，免得和任务里的「1/4」对不上
      const total = d.total != null ? String(d.total) : '';
      if (d.stage != null) {
        const stage = String(d.stage);
        return total ? t('labels.children_done_stage_total', { stage, total }) : t('labels.children_done_stage', { stage });
      }
      return total ? t('labels.children_done_total', { total }) : t('types.children_done');
    }
    default: {
      const label = t(`types.${item.type}`);
      return label === `types.${item.type}` ? item.type : label;
    }
  }
}

function useTimeAgo(t: T) {
  return (value: string) => {
    const minutes = Math.floor((Date.now() - new Date(value).getTime()) / 60000);
    if (minutes < 1) return t('list.time.just_now');
    if (minutes < 60) return t('list.time.minutes', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t('list.time.hours', { count: hours });
    return t('list.time.days', { count: Math.floor(hours / 24) });
  };
}

// ---------------------------------------------------------------------------
// 行菜单（右键与「…」共用同一组动作）
// ---------------------------------------------------------------------------

interface RowActions {
  onOpen: (item: InboxItem) => void;
  onMarkRead: (item: InboxItem) => void;
  onMarkUnread: (item: InboxItem) => void;
  onToggleArchive: (item: InboxItem) => void;
}

function RowMenuItems({ item, view, actions, t }: { item: InboxItem; view: InboxView; actions: RowActions; t: T }) {
  return (
    <>
      <DropdownMenuItem onSelect={() => actions.onOpen(item)}>
        <ArrowUpRight size={14} className="mr-2" />
        {t('context_menu.open')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {view === 'inbox' &&
        (item.read ? (
          <DropdownMenuItem onSelect={() => actions.onMarkUnread(item)}>
            <CircleDot size={14} className="mr-2" />
            {t('context_menu.mark_unread')}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => actions.onMarkRead(item)}>
            <Check size={14} className="mr-2" />
            {t('context_menu.mark_read')}
          </DropdownMenuItem>
        ))}
      <DropdownMenuItem onSelect={() => actions.onToggleArchive(item)}>
        {view === 'inbox' ? <Archive size={14} className="mr-2" /> : <ArchiveRestore size={14} className="mr-2" />}
        {view === 'inbox' ? t('context_menu.archive') : t('context_menu.unarchive')}
      </DropdownMenuItem>
    </>
  );
}

function InboxRow({
  item,
  view,
  selected,
  onSelect,
  onContextMenu,
  actions,
  activity,
  t,
  lang,
}: {
  item: InboxItem;
  view: InboxView;
  selected: boolean;
  /** 这条任务上数字员工的状态；时间旁出「正在工作 / 排队中」（只给徽标，不弹悬停卡，照 Multica） */
  activity?: IssueActivity;
  onSelect: () => void;
  onContextMenu: (e: MouseEvent) => void;
  actions: RowActions;
  t: T;
  lang: string;
}) {
  const timeAgo = useTimeAgo(t);
  const catalog = useIssueCatalog();
  const statusName = useStatusName();
  const unread = !item.read && view === 'inbox';
  const ActionIcon = view === 'archived' ? ArchiveRestore : Archive;
  const actionLabel = view === 'archived' ? t('list.unarchive_tooltip') : t('list.archive_tooltip');
  const title = item.issue_title ?? item.goal_title ?? item.title;
  const meta = selected ? 'text-sidebar-item-active-foreground/70' : 'text-muted-foreground';
  const iconButton = selected
    ? 'text-sidebar-item-active-foreground/70 hover:bg-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)] hover:text-sidebar-item-active-foreground'
    : 'text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground';
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="inbox-row"
      aria-current={selected || undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      onContextMenu={onContextMenu}
      className={cn(
        'group flex w-full cursor-default select-none items-center gap-3 rounded-md px-2 py-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring',
        // 选中样式同 Solo 会话列表：反相胶囊 + 前景色跟着反相
        selected
          ? 'bg-sidebar-item-active text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)]'
          : 'hover:bg-sidebar-item-hover',
      )}
    >
      <ActorAvatar type={item.actor_type} id={item.actor_id} name={item.actor_name} size="lg" hoverCard />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn('truncate text-13', unread ? 'font-medium' : !selected && 'text-muted-foreground')}>{title}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              title={actionLabel}
              aria-label={actionLabel}
              onClick={(e) => {
                e.stopPropagation();
                actions.onToggleArchive(item);
              }}
              className={cn('hidden rounded p-0.5 group-focus-within:inline-flex group-hover:inline-flex', iconButton)}
            >
              <ActionIcon size={14} />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('list.actions_aria')}
                  onClick={(e) => e.stopPropagation()}
                  className={cn(
                    'hidden rounded p-0.5 group-focus-within:inline-flex group-hover:inline-flex data-[state=open]:inline-flex',
                    iconButton,
                  )}
                >
                  <MoreHorizontal size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                <RowMenuItems item={item} view={view} actions={actions} t={t} />
              </DropdownMenuContent>
            </DropdownMenu>
            {item.issue_status && (
              <span title={statusName(item.issue_status)} className="flex shrink-0">
                <StatusIcon
                  status={catalog.status(item.issue_status)}
                  category={item.issue_status_category as StatusCategory | null}
                  className={cn(!catalog.status(item.issue_status) && 'text-muted-foreground')}
                />
              </span>
            )}
            {item.goal_status && (
              <span className="flex shrink-0">
                <GoalStatusIcon status={item.goal_status} />
              </span>
            )}
          </div>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p
            className={cn('flex min-w-0 items-center text-12', meta)}
            title={item.failed ? item.failure_text || undefined : undefined}
          >
            {item.failed && (
              <span
                data-testid="inbox-failed-badge"
                className="mr-1.5 shrink-0 rounded bg-[var(--error-bg)] px-1 text-11 font-medium leading-4 text-[var(--error-fg)]"
              >
                {t('list.failed_badge')}
              </span>
            )}
            {item.issue_identifier && <span className="mr-1.5 shrink-0">{item.issue_identifier}</span>}
            <span className="truncate">
              {item.failed ? failureLabel(t, item.failure_text, lang) : detailLabel(t, item, statusName, lang)}
            </span>
          </p>
          <div className={cn('flex shrink-0 items-center gap-2 text-12', meta)}>
            {activity && (
              <span data-testid="inbox-activity-badge" data-activity={activity} className="flex items-center gap-1">
                {activity === 'running' && <span className="size-1.5 animate-pulse rounded-full bg-[var(--accent-cta-bg)]" aria-hidden />}
                {t(activity === 'running' ? 'list.activity_running' : 'list.activity_queued')}
              </span>
            )}
            <span>{timeAgo(item.created_at)}</span>
          </div>
        </div>
      </div>
      {/* 未读：行尾状态点，同 Solo 会话列表（失败红、其余绿；选中行反白） */}
      <span className="flex size-4 shrink-0 items-center justify-center">
        {unread && (
          <span
            data-testid="inbox-unread-dot"
            role="img"
            aria-label={t('list.unread')}
            title={t('list.unread')}
            className="size-2 rounded-full"
            style={{
              backgroundColor: selected
                ? 'var(--sidebar-item-active-foreground)'
                : item.failed
                  ? 'var(--card-status-error)'
                  : 'var(--card-status-done)',
            }}
          />
        )}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 筛选
// ---------------------------------------------------------------------------

/** 已归档的筛选计数（照 Multica archived/facets）：覆盖全部归档，不只已翻到的页 */
interface ArchivedFacets {
  statuses: Record<string, number>;
  priorities: Record<string, number>;
  actors: Record<string, number>;
  actor_names: Record<string, string>;
  unread_count: number;
}

function FilterMenu({
  items,
  facets,
  filters,
  setFilters,
  activeIssueIds,
  t,
}: {
  items: InboxItem[];
  /** 有数字员工在跑的任务（「没有数字员工在工作」的计数用；已归档视图没有这一项） */
  activeIssueIds: { has(id: string): boolean };
  /** 已归档视图：选项和计数取服务端（列表是分页的） */
  facets?: ArchivedFacets | null;
  filters: InboxFilters;
  setFilters: (f: InboxFilters) => void;
  t: T;
}) {
  const archived = Boolean(facets);
  const count = filterCount(archived ? archiveFilters(filters) : filters);
  const statusName = useStatusName();
  const statuses = facets
    ? [...new Set([...filters.statuses, ...Object.keys(facets.statuses)])]
    : [...new Set(items.flatMap((i) => (i.issue_status ? [i.issue_status] : [])))];
  const priorities = ['urgent', 'high', 'medium', 'low', 'none'].filter((p) =>
    facets ? p in facets.priorities || filters.priorities.includes(p) : items.some((i) => i.issue_priority === p),
  );
  const actors = new Map<string, Pick<InboxItem, 'actor_type' | 'actor_id' | 'actor_name'>>();
  if (facets) {
    for (const key of new Set([...filters.actors, ...Object.keys(facets.actors)])) {
      const [actor_type, actor_id = null] = key.split(':');
      actors.set(key, { actor_type, actor_id, actor_name: facets.actor_names[key] ?? '' });
    }
  }
  for (const i of facets ? [] : items) {
    const key = actorKey(i);
    if (key && !actors.has(key)) actors.set(key, i);
  }
  const countOf = (pred: (i: InboxItem) => boolean) => items.filter(pred).length;
  const statusCount = (s: string) => (facets ? facets.statuses[s] ?? 0 : countOf((i) => i.issue_status === s));
  const priorityCount = (p: string) => (facets ? facets.priorities[p] ?? 0 : countOf((i) => i.issue_priority === p));
  const actorCount = (key: string) => (facets ? facets.actors[key] ?? 0 : countOf((x) => actorKey(x) === key));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('filters.tooltip')}
          title={t('filters.tooltip')}
          className={cn(
            'flex h-7 items-center gap-1 rounded-md px-1.5 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground',
            count > 0 && 'text-foreground',
          )}
        >
          <Filter size={15} strokeWidth={1.8} />
          {count > 0 && <span className="text-12 tabular-nums">{count}</span>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuCheckboxItem
          checked={filters.unreadOnly}
          onCheckedChange={() => setFilters({ ...filters, unreadOnly: !filters.unreadOnly })}
          onSelect={(e) => e.preventDefault()}
        >
          {/* 勾选框外框常显：没勾时也看得出这一项能勾（勾号由菜单项自己画在框里） */}
          <span aria-hidden className="absolute left-2 size-3.5 rounded-[4px] border border-muted-foreground/60" />
          {t('filters.unread_only')}
        </DropdownMenuCheckboxItem>
        {/* 已归档在服务端筛选，没有这一维 */}
        {!archived && (
          <DropdownMenuCheckboxItem
            checked={filters.idleOnly}
            onCheckedChange={() => setFilters({ ...filters, idleOnly: !filters.idleOnly })}
            onSelect={(e) => e.preventDefault()}
          >
            <span aria-hidden className="absolute left-2 size-3.5 rounded-[4px] border border-muted-foreground/60" />
            <span className="flex-1">{t('filters.no_agents_working')}</span>
            <span className="ml-3 text-12 text-muted-foreground">
              {filterItems(items, { ...filters, idleOnly: true }, { activeIssueIds }).length}
            </span>
          </DropdownMenuCheckboxItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={statuses.length === 0}>{t('filters.status')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {statuses.map((s) => (
              <DropdownMenuCheckboxItem
                key={s}
                checked={filters.statuses.includes(s)}
                onCheckedChange={() => setFilters({ ...filters, statuses: toggle(filters.statuses, s) })}
                onSelect={(e) => e.preventDefault()}
              >
                <span className="flex-1">{statusName(s)}</span>
                <span className="ml-3 text-12 text-muted-foreground">{statusCount(s)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={priorities.length === 0}>{t('filters.priority')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {priorities.map((p) => (
              <DropdownMenuCheckboxItem
                key={p}
                checked={filters.priorities.includes(p)}
                onCheckedChange={() => setFilters({ ...filters, priorities: toggle(filters.priorities, p) })}
                onSelect={(e) => e.preventDefault()}
              >
                <span className="flex-1">{priorityLabel(t, p)}</span>
                <span className="ml-3 text-12 text-muted-foreground">{priorityCount(p)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={actors.size === 0}>{t('filters.from')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {[...actors].map(([key, i]) => (
              <DropdownMenuCheckboxItem
                key={key}
                checked={filters.actors.includes(key)}
                onCheckedChange={() => setFilters({ ...filters, actors: toggle(filters.actors, key) })}
                onSelect={(e) => e.preventDefault()}
              >
                <ActorAvatar type={i.actor_type} id={i.actor_id} name={i.actor_name} size="sm" className="mr-2" />
                <span className="flex-1 truncate">{i.actor_name || t('list.system')}</span>
                <span className="ml-3 text-12 text-muted-foreground">{actorCount(key)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {count > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setFilters(EMPTY_FILTERS)}>{t('filters.clear')}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

interface ArchivedPage {
  items: InboxItem[];
  next_cursor: string | null;
  has_more: boolean;
}

const ARCHIVED_PAGE_SIZE = 50;

function archivedFilterQuery(f: InboxFilters): string {
  const q = new URLSearchParams({ limit: String(ARCHIVED_PAGE_SIZE) });
  if (f.statuses.length) q.set('statuses', [...f.statuses].sort().join(','));
  if (f.priorities.length) q.set('priorities', [...f.priorities].sort().join(','));
  if (f.actors.length) q.set('actors', [...f.actors].sort().join(','));
  if (f.unreadOnly) q.set('unread_only', 'true');
  return q.toString();
}

const BULK = [
  { action: 'mark-all-read', label: 'menu.mark_all_read', icon: CheckCheck },
  { action: 'archive-all', label: 'menu.archive_all', icon: Archive },
  { action: 'archive-all-read', label: 'menu.archive_all_read', icon: Archive },
  { action: 'archive-completed', label: 'menu.archive_completed', icon: Archive },
] as const;

export function InboxPage() {
  const spaceId = useTeamSpaceId();
  // 行上的状态图标取状态库的颜色（和「我的任务」同一套）
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <InboxBody />
    </IssueCatalogProvider>
  );
}

function InboxBody() {
  const { t: rawT, i18n } = useTranslation('teamInbox');
  const t = rawT as unknown as T;
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [view, setView] = useState<InboxView>('inbox');
  const [raw, setRaw] = useState<InboxItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  /** 已归档：下一页游标（null = 翻完了）、已翻页数（实时事件重取时按这个页数重翻）、加载更多中 / 失败 */
  const [cursor, setCursor] = useState<string | null>(null);
  const pagesRef = useRef(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [facets, setFacets] = useState<ArchivedFacets | null>(null);
  const [selectedKey, setSelectedKey] = useState('');
  const [filters, setFilters] = useState<InboxFilters>(EMPTY_FILTERS);
  const [menu, setMenu] = useState<{ item: InboxItem; x: number; y: number } | null>(null);
  const [params] = useSearchParams();
  const urlIssue = params.get('issue') ?? '';
  const urlView: InboxView = params.get('view') === 'archived' ? 'archived' : 'inbox';
  const { key: navKey, pathname } = useLocation();
  // 每次带 ?issue= 进来都选中（同一项再点一次横幅也算；从任务页返回也走这里）
  useEffect(() => {
    if (!urlIssue) return;
    setView(urlView);
    setSelectedKey(urlIssue);
  }, [urlIssue, urlView, navKey]);

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < NARROW_WIDTH));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox`;
  // 已归档按组分页、在服务端筛选（照 Multica archived/page）：筛选覆盖全部归档，不只已翻到的
  const archivedQuery = view === 'archived' ? archivedFilterQuery(filters) : '';
  const effectiveFilters = useMemo(() => (view === 'archived' ? archiveFilters(filters) : filters), [view, filters]);
  const activeIssueIds = useActiveIssueIds(spaceId, view !== 'archived');
  const fetchPage = useCallback(
    (after: string | null) =>
      teamApi.get<ArchivedPage>(
        `${base}/archived/page?${archivedQuery}${after ? `&cursor=${encodeURIComponent(after)}` : ''}`,
      ),
    [base, archivedQuery],
  );
  const refresh = useCallback(() => {
    if (view === 'archived') {
      // 重取已经翻过的那几页，免得实时事件一来列表缩回第一页
      void (async () => {
        const items: InboxItem[] = [];
        let next: string | null = null;
        for (let n = 0; n < pagesRef.current; n += 1) {
          const page: ArchivedPage = await fetchPage(next);
          items.push(...(page.items ?? []));
          next = page.next_cursor ?? null;
          if (!next) break;
        }
        setRaw(items);
        setCursor(next);
      })()
        .catch(() => setLoadMoreError(true))
        .finally(() => setLoaded(true));
      teamApi
        .get<ArchivedFacets>(`${base}/archived/facets?${archivedQuery}`)
        .then((f) => setFacets(f?.statuses ? f : null), () => setFacets(null));
      return;
    }
    teamApi
      .get<InboxItem[]>(base)
      .then((list) => {
        setRaw(Array.isArray(list) ? list : []);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [base, view, fetchPage, archivedQuery]);
  useEffect(refresh, [refresh]);
  const loadMore = useCallback(() => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError(false);
    fetchPage(cursor)
      .then((page) => {
        pagesRef.current += 1;
        setRaw((list) => [...list, ...(page.items ?? [])]);
        setCursor(page.next_cursor ?? null);
      })
      .catch(() => setLoadMoreError(true))
      .finally(() => setLoadingMore(false));
  }, [cursor, loadingMore, fetchPage]);
  // 滚到底自动翻下一页（失败后不自动重试，等点「重试」）
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !cursor || loadMoreError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && loadMore());
    observer.observe(el);
    return () => observer.disconnect();
  }, [cursor, loadMoreError, loadMore]);
  // 深链接到还没翻到的那组（横幅、从任务页返回）：单独查这一组并进列表
  useEffect(() => {
    if (view !== 'archived' || !loaded || !selectedKey || raw.some((i) => groupKey(i) === selectedKey)) return;
    teamApi
      .get<ArchivedPage>(`${base}/archived/page?group_id=${encodeURIComponent(selectedKey)}`)
      .then((page) => page.items?.length && setRaw((list) => [...list, ...page.items]))
      .catch(() => undefined);
  }, [view, loaded, selectedKey, raw, base]);
  useTeamEvents((e) => {
    if (e.type === 'reset') refresh();
    else if ((e.type.startsWith('inbox:') || e.type.startsWith('issue:') || e.type.startsWith('goal:')) && (!e.space_id || e.space_id === spaceId)) {
      refresh();
    }
  });

  const grouped = useMemo(() => groupByIssue(raw), [raw]);
  // 在「没人在跑」下打开的那组：在详情里回复会让数字员工跑起来，不能让它从眼前消失；筛选刚打开时已经在跑的仍然筛掉
  const pinnedIdleRef = useRef<string | null>(null);
  const visible = useMemo(
    () =>
      filterItems(grouped, effectiveFilters, {
        activeIssueIds,
        pinnedIdleKey: pinnedIdleRef.current === selectedKey ? selectedKey : null,
      }),
    [grouped, effectiveFilters, activeIssueIds, selectedKey],
  );
  useEffect(() => {
    if (!effectiveFilters.idleOnly || !selectedKey) pinnedIdleRef.current = null;
    else if (visible.some((i) => groupKey(i) === selectedKey)) pinnedIdleRef.current = selectedKey;
  }, [effectiveFilters.idleOnly, selectedKey, visible]);
  const selected = visible.find((i) => groupKey(i) === selectedKey) ?? null;
  const blank = loaded && grouped.length === 0;
  const statusName = useStatusName();
  const selectedLabel = selected ? detailLabel(t, selected, statusName, i18n?.language) : '';
  const detailOnly = narrow && !!(selected?.issue_id || selected?.goal_id);

  // 选中项滚进可见区（从任务页返回、横幅点开、上下键时）
  useEffect(() => {
    if (!selectedKey || !loaded) return;
    listRef.current?.querySelector('[data-testid="inbox-row"][aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selectedKey, loaded, detailOnly]);

  const run = async (path: string, errorKey: string) => {
    try {
      await teamApi.post(path);
    } catch {
      toast.error(t(errorKey));
    }
    refresh();
  };

  const patchLocal = (item: InboxItem, patch: Partial<InboxItem>) =>
    setRaw((list) => list.map((i) => (i.id === item.id ? { ...i, ...patch } : i)));

  const select = (item: InboxItem) => {
    setSelectedKey(groupKey(item));
    if (view === 'inbox' && !item.read) {
      patchLocal(item, { read: true });
      void run(`/team/v1/inbox/${encodeURIComponent(item.id)}/read`, 'errors.mark_read_failed');
    }
  };

  const actions: RowActions = {
    onOpen: select,
    onMarkRead: (item) => {
      patchLocal(item, { read: true });
      void run(`/team/v1/inbox/${encodeURIComponent(item.id)}/read`, 'errors.mark_read_failed');
    },
    onMarkUnread: (item) => {
      patchLocal(item, { read: false });
      void run(`/team/v1/inbox/${encodeURIComponent(item.id)}/unread`, 'errors.mark_unread_failed');
    },
    onToggleArchive: (item) => {
      const key = groupKey(item);
      if (key === selectedKey) {
        // 归档当前选中的：选中顺延到相邻一行
        const idx = visible.findIndex((i) => groupKey(i) === key);
        const next = visible[idx + 1] ?? visible[idx - 1];
        setSelectedKey(next ? groupKey(next) : '');
      }
      setRaw((list) => list.filter((i) => groupKey(i) !== key));
      const id = encodeURIComponent(item.id);
      if (view === 'archived') {
        void run(`/team/v1/inbox/${id}/unarchive`, 'errors.unarchive_failed');
        return;
      }
      const archived = run(`/team/v1/inbox/${id}/archive`, 'errors.archive_failed');
      toast.info(t('toast.archived'), {
        duration: 5000,
        action: {
          label: t('toast.undo'),
          // 等归档请求落定再撤销，免得撤销先到
          onClick: () => void archived.then(() => run(`/team/v1/inbox/${id}/unarchive`, 'errors.unarchive_failed')),
        },
      });
    },
  };

  // 选中的这条按 E 归档（已归档里是恢复，照 Multica archiveInboxItem）；焦点在输入框、有弹层时不抢
  useTeamShortcut('team-archive-inbox', selected ? () => actions.onToggleArchive(selected) : null);

  /** 列表里上下选（默认 ↑ ↓，「应用设置 → 键盘快捷键」可改） */
  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const matches = (id: 'team-inbox-prev' | 'team-inbox-next') => getAppShortcutCombos(id).some((c) => matchesKeyboardEvent(e, c));
    const step = matches('team-inbox-next') ? 1 : matches('team-inbox-prev') ? -1 : 0;
    if (!step || visible.length === 0) return;
    e.preventDefault();
    const cur = visible.findIndex((i) => groupKey(i) === selectedKey);
    const next = cur < 0 ? (step === 1 ? 0 : visible.length - 1) : Math.min(Math.max(cur + step, 0), visible.length - 1);
    if (next !== cur) select(visible[next]);
  };

  const switchView = (next: InboxView) => {
    setView(next);
    setRaw([]);
    setLoaded(false);
    setSelectedKey('');
    setCursor(null);
    setFacets(null);
    setLoadMoreError(false);
    pagesRef.current = 1;
  };

  /** 能恢复当前选中的收件箱地址（「在任务页打开」后返回用） */
  const returnTo = selectedKey
    ? `${pathname}?issue=${encodeURIComponent(selectedKey)}${view === 'archived' ? '&view=archived' : ''}`
    : pathname;

  const archivedEntry = (
    <button
      type="button"
      onClick={() => switchView('archived')}
      className="mt-1 flex h-10 w-full items-center gap-2 rounded-md px-2 text-left text-12 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground"
    >
      <span className="flex size-7 shrink-0 items-center justify-center">
        <Archive size={16} />
      </span>
      <span className="min-w-0 flex-1 truncate font-medium">{t('list.archived_title')}</span>
      <ChevronRight size={16} className="shrink-0" />
    </button>
  );

  const emptyState =
    view === 'archived' ? (
      <EmptyState icon={Archive} title={t('list.archived_empty')} hint={t('list.archived_hint')} />
    ) : (
      <EmptyState
        icon={Inbox}
        title={t('list.empty')}
        hint={t('list.empty_hint')}
        action={
          <>
            <Button variant="secondary" size="sm" compact onClick={() => navigate(teamPath(spaceId, 'settings?tab=notifications'))}>
              <Settings className="h-3.5 w-3.5" />
              {t('list.notification_settings')}
            </Button>
            <Button variant="secondary" size="sm" compact onClick={() => switchView('archived')}>
              <Archive className="h-3.5 w-3.5" />
              {t('list.archived_title')}
            </Button>
          </>
        }
      />
    );

  return (
    <div ref={rootRef} className="flex h-full min-w-0 flex-1">
      <div
        className={cn(
          'flex flex-col',
          'w-[360px] shrink-0 border-r border-[var(--border-default)]',
          detailOnly && 'hidden',
        )}
      >
        <header
          className="flex h-[46px] shrink-0 items-center gap-1 border-b border-[var(--border-default)] pr-2"
          // 团队导航收起时左上角浮着侧栏 / 菜单按钮，标题给它们让位
          style={{ ...WINDOW_DRAG_STYLE, paddingLeft: 'calc(1rem + var(--team-chrome-inset, 0px))' }}
        >
          {view === 'archived' ? (
            <button
              type="button"
              onClick={() => switchView('inbox')}
              className="-ml-1.5 flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-sm font-medium hover:bg-sidebar-item-hover"
              style={WINDOW_NO_DRAG_STYLE}
            >
              <ArrowLeft size={15} />
              <span className="truncate">{t('list.archived_title')}</span>
            </button>
          ) : (
            <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{t('page.title')}</h1>
          )}
          <div className="flex shrink-0 items-center gap-0.5" style={WINDOW_NO_DRAG_STYLE}>
            <FilterMenu
              items={grouped}
              facets={view === 'archived' ? facets : undefined}
              filters={filters}
              activeIssueIds={activeIssueIds}
              setFilters={(f) => {
                pagesRef.current = 1;
                setFilters(f);
              }}
              t={t}
            />
            {view === 'inbox' && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('menu.more')}
                    className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground"
                  >
                    <MoreHorizontal size={15} strokeWidth={1.8} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {BULK.map(({ action, label, icon: Icon }) => (
                    <DropdownMenuItem
                      key={action}
                      onSelect={() => void run(`${base}/${action}`, `errors.${action.replace(/-/g, '_')}_failed`)}
                    >
                      <Icon size={14} className="mr-2" />
                      {t(label)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </header>

        {blank ? (
          <div className="min-h-0 flex-1 overflow-y-auto">{emptyState}</div>
        ) : (
          <div ref={listRef} tabIndex={-1} onKeyDown={onListKeyDown} className="min-h-0 flex-1 overflow-y-auto px-2 py-1 outline-none">
            {visible.map((item) => (
              <InboxRow
                key={item.id}
                item={item}
                view={view}
                selected={groupKey(item) === selectedKey}
                onSelect={() => select(item)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ item, x: e.clientX, y: e.clientY });
                }}
                actions={actions}
                activity={item.issue_id ? activeIssueIds.get(item.issue_id) : undefined}
                t={t}
                lang={i18n?.language ?? 'en'}
              />
            ))}
            {loaded && visible.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
                <Filter size={28} strokeWidth={1.5} className="opacity-60" />
                <p className="text-13">{t('filters.empty')}</p>
                <Button variant="secondary" size="sm" compact onClick={() => setFilters(EMPTY_FILTERS)}>
                  {t('filters.clear')}
                </Button>
              </div>
            )}
            {view === 'archived' && (cursor || loadMoreError) && (
              <div ref={sentinelRef} className="flex flex-col items-center gap-1 py-3">
                {loadMoreError && (
                  <p role="alert" className="text-12 text-[var(--error-fg)]">
                    {t('errors.archived_load_failed')}
                  </p>
                )}
                <Button variant="secondary" size="sm" compact disabled={loadingMore} onClick={cursor ? loadMore : refresh}>
                  {loadingMore ? t('list.loading_more') : loadMoreError ? t('list.retry') : t('list.load_more')}
                </Button>
              </div>
            )}
            {view === 'inbox' && loaded && archivedEntry}
          </div>
        )}
      </div>

      {/* 列表在左边时详情不贴窗口左缘，不用给收起导航后浮着的按钮让位 */}
      <div className="flex min-w-0 flex-1" style={detailOnly ? undefined : ({ '--team-chrome-inset': '0px' } as CSSProperties)}>
        {selected?.issue_id ? (
          <IssueDetailEmbed
            key={selected.issue_id}
            issueId={selected.issue_id}
            commentId={selected.details?.comment_id ? String(selected.details.comment_id) : undefined}
            returnTo={returnTo}
            onBack={detailOnly ? () => setSelectedKey('') : undefined}
            onDone={view === 'inbox' ? () => actions.onToggleArchive(selected) : undefined}
          />
        ) : selected?.goal_id ? (
          <GoalDetailEmbed
            key={selected.goal_id}
            goalId={selected.goal_id}
            returnTo={returnTo}
            onBack={detailOnly ? () => setSelectedKey('') : undefined}
          />
        ) : (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />
            {/* 收件箱 / 已归档整个是空的：空状态只在列表栏里放一份，这里留白 */}
            {!blank && (
              <div className="flex flex-1 flex-col items-center justify-center text-[var(--text-secondary)]">
                <Inbox size={40} strokeWidth={1.3} className="mb-3 opacity-60" />
                <p className="text-13">{selected ? selectedLabel : t('detail.select_prompt')}</p>
                {/* 带来源上下文的快速创建失败：照 Multica「保留上下文重试」，原样再排一次 */}
                {selected?.type === 'quick_create_failed' && selected.details?.source_context_id && selected.details?.run_id && (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="mt-3"
                    data-testid="retry-source-context"
                    onClick={() =>
                      void teamApi
                        .post(`/team/v1/runs/${selected.details.run_id}/retry-source-context`)
                        .then(() => toast.success(t('toast.source_context_retry_started')))
                        .catch((e) =>
                          toast.error(
                            t(decodeTeamError(e).code === 'source_context_retry_unavailable'
                              ? 'errors.source_context_retry_unavailable'
                              : 'errors.source_context_retry_failed'),
                          ),
                        )
                    }
                  >
                    {t('detail.retry_with_context')}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {menu && (
        <DropdownMenu open onOpenChange={(open) => !open && setMenu(null)}>
          <DropdownMenuTrigger asChild>
            <span aria-hidden className="pointer-events-none fixed size-px" style={{ left: menu.x, top: menu.y }} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" data-testid="inbox-context-menu">
            <RowMenuItems item={menu.item} view={view} actions={actions} t={t} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
