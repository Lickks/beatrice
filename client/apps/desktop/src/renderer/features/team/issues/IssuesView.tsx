/**
 * 任务页主体：范围页签、筛选、排序、列表 / 看板切换 + 视图本身。
 * 任务页、我的任务、项目详情共用（项目详情传 fixed={{ project: [id] }}）。
 */
import { ArrowDownUp, Filter, KanbanSquare, List, Search, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { teamPath } from '../nav';
import { useIssueStatuses } from '../workflows/useIssueStatuses';
import { WorkflowHandoffConfirm } from '../workflows/WorkflowHandoffConfirm';
import { useIssueCatalog } from './catalog';
import { groupStatuses, PriorityIcon, StatusIcon } from './icons';
import { IssueBoardView, IssueListView } from './IssueViews';
import { ActorAvatar, LabelDot, OptionsPicker, PRIORITIES, type PickerOption, useStatusLabel } from './pickers';
import { useIssueWriter } from './runConfirm';
import type { TeamIssue } from './types';
import { type IssueFilters, type MyIssuesScope, useIssues } from './useIssues';

type ViewMode = 'list' | 'board';
type ScopeTab = 'all' | 'members' | 'employees';
const SORTS: NonNullable<IssueFilters['sort']>[] = ['position', 'priority', 'status', 'created_at', 'updated_at', 'due_date', 'start_date', 'title'];

function loadView(key: string): ViewMode {
  try {
    return localStorage.getItem(key) === 'board' ? 'board' : 'list';
  } catch {
    return 'list';
  }
}

function FilterChip({ label, count, onClear }: { label: string; count: number; onClear?: () => void }) {
  return (
    <span
      className={cn(
        'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs',
        count ? 'border-[var(--border-default)] bg-[var(--surface-chip)]' : 'border-dashed border-[var(--border-default)] text-[var(--text-secondary)]',
      )}
    >
      {label}
      {count > 0 && <span className="text-[var(--text-tertiary)]">· {count}</span>}
      {count > 0 && onClear && (
        <X
          className="h-3 w-3 cursor-pointer"
          aria-label="clear"
          onClick={(e) => {
            e.stopPropagation();
            onClear();
          }}
        />
      )}
    </span>
  );
}

function MultiFilter({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: PickerOption[];
  value: string[];
  onChange: (v: string[]) => void;
}) {
  return (
    <OptionsPicker
      multiple
      ariaLabel={label}
      options={options}
      selected={value}
      onSelect={(v) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])}
      trigger={
        <button type="button">
          <FilterChip label={label} count={value.length} onClear={() => onChange([])} />
        </button>
      }
    />
  );
}

