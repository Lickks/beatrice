/**
 * 任务的列表视图（按状态分组）与看板视图（按状态分列，拖拽改状态、列内拖拽改 position）。
 * 看板用原生拖放：SortableList 只支持单列重排，跨列移动用不上。
 */
import { CalendarDays, CalendarPlus, FolderKanban } from 'lucide-react';
import { useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { ChildProgress, PropertyValue } from '../issue-views/display';
import { WakeupCardCue } from '../wakeups/WakeupCardCue';
import { useIssueCatalog } from './catalog';
import { groupStatuses, PriorityIcon, StatusIcon } from './icons';
import { ActorAvatar, LabelChips, useStatusLabel } from './pickers';
import type { TeamIssue, TeamStatus } from './types';

function AssigneeBadge({ issue }: { issue: TeamIssue }) {
  const catalog = useIssueCatalog();
  if (!issue.assignee_type) return null;
  const name = catalog.actorName(issue.assignee_type, issue.assignee_id);
  return (
    <span title={name} className="inline-flex shrink-0">
      <ActorAvatar name={name} type={issue.assignee_type} className="h-5 w-5 text-[11px]" />
    </span>
  );
}

function DueDate({ value, start = false }: { value: string | null; start?: boolean }) {
  if (!value) return null;
  const Icon = start ? CalendarPlus : CalendarDays;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--text-tertiary)]">
      <Icon className="h-3 w-3" />
      {value}
    </span>
  );
}

/** 卡片 / 行上显示哪些属性（照 Multica CardProperties）；不给按默认。 */
export interface CardDisplay {
  card: Partial<Record<'priority' | 'description' | 'assignee' | 'startDate' | 'dueDate' | 'project' | 'labels' | 'childProgress', boolean>>;
  /** 显示值的自定义属性 */
  propertyIds?: string[];
}

const DEFAULT_DISPLAY: CardDisplay = { card: { priority: true, assignee: true, dueDate: true, labels: true } };

function ProjectBadge({ id }: { id: string | null }) {
  const project = useIssueCatalog().projects.find((p) => p.id === id);
  if (!project) return null;
  return (
    <span className="inline-flex min-w-0 shrink items-center gap-1 text-xs text-[var(--text-tertiary)]">
      {project.icon ? <span>{project.icon}</span> : <FolderKanban className="h-3 w-3" />}
      <span className="truncate">{project.title}</span>
    </span>
  );
}

function CardProperties({ issue, display }: { issue: TeamIssue; display: CardDisplay }) {
  const catalog = useIssueCatalog();
  const props = (display.propertyIds ?? [])
    .map((id) => catalog.properties.find((p) => p.id === id))
    .filter((p): p is NonNullable<typeof p> => !!p && issue.properties?.[p.id] !== undefined);
  return (
    <>
      {display.card.project && <ProjectBadge id={issue.project_id} />}
      {display.card.labels && issue.labels.length > 0 && <LabelChips labels={issue.labels} />}
      {display.card.childProgress && <ChildProgress issue={issue} />}
      {display.card.startDate && <DueDate value={issue.start_date} start />}
      {display.card.dueDate && <DueDate value={issue.due_date} />}
      {props.map((p) => (
        <span key={p.id} className="inline-flex max-w-40 items-center gap-1 text-xs text-[var(--text-tertiary)]" title={p.name}>
          <PropertyValue property={p} issue={issue} />
        </span>
      ))}
    </>
  );
}

/**
 * 视图里要显示的状态列：工作流的列（`ordered`，没给就按状态库分类）+ 任务实际在用、但不在列里的（防止任务凭空消失）。
 */
function columnsFor(statuses: TeamStatus[], issues: TeamIssue[], ordered?: TeamStatus[]): TeamStatus[] {
  const cols = ordered ? [...ordered] : groupStatuses(statuses).flatMap((g) => g.statuses);
  const known = new Set(cols.map((s) => s.key));
  for (const i of issues) {
    if (!known.has(i.status)) {
      known.add(i.status);
      cols.push({
        id: i.status,
        key: i.status,
        name: i.status_name,
        description: '',
        category: i.status_category ?? 'unstarted',
        color: '',
        icon: '',
        is_system: false,
        position: 999,
        archived_at: null,
      });
    }
  }
  return cols;
}

