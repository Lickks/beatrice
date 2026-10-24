/**
 * 收件箱（照 Multica inbox-page）：左侧通知列表（同一任务合并成一行、演员头像、类型文案、未读点、筛选、
 * 右键 / 行菜单），右侧嵌所选任务的详情。选中即标已读；「标为未读」后即使开着也保持未读。
 * 底部进「已归档」视图（恢复）。实时收 `inbox:*` / `issue:*` 重取。
 * `?issue=<任务 id 或通知 id>` 选中那一项（系统通知横幅点开时带上）。
 */
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  CheckCheck,
  ChevronRight,
  CircleDot,
  Filter,
  Inbox,
  MoreHorizontal,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useSearchParams } from 'react-router-dom';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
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
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { ActorAvatar } from '../inbox/ActorAvatar';
import {
  EMPTY_FILTERS,
  actorKey,
  filterCount,
  filterItems,
  groupByIssue,
  groupKey,
  toggle,
  type InboxFilters,
  type InboxItem,
  type InboxView,
} from '../inbox/inboxModel';
import { IssueDetailEmbed } from '../inbox/IssueDetailEmbed';
import { useTeamSpaceId } from '../nav';

type T = (key: string, opts?: Record<string, unknown>) => string;

const STATUS_DOT: Record<string, string> = {
  unstarted: 'border border-muted-foreground',
  started: 'bg-[var(--warning-fg)]',
  done: 'bg-primary',
  closed: 'bg-muted-foreground',
};

function statusLabel(t: T, key: string): string {
  const label = t(`statuses.${key}`);
  return label === `statuses.${key}` ? key : label;
}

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
export function detailLabel(t: T, item: InboxItem, lang = 'en'): string {
  const d = item.details ?? {};
  const to = d.to != null ? String(d.to) : '';
  switch (item.type) {
    case 'status_changed':
      return to ? `${t('labels.set_status_to')} ${statusLabel(t, to)}` : t(`types.${item.type}`);
    case 'priority_changed':
      return to ? `${t('labels.set_priority_to')} ${priorityLabel(t, to)}` : t(`types.${item.type}`);
    case 'issue_assigned':
    case 'assignee_changed':
      return d.new_assignee_name
        ? t('labels.assigned_to', { name: String(d.new_assignee_name) })
        : t(`types.${item.type}`);
    case 'unassigned':
      return t('labels.removed_assignee');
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
    case 'children_done':
      return d.stage != null ? t('labels.children_done_stage', { stage: String(d.stage) }) : t('types.children_done');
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
  onMarkRead: (item: InboxItem) => void;
  onMarkUnread: (item: InboxItem) => void;
  onToggleArchive: (item: InboxItem) => void;
}

function RowMenuItems({ item, view, actions, t }: { item: InboxItem; view: InboxView; actions: RowActions; t: T }) {
  return (
    <>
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
  t,
  lang,
}: {
  item: InboxItem;
  view: InboxView;
  selected: boolean;
  onSelect: () => void;
  onContextMenu: (e: MouseEvent) => void;
  actions: RowActions;
  t: T;
  lang: string;
}) {
  const timeAgo = useTimeAgo(t);
  const unread = !item.read && view === 'inbox';
  const ActionIcon = view === 'archived' ? ArchiveRestore : Archive;
  const actionLabel = view === 'archived' ? t('list.unarchive_tooltip') : t('list.archive_tooltip');
  const title = item.issue_title ?? item.title;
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
        'group flex w-full cursor-default select-none items-center gap-3 rounded-md px-2 py-2.5 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring',
        selected ? 'bg-sidebar-item-active' : 'hover:bg-sidebar-item-hover',
      )}
    >
      <ActorAvatar type={item.actor_type} name={item.actor_name} size="lg" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {unread && <span data-testid="inbox-unread-dot" className="size-1.5 shrink-0 rounded-full bg-primary" />}
            <span className={cn('truncate text-13', unread ? 'font-medium' : 'text-muted-foreground')}>{title}</span>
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
              className="hidden rounded p-0.5 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground group-focus-within:inline-flex group-hover:inline-flex"
            >
              <ActionIcon size={14} />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('list.actions_aria')}
                  onClick={(e) => e.stopPropagation()}
                  className="hidden rounded p-0.5 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground group-focus-within:inline-flex group-hover:inline-flex data-[state=open]:inline-flex"
                >
                  <MoreHorizontal size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                <RowMenuItems item={item} view={view} actions={actions} t={t} />
              </DropdownMenuContent>
            </DropdownMenu>
            {item.issue_status && (
              <span
                title={statusLabel(t, item.issue_status)}
                className={cn('size-2.5 shrink-0 rounded-full', STATUS_DOT[item.issue_status_category ?? ''] ?? STATUS_DOT.unstarted)}
              />
            )}
          </div>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p className="min-w-0 truncate text-12 text-muted-foreground">
            {item.issue_identifier && <span className="mr-1.5">{item.issue_identifier}</span>}
            {detailLabel(t, item, lang)}
          </p>
          <span className="shrink-0 text-12 text-muted-foreground">{timeAgo(item.created_at)}</span>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 筛选
// ---------------------------------------------------------------------------