export function IssuesView({
  spaceId,
  scope,
  fixed,
  toolbarExtra,
}: {
  spaceId: string;
  scope?: MyIssuesScope;
  fixed?: Partial<IssueFilters>;
  toolbarExtra?: ReactNode;
}) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const write = useIssueWriter();
  const viewKey = `team.issues.view.${spaceId}${scope ? `.${scope}` : ''}`;
  const [view, setView] = useState<ViewMode>(() => loadView(viewKey));
  const [tab, setTab] = useState<ScopeTab>('all');
  const [filters, setFilters] = useState<IssueFilters>({ sort: 'position', direction: 'asc' });
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pendingMove, setPendingMove] = useState<{ issue: TeamIssue; status: string; position: number | undefined } | null>(null);
  // 列跟随工作流：限定在一个项目时用它的工作流，否则 Default
  const flow = useIssueStatuses(spaceId, fixed?.project?.length === 1 ? fixed.project[0] : null);
  const ordered = flow.loaded && flow.statuses.length ? flow.statuses : undefined;

  useEffect(() => {
    const h = setTimeout(() => setFilters((f) => (f.q === search ? f : { ...f, q: search })), 250);
    return () => clearTimeout(h);
  }, [search]);
  useEffect(() => {
    try {
      localStorage.setItem(viewKey, view);
    } catch {
      // 记不住视图不要紧
    }
  }, [view, viewKey]);

  const effective = useMemo<IssueFilters>(
    () => ({
      ...filters,
      assignee_types: tab === 'members' ? ['member'] : tab === 'employees' ? ['employee', 'squad'] : undefined,
      ...fixed,
    }),
    [filters, tab, fixed],
  );
  const { issues, total, loading, refresh, patchLocal } = useIssues(spaceId, effective, { scope });

  const set = <K extends keyof IssueFilters>(key: K, value: IssueFilters[K]) => setFilters((f) => ({ ...f, [key]: value }));
  const open = (issue: TeamIssue) => navigate(teamPath(spaceId, `issues/${issue.id}`));

  /** 拖到会交接的列：先弹交接确认（照 Multica board-view），确认后带 handoff 再写 */
  const move = async (
    issue: TeamIssue,
    status: string,
    position: number | undefined,
    handoff?: { stopPreviousRuns: boolean },
  ) => {
    if (!handoff && status !== issue.status && flow.handlerLabelFor(issue.project_id, status)) {
      setPendingMove({ issue, status, position });
      return;
    }
    const patch: Record<string, unknown> = {};
    if (status !== issue.status) patch.status = status;
    if (position !== undefined) patch.position = position;
    patchLocal(issue.id, patch as Partial<TeamIssue>);
    try {
      const saved = await write(issue, patch, handoff);
      if (!saved) refresh();
      setError(null);
    } catch (e) {
      setError(decodeTeamError(e).message);
      refresh();
    }
  };

  const actorOptions = (withNone: boolean): PickerOption[] => [
    ...(withNone ? [{ value: 'none', label: t('assignee.none') }] : []),
    ...catalog.members.map((m) => ({
      value: `member:${m.user_id}`,
      label: m.display_name || m.username,
      group: t('assignee.members'),
      icon: <ActorAvatar name={m.display_name || m.username} />,
    })),
    ...catalog.employees.map((e) => ({
      value: `employee:${e.id}`,
      label: e.name,
      group: t('assignee.employees'),
      icon: <ActorAvatar name={e.name} type="employee" />,
    })),
    ...(withNone
      ? catalog.squads.map((s) => ({
          value: `squad:${s.id}`,
          label: s.name,
          group: t('assignee.squads'),
          icon: <ActorAvatar name={s.name} type="squad" />,
        }))
      : []),
  ];

  const hasFilters = Boolean(
    filters.status?.length || filters.priority?.length || filters.assignee?.length || filters.creator?.length ||
      filters.project?.length || filters.label?.length || filters.q,
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-default)] px-4 py-2">
        {!scope && (
          <div role="tablist" className="mr-2 flex items-center gap-1">
            {(['all', 'members', 'employees'] as ScopeTab[]).map((s) => (
              <button
                key={s}
                type="button"
                role="tab"
                aria-selected={tab === s}
                className={cn(
                  'h-7 rounded-md px-2 text-xs',
                  tab === s ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                )}
                onClick={() => setTab(s)}
              >
                {t(`scope.${s}`)}
              </button>
            ))}
          </div>
        )}
        <Filter className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
        <MultiFilter
          label={t('field.status')}
          value={filters.status ?? []}
          onChange={(v) => set('status', v)}
          options={groupStatuses(catalog.statuses).flatMap((g) =>
            g.statuses.map((s) => ({ value: s.key, label: statusLabel(s), icon: <StatusIcon status={s} />, group: t(`category.${g.category}`) })),
          )}
        />
        <MultiFilter
          label={t('field.priority')}
          value={filters.priority ?? []}
          onChange={(v) => set('priority', v)}
          options={PRIORITIES.map((p) => ({ value: p, label: t(`priority.${p}`), icon: <PriorityIcon priority={p} /> }))}
        />
        {scope !== 'assigned' && (
          <MultiFilter label={t('field.assignee')} value={filters.assignee ?? []} onChange={(v) => set('assignee', v)} options={actorOptions(true)} />
        )}
        {scope !== 'created' && (
          <MultiFilter label={t('field.creator')} value={filters.creator ?? []} onChange={(v) => set('creator', v)} options={actorOptions(false)} />
        )}
        {!fixed?.project && (
          <MultiFilter
            label={t('field.project')}
            value={filters.project ?? []}
            onChange={(v) => set('project', v)}
            options={[{ value: 'none', label: t('project.none') }, ...catalog.projects.map((p) => ({ value: p.id, label: p.title }))]}
          />
        )}
        <MultiFilter
          label={t('field.labels')}
          value={filters.label ?? []}
          onChange={(v) => set('label', v)}
          options={catalog.labels.map((l) => ({ value: l.id, label: l.name, icon: <LabelDot color={l.color} /> }))}
        />
        <label className="flex h-7 items-center gap-1 rounded-md border border-[var(--border-default)] px-2">
          <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
          <input
            aria-label={t('filter.search')}
            placeholder={t('filter.search')}
            className="w-40 bg-transparent text-xs outline-none"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        {hasFilters && (
          <button
            type="button"
            className="h-7 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            onClick={() => {
              setSearch('');
              setFilters({ sort: filters.sort, direction: filters.direction });
            }}
          >
            {t('filter.reset')}
          </button>
        )}
        <span className="flex-1" />
        <span className="text-xs text-[var(--text-tertiary)]">{t('list.total', { count: total })}</span>
        {toolbarExtra}
        <OptionsPicker
          searchable={false}
          align="end"
          ariaLabel={t('sort.label')}
          options={SORTS.map((s) => ({ value: s, label: t(`sort.${s}`) }))}
          selected={[filters.sort ?? 'position']}
          onSelect={(v) => set('sort', v as IssueFilters['sort'])}
          trigger={
            <button type="button" className="flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]">
              <ArrowDownUp className="h-3.5 w-3.5" />
              {t(`sort.${filters.sort ?? 'position'}`)}
            </button>
          }
        />
        {filters.sort && filters.sort !== 'position' && (
          <button
            type="button"
            aria-label={t('sort.direction')}
            className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]"
            onClick={() => set('direction', filters.direction === 'desc' ? 'asc' : 'desc')}
          >
            {t(`sort.${filters.direction ?? 'asc'}`)}
          </button>
        )}
        <div role="radiogroup" aria-label={t('view.label')} className="flex items-center rounded-md border border-[var(--border-default)]">
          {(['list', 'board'] as ViewMode[]).map((v) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={view === v}
              aria-label={t(`view.${v}`)}
              className={cn('flex h-7 w-7 items-center justify-center', view === v && 'bg-[var(--surface-chip)]')}
              onClick={() => setView(v)}
            >
              {v === 'list' ? <List className="h-3.5 w-3.5" /> : <KanbanSquare className="h-3.5 w-3.5" />}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="px-4 py-1 text-xs text-[var(--error-fg)]">{error}</p>}
      <div className="min-h-0 flex-1 overflow-auto">
        {!loading && issues.length === 0 ? (
          <p className="p-6 text-sm text-[var(--text-tertiary)]">{hasFilters ? t('list.noMatch') : t('list.empty')}</p>
        ) : view === 'board' ? (
          <IssueBoardView
            issues={issues}
            onOpen={open}
            onMove={(issue, status, position) => void move(issue, status, position)}
            reorderable={(filters.sort ?? 'position') === 'position'}
            ordered={ordered}
          />
        ) : (
          <IssueListView
            issues={issues}
            onOpen={open}
            grouped={(filters.sort ?? 'position') === 'position' || filters.sort === 'status'}
            ordered={ordered}
          />
        )}
      </div>
      <WorkflowHandoffConfirm
        spaceId={spaceId}
        issue={pendingMove?.issue ?? null}
        toStatus={pendingMove?.status ?? ''}
        onCancel={() => setPendingMove(null)}
        onConfirm={(choice) => {
          const p = pendingMove;
          setPendingMove(null);
          if (p) void move(p.issue, p.status, p.position, choice);
        }}
      />
    </div>
  );
}