// ---------------------------------------------------------------------------
// 列表
// ---------------------------------------------------------------------------

export function IssueListView({
  issues,
  onOpen,
  grouped = true,
  ordered,
  display,
  selected,
  onSelect,
}: {
  issues: TeamIssue[];
  onOpen: (issue: TeamIssue) => void;
  grouped?: boolean;
  /** 分组顺序（工作流的列）；没给按状态库分类 */
  ordered?: TeamStatus[];
  display?: CardDisplay;
  /** 给了就在行首显示勾选框（批量操作） */
  selected?: Set<string>;
  onSelect?: (ids: string[], on: boolean) => void;
}) {
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  const groups = grouped
    ? columnsFor(catalog.statuses, issues, ordered)
        .map((s) => ({ status: s, issues: issues.filter((i) => i.status === s.key) }))
        .filter((g) => g.issues.length > 0)
    : [{ status: undefined, issues }];
  return (
    <div role="list" className="pb-6">
      {groups.map((g) => (
        <section key={g.status?.key ?? 'all'}>
          {g.status && (
            <header className="sticky top-0 z-[1] flex items-center gap-2 bg-[var(--surface)] px-4 py-1.5 text-xs font-medium text-[var(--text-secondary)]">
              <StatusIcon status={g.status} />
              {label(g.status)}
              <span className="text-[var(--text-tertiary)]">{g.issues.length}</span>
            </header>
          )}
          {g.issues.map((issue) => (
            <IssueRow
              key={issue.id}
              issue={issue}
              onOpen={onOpen}
              display={display}
              selected={selected?.has(issue.id)}
              onSelect={onSelect && ((on) => onSelect([issue.id], on))}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

export function IssueRow({
  issue,
  onOpen,
  display = DEFAULT_DISPLAY,
  selected,
  onSelect,
}: {
  issue: TeamIssue;
  onOpen: (issue: TeamIssue) => void;
  display?: CardDisplay;
  selected?: boolean;
  onSelect?: (on: boolean) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  return (
    <div
      role="listitem"
      data-issue-id={issue.id}
      className={cn(
        'group flex h-9 w-full items-center border-b border-[var(--border-default)] text-sm hover:bg-[var(--surface-hover)]',
        selected && 'bg-[var(--surface-hover-soft)]',
      )}
    >
      {onSelect && (
        <input
          type="checkbox"
          aria-label={t('selectIssue', { id: issue.identifier })}
          className={cn('ml-3 shrink-0', !selected && 'opacity-0 group-hover:opacity-100 focus:opacity-100')}
          checked={!!selected}
          onChange={(e) => onSelect(e.target.checked)}
        />
      )}
      <button
        type="button"
        className={cn('flex h-full min-w-0 flex-1 items-center gap-2 pr-4 text-left', onSelect ? 'pl-2' : 'pl-4')}
        onClick={() => onOpen(issue)}
      >
        {display.card.priority && <PriorityIcon priority={issue.priority} />}
        <span className="w-16 shrink-0 truncate text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>
        <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
        <span className="min-w-0 flex-1 truncate">{issue.title}</span>
        <WakeupCardCue issue={issue} />
        <span className="hidden min-w-0 shrink items-center gap-2 md:flex">
          <CardProperties issue={issue} display={display} />
        </span>
        {display.card.assignee && <AssigneeBadge issue={issue} />}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 看板
// ---------------------------------------------------------------------------

/** 落到某列第 index 个位置时的新 position（夹在前后两张卡之间）。 */
export function positionAt(column: TeamIssue[], index: number): number {
  const before = column[index - 1];
  const after = column[index];
  if (!before && !after) return 0;
  if (!before) return after.position - 1;
  if (!after) return before.position + 1;
  return (before.position + after.position) / 2;
}

export function IssueBoardView({
  issues,
  onOpen,
  onMove,
  reorderable,
  ordered,
  display,
}: {
  issues: TeamIssue[];
  onOpen: (issue: TeamIssue) => void;
  display?: CardDisplay;
  /** 拖到某列某处：status 变了就是改状态；reorderable 时带 position */
  onMove: (issue: TeamIssue, status: string, position: number | undefined) => void;
  /** 列内能否拖拽排序（只在「手动排序」时） */
  reorderable: boolean;
  /** 列（工作流的列）；没给按状态库分类 */
  ordered?: TeamStatus[];
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  const [dragId, setDragId] = useState<string | null>(null);
  const [hover, setHover] = useState<{ status: string; index: number } | null>(null);
  const columns = columnsFor(catalog.statuses, issues, ordered);

  const drop = (status: string, column: TeamIssue[], index: number) => {
    const issue = issues.find((i) => i.id === dragId);
    setDragId(null);
    setHover(null);
    if (!issue) return;
    const rest = column.filter((i) => i.id !== issue.id);
    const at = Math.min(index - (column.slice(0, index).some((i) => i.id === issue.id) ? 1 : 0), rest.length);
    if (status === issue.status && !reorderable) return;
    const position = reorderable || status !== issue.status ? positionAt(rest, reorderable ? at : 0) : undefined;
    if (status === issue.status && position === issue.position) return;
    onMove(issue, status, position);
  };

  return (
    <div className="flex h-full gap-3 overflow-x-auto p-3" aria-label={t('view.board')}>
      {columns.map((status) => {
        const column = issues.filter((i) => i.status === status.key).sort((a, b) => a.position - b.position);
        const over = (index: number) => (e: DragEvent) => {
          if (!dragId) return;
          e.preventDefault();
          e.stopPropagation();
          if (hover?.status !== status.key || hover.index !== index) setHover({ status: status.key, index });
        };
        return (
          <section
            key={status.key}
            data-status={status.key}
            aria-label={label(status)}
            className={cn(
              'flex w-72 shrink-0 flex-col rounded-lg bg-[var(--surface-hover-soft)]',
              hover?.status === status.key && 'ring-1 ring-[var(--border-default)]',
            )}
            onDragOver={over(column.length)}
            onDrop={(e) => {
              e.preventDefault();
              drop(status.key, column, hover?.status === status.key ? hover.index : column.length);
            }}
          >
            <header className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-[var(--text-secondary)]">
              <StatusIcon status={status} />
              {label(status)}
              <span className="text-[var(--text-tertiary)]">{column.length}</span>
            </header>
            <div className="flex min-h-[60px] flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
              {column.map((issue, index) => (
                <div key={issue.id} onDragOver={over(index)}>
                  {hover?.status === status.key && hover.index === index && dragId !== issue.id && (
                    <div className="mb-2 h-0.5 rounded bg-[var(--accent-cta-bg)]" />
                  )}
                  <IssueCard
                    issue={issue}
                    display={display}
                    dragging={dragId === issue.id}
                    onOpen={onOpen}
                    onDragStart={() => setDragId(issue.id)}
                    onDragEnd={() => {
                      setDragId(null);
                      setHover(null);
                    }}
                  />
                </div>
              ))}
              {hover?.status === status.key && hover.index === column.length && (
                <div className="h-0.5 rounded bg-[var(--accent-cta-bg)]" />
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function IssueCard({
  issue,
  display = DEFAULT_DISPLAY,
  dragging,
  onOpen,
  onDragStart,
  onDragEnd,
}: {
  issue: TeamIssue;
  display?: CardDisplay;
  dragging: boolean;
  onOpen: (issue: TeamIssue) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  return (
    <button
      type="button"
      draggable
      data-issue-id={issue.id}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', issue.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(issue)}
      className={cn(
        'flex w-full flex-col gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2.5 text-left text-sm hover:bg-[var(--surface-hover)]',
        dragging && 'opacity-40',
      )}
    >
      <span className="flex items-center gap-1.5 text-xs text-[var(--text-tertiary)]">
        {display.card.priority && <PriorityIcon priority={issue.priority} />}
        {issue.identifier}
        <span className="flex-1" />
        {display.card.assignee && <AssigneeBadge issue={issue} />}
      </span>
      <span className="line-clamp-2">{issue.title}</span>
      {display.card.description && issue.description && (
        <span className="line-clamp-2 text-xs text-[var(--text-tertiary)]">{issue.description}</span>
      )}
      <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
        <CardProperties issue={issue} display={display} />
      </span>
      <WakeupCardCue issue={issue} />
    </button>
  );
}
