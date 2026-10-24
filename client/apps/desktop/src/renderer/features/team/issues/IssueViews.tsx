/**
 * 任务的列表视图（照 Multica list-view：始终按状态分组，空的状态也占一组）与看板视图。
 * 看板照 Multica board-view：按状态（拖拽改状态、手动排序时列内拖拽改 position）、负责人、项目或单选属性分列，
 * 拖到别的列就把这一项改成那一列的值。看板用原生拖放：SortableList 只支持单列重排，跨列移动用不上。
 */
import { CalendarDays, CalendarPlus, FolderKanban } from 'lucide-react';
import { useState, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { ChildProgress, PropertyValue } from '../issue-views/display';
import { WakeupCardCue } from '../wakeups/WakeupCardCue';
import { useIssueCatalog } from './catalog';
import { groupStatuses, PriorityIcon, StatusIcon } from './icons';
import { ActorAvatar, LabelChips, LabelDot, useStatusLabel } from './pickers';
import type { TeamIssue, TeamProperty, TeamStatus } from './types';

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
  ordered,
  display,
  selected,
  onSelect,
}: {
  issues: TeamIssue[];
  onOpen: (issue: TeamIssue) => void;
  /** 分组顺序（工作流的列）；没给按状态库分类 */
  ordered?: TeamStatus[];
  display?: CardDisplay;
  /** 给了就在行首显示勾选框（批量操作） */
  selected?: Set<string>;
  onSelect?: (ids: string[], on: boolean) => void;
}) {
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  const groups = columnsFor(catalog.statuses, issues, ordered).map((s) => ({
    status: s,
    issues: issues.filter((i) => i.status === s.key),
  }));
  return (
    <div role="list" className="pb-6">
      {groups.map((g) => (
        <section key={g.status.key} data-status={g.status.key}>
          <header className="sticky top-0 z-[1] flex items-center gap-2 bg-[var(--surface)] px-4 py-1.5 text-xs font-medium text-[var(--text-secondary)]">
            <StatusIcon status={g.status} />
            {label(g.status)}
            <span className="text-[var(--text-tertiary)]">{g.issues.length}</span>
          </header>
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

/** 看板分列方式（照 Multica IssueGrouping）：状态、负责人、项目，或某个单选属性 `property:<id>` */
export type BoardGrouping = 'status' | 'assignee' | 'project' | `property:${string}`;

interface BoardColumn {
  key: string;
  name: string;
  header: ReactNode;
  /** 状态列：拖进来改状态（可列内排序）；其它列：拖进来按 patch 改 */
  status?: string;
  patch?: Record<string, unknown>;
  has: (issue: TeamIssue) => boolean;
}

const ASSIGNEE_ORDER: Record<string, number> = { member: 0, employee: 1, squad: 2 };

/**
 * 非状态分组的列（照 Multica board-view buildGroups）：
 * 负责人按已加载的任务出列，成员、数字员工、小队、无负责人依次、同类按名字；项目「无项目」固定在最前、其余按名字；
 * 单选属性每个选项一列（定义顺序，空列也留着当拖放目标）+ 最后的「无值」，值不在选项里的算无值。
 */
export function groupColumns(
  issues: TeamIssue[],
  grouping: Exclude<BoardGrouping, 'status'>,
  ctx: {
    actorName: (type: string, id: string) => string;
    projectTitle: (id: string) => string | undefined;
    property: TeamProperty | undefined;
    labels: { noAssignee: string; noProject: string; noValue: string };
  },
): BoardColumn[] {
  if (grouping === 'assignee') {
    const seen = new Map<string, BoardColumn & { order: number }>();
    for (const i of issues) {
      const type = i.assignee_id ? i.assignee_type : null;
      const key = type ? `${type}:${i.assignee_id}` : 'none';
      if (seen.has(key)) continue;
      const name = type ? ctx.actorName(type, i.assignee_id ?? '') : ctx.labels.noAssignee;
      seen.set(key, {
        key,
        name,
        order: type ? (ASSIGNEE_ORDER[type] ?? 3) : 3,
        header: (
          <>
            {type && <ActorAvatar name={name} type={type} className="h-4 w-4 text-[10px]" />}
            {name}
          </>
        ),
        patch: { assignee_type: type, assignee_id: type ? i.assignee_id : null },
        has: (x) => (x.assignee_id ? `${x.assignee_type}:${x.assignee_id}` : 'none') === key,
      });
    }
    return [...seen.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  }
  if (grouping === 'project') {
    const ids = [...new Set(issues.map((i) => i.project_id).filter((x): x is string => !!x))];
    const title = (id: string) => ctx.projectTitle(id) ?? id;
    return [
      { key: 'none', name: ctx.labels.noProject, header: ctx.labels.noProject, patch: { project_id: null }, has: (x) => !x.project_id },
      ...ids
        .sort((a, b) => title(a).localeCompare(title(b)))
        .map((id) => ({
          key: id,
          name: title(id),
          header: (
            <>
              <FolderKanban className="h-3.5 w-3.5" />
              {title(id)}
            </>
          ),
          patch: { project_id: id },
          has: (x: TeamIssue) => x.project_id === id,
        })),
    ];
  }
  const prop = ctx.property;
  if (!prop) return [];
  const options = prop.config.options ?? [];
  const known = new Set(options.map((o) => o.id));
  const valueOf = (x: TeamIssue) => {
    const v = x.properties?.[prop.id];
    return typeof v === 'string' && known.has(v) ? v : null;
  };
  return [
    ...options.map((o) => ({
      key: o.id,
      name: o.name,
      header: (
        <>
          <LabelDot color={o.color} />
          {o.name}
        </>
      ),
      patch: { properties: { [prop.id]: o.id } },
      has: (x: TeamIssue) => valueOf(x) === o.id,
    })),
    {
      key: 'none',
      name: ctx.labels.noValue,
      header: ctx.labels.noValue,
      patch: { properties: { [prop.id]: null } },
      has: (x: TeamIssue) => valueOf(x) === null,
    },
  ];
}

export function IssueBoardView({
  issues,
  onOpen,
  onMove,
  onPatch,
  grouping = 'status',
  reorderable,
  ordered,
  display,
}: {
  issues: TeamIssue[];
  onOpen: (issue: TeamIssue) => void;
  display?: CardDisplay;
  /** 拖到某列某处：status 变了就是改状态；reorderable 时带 position */
  onMove: (issue: TeamIssue, status: string, position: number | undefined) => void;
  /** 非状态分组时拖到别的列：按那一列的值改（负责人 / 项目 / 属性） */
  onPatch?: (issue: TeamIssue, patch: Record<string, unknown>) => void;
  grouping?: BoardGrouping;
  /** 列内能否拖拽排序（只在「手动排序」且按状态分列时） */
  reorderable: boolean;
  /** 列（工作流的列）；没给按状态库分类 */
  ordered?: TeamStatus[];
}) {
  const { t } = useTranslation('teamIssues');
  const tv = useTranslation('teamIssueViews').t;
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  const [dragId, setDragId] = useState<string | null>(null);
  const [hover, setHover] = useState<{ status: string; index: number } | null>(null);
  const property = grouping.startsWith('property:')
    ? catalog.properties.find((p) => `property:${p.id}` === grouping && p.type === 'select')
    : undefined;
  // 属性分组指向的属性没了（归档 / 删除 / 不是单选）就退回按状态（照 Multica）
  const effective: BoardGrouping = grouping.startsWith('property:') && !property ? 'status' : grouping;
  const columns: BoardColumn[] =
    effective === 'status'
      ? columnsFor(catalog.statuses, issues, ordered).map((s) => ({
          key: s.key,
          name: label(s),
          status: s.key,
          header: (
            <>
              <StatusIcon status={s} />
              {label(s)}
            </>
          ),
          has: (x) => x.status === s.key,
        }))
      : groupColumns(issues, effective, {
          actorName: catalog.actorName,
          projectTitle: (id) => catalog.projects.find((p) => p.id === id)?.title,
          property,
          labels: {
            noAssignee: t('assignee.none'),
            noProject: t('project.none'),
            noValue: tv('filter.noValue'),
          },
        });

  const drop = (col: BoardColumn, column: TeamIssue[], index: number) => {
    const issue = issues.find((i) => i.id === dragId);
    setDragId(null);
    setHover(null);
    if (!issue) return;
    if (col.status === undefined) {
      if (!col.has(issue) && col.patch) onPatch?.(issue, col.patch);
      return;
    }
    const status = col.status;
    const rest = column.filter((i) => i.id !== issue.id);
    const at = Math.min(index - (column.slice(0, index).some((i) => i.id === issue.id) ? 1 : 0), rest.length);
    if (status === issue.status && !reorderable) return;
    const position = reorderable || status !== issue.status ? positionAt(rest, reorderable ? at : 0) : undefined;
    if (status === issue.status && position === issue.position) return;
    onMove(issue, status, position);
  };

  return (
    <div className="flex h-full gap-3 overflow-x-auto p-3" aria-label={t('view.board')}>
      {columns.map((col) => {
        const column = issues.filter(col.has);
        if (col.status !== undefined) column.sort((a, b) => a.position - b.position);
        const key = col.key;
        const over = (index: number) => (e: DragEvent) => {
          if (!dragId) return;
          e.preventDefault();
          e.stopPropagation();
          if (hover?.status !== key || hover.index !== index) setHover({ status: key, index });
        };
        return (
          <section
            key={key}
            data-status={col.status}
            data-group={col.status === undefined ? key : undefined}
            aria-label={col.name}
            className={cn(
              'flex w-72 shrink-0 flex-col rounded-lg bg-[var(--surface-hover-soft)]',
              hover?.status === key && 'ring-1 ring-[var(--border-default)]',
            )}
            onDragOver={over(column.length)}
            onDrop={(e) => {
              e.preventDefault();
              drop(col, column, hover?.status === key ? hover.index : column.length);
            }}
          >
            <header className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-[var(--text-secondary)]">
              {col.header}
              <span className="text-[var(--text-tertiary)]">{column.length}</span>
            </header>
            <div className="flex min-h-[60px] flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
              {column.map((issue, index) => (
                <div key={issue.id} onDragOver={over(index)}>
                  {hover?.status === key && hover.index === index && dragId !== issue.id && col.status !== undefined && (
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
              {hover?.status === key && hover.index === column.length && col.status !== undefined && (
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