function FilterMenu({
  items,
  filters,
  setFilters,
  t,
}: {
  items: InboxItem[];
  filters: InboxFilters;
  setFilters: (f: InboxFilters) => void;
  t: T;
}) {
  const count = filterCount(filters);
  const statuses = [...new Set(items.flatMap((i) => (i.issue_status ? [i.issue_status] : [])))];
  const priorities = ['urgent', 'high', 'medium', 'low', 'none'].filter((p) => items.some((i) => i.issue_priority === p));
  const actors = new Map<string, InboxItem>();
  for (const i of items) {
    const key = actorKey(i);
    if (key && !actors.has(key)) actors.set(key, i);
  }
  const countOf = (pred: (i: InboxItem) => boolean) => items.filter(pred).length;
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
          {t('filters.unread_only')}
        </DropdownMenuCheckboxItem>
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
                <span className="flex-1">{statusLabel(t, s)}</span>
                <span className="ml-3 text-12 text-muted-foreground">{countOf((i) => i.issue_status === s)}</span>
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
                <span className="ml-3 text-12 text-muted-foreground">{countOf((i) => i.issue_priority === p)}</span>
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
                <ActorAvatar type={i.actor_type} name={i.actor_name} size="sm" className="mr-2" />
                <span className="flex-1 truncate">{i.actor_name || t('list.system')}</span>
                <span className="ml-3 text-12 text-muted-foreground">{countOf((x) => actorKey(x) === key)}</span>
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

const BULK = [
  { action: 'mark-all-read', label: 'menu.mark_all_read', icon: CheckCheck },
  { action: 'archive-all', label: 'menu.archive_all', icon: Archive },
  { action: 'archive-all-read', label: 'menu.archive_all_read', icon: Archive },
  { action: 'archive-completed', label: 'menu.archive_completed', icon: Archive },
] as const;

export function InboxPage() {
  const { t: rawT, i18n } = useTranslation('teamInbox');
  const t = rawT as unknown as T;
  const spaceId = useTeamSpaceId();
  const [view, setView] = useState<InboxView>('inbox');
  const [raw, setRaw] = useState<InboxItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selectedKey, setSelectedKey] = useState('');
  const [filters, setFilters] = useState<InboxFilters>(EMPTY_FILTERS);
  const [menu, setMenu] = useState<{ item: InboxItem; x: number; y: number } | null>(null);
  const isMac = window.electronAPI?.platform === 'darwin';
  const urlIssue = useSearchParams()[0].get('issue') ?? '';
  const navKey = useLocation().key;
  // 每次带 ?issue= 进来都选中（同一项再点一次横幅也算）
  useEffect(() => {
    if (!urlIssue) return;
    setView('inbox');
    setSelectedKey(urlIssue);
  }, [urlIssue, navKey]);

  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox`;
  const refresh = useCallback(() => {
    teamApi
      .get<InboxItem[]>(view === 'archived' ? `${base}/archived` : base)
      .then((list) => {
        setRaw(Array.isArray(list) ? list : []);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [base, view]);
  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset') refresh();
    else if ((e.type.startsWith('inbox:') || e.type.startsWith('issue:')) && (!e.space_id || e.space_id === spaceId)) {
      refresh();
    }
  });

  const grouped = useMemo(() => groupByIssue(raw), [raw]);
  const visible = useMemo(() => filterItems(grouped, filters), [grouped, filters]);
  const selected = visible.find((i) => groupKey(i) === selectedKey) ?? null;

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
      const archive = view === 'inbox';
      void run(
        `/team/v1/inbox/${encodeURIComponent(item.id)}/${archive ? 'archive' : 'unarchive'}`,
        archive ? 'errors.archive_failed' : 'errors.unarchive_failed',
      );
    },
  };

  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (visible.length === 0) return;
    e.preventDefault();
    const cur = visible.findIndex((i) => groupKey(i) === selectedKey);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    const next = cur < 0 ? (step === 1 ? 0 : visible.length - 1) : Math.min(Math.max(cur + step, 0), visible.length - 1);
    if (next !== cur) select(visible[next]);
  };

  const switchView = (next: InboxView) => {
    setView(next);
    setRaw([]);
    setLoaded(false);
    setSelectedKey('');
  };

  return (
    <div className="flex h-full min-w-0 flex-1">
      <div className="flex w-[360px] shrink-0 flex-col border-r border-[var(--border-default)]">
        <header
          className="flex h-[46px] shrink-0 items-center gap-1 border-b border-[var(--border-default)] pl-4 pr-2"
          style={WINDOW_DRAG_STYLE}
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
            <FilterMenu items={grouped} filters={filters} setFilters={setFilters} t={t} />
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

        <div tabIndex={-1} onKeyDown={onListKeyDown} className="min-h-0 flex-1 overflow-y-auto px-2 py-1 outline-none">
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
              t={t}
              lang={i18n?.language ?? 'en'}
            />
          ))}
          {loaded && visible.length === 0 && (
            <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
              <Inbox size={32} strokeWidth={1.5} className="mb-3 opacity-60" />
              <p className="text-13">
                {grouped.length > 0
                  ? t('filters.empty')
                  : view === 'archived'
                    ? t('list.archived_empty')
                    : t('list.empty')}
              </p>
            </div>
          )}
          {view === 'inbox' && loaded && (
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
          )}
        </div>
      </div>

      <div className="flex min-w-0 flex-1">
        {selected?.issue_id ? (
          <IssueDetailEmbed key={selected.issue_id} issueId={selected.issue_id} />
        ) : (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className={cn('h-[46px] shrink-0', !isMac && 'pr-36')} style={WINDOW_DRAG_STYLE} />
            <div className="flex flex-1 flex-col items-center justify-center text-muted-foreground">
              <Inbox size={40} strokeWidth={1.3} className="mb-3 opacity-50" />
              <p className="text-13">
                {selected ? detailLabel(t, selected, i18n?.language) : grouped.length ? t('detail.select_prompt') : t('detail.empty')}
              </p>
            </div>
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
