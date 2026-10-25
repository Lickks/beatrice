/**
 * 任务的列表视图与看板视图（照 Multica list-view / board-view），两者共用「分组」：按状态（工作流的列）、负责人、
 * 项目或单选属性分组。列表的组可折叠，空组默认收起；看板拖到别的列就把这一项改成那一列的值，
 * 按状态分列且手动排序时列内拖拽改 position。看板用原生拖放：SortableList 只支持单列重排，跨列移动用不上。
 */
import { CalendarDays, CalendarPlus, ChevronRight, FolderKanban, MoreHorizontal, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { formatRelative } from '@/hooks/useRelativeTime';
import { cn } from '@/lib/utils';

import { ChildProgress, PropertyValue } from '../issue-views/display';
import { WakeupCardCue } from '../wakeups/WakeupCardCue';
import { useIssueCatalog } from './catalog';
import { groupStatuses, PriorityIcon, StatusIcon } from './icons';
import { ActorAvatar, LabelChips, LabelDot, useStatusLabel } from './pickers';
import type { TeamIssue, TeamProperty, TeamStatus } from './types';

/** 选中的行 / 卡片：浅底 + 细描边（悬停时保持选中色，照 Multica「选中态在悬停时仍可辨认」） */
export const SELECTED = 'bg-[var(--surface-chip)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--accent-emphasis)_35%,transparent)]';

/** 刚新建的任务：短暂高亮一下，方便在列表里找到 */
const HIGHLIGHT = 'bg-[color-mix(in_srgb,var(--remote-status-ready)_18%,transparent)]';

/** 卡片 / 行上显示哪些属性（照 Multica CardProperties）；不给按默认。 */
export interface CardDisplay {
  card: Partial<Record<'priority' | 'description' | 'assignee' | 'startDate' | 'dueDate' | 'project' | 'labels' | 'childProgress', boolean>>;
  /** 显示值的自定义属性 */
  propertyIds?: string[];
}

const DEFAULT_DISPLAY: CardDisplay = { card: { priority: true, assignee: true, dueDate: true, labels: true } };

/** 视图上和任务一起显示的运行时信息：谁在干活、选中了哪些、刚建的是哪条 */
export interface IssueMarks {
  /** 任务 id → 正在运行的数字员工名字 */
  working?: Map<string, string[]>;
  selected?: Set<string>;
  highlightId?: string | null;
}

function DueDate({ value, start = false, className }: { value: string | null; start?: boolean; className?: string }) {
  if (!value) return null;
  const Icon = start ? CalendarPlus : CalendarDays;
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 text-xs text-[var(--text-tertiary)]', className)}>
      <Icon className="h-3 w-3" />
      {value}
    </span>
  );
}

function ProjectBadge({ id, className }: { id: string | null; className?: string }) {
  const project = useIssueCatalog().projects.find((p) => p.id === id);
  if (!project) return null;
  return (
    <span
      className={cn('inline-flex min-w-0 max-w-[200px] shrink items-center gap-1 text-xs text-[var(--text-tertiary)]', className)}
      title={project.title}
    >
      {project.icon ? <span className="shrink-0">{project.icon}</span> : <FolderKanban className="h-3 w-3 shrink-0" />}
      <span className="truncate">{project.title}</span>
    </span>
  );
}

function CustomProps({ issue, display }: { issue: TeamIssue; display: CardDisplay }) {
  const catalog = useIssueCatalog();
  const props = (display.propertyIds ?? [])
    .map((id) => catalog.properties.find((p) => p.id === id))
    .filter((p): p is NonNullable<typeof p> => !!p && issue.properties?.[p.id] !== undefined);
  return (
    <>
      {props.map((p) => (
        <span key={p.id} className="inline-flex max-w-40 shrink-0 items-center gap-1 text-xs text-[var(--text-tertiary)]" title={p.name}>
          <PropertyValue property={p} issue={issue} />
        </span>
      ))}
    </>
  );
}

/**
 * 「工作中」小标（照 Multica issue-agent-activity-indicator）：有数字员工正在跑这条任务时显示执行者头像 + 「工作中」。
 * 颜色和呼吸动效用 Solo 侧栏「运行中」那一套（--warning-accent + session-status-breathing），扫一眼就能认出来。
 */
function WorkingBadge({ names }: { names?: string[] }) {
  const { t } = useTranslation('teamIssueViews');
  if (!names?.length) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--warning-accent)]"
      title={t('working.who', { names: names.join('、') })}
      data-testid="working-badge"
    >
      <span className="flex -space-x-1" aria-hidden>
        {names.slice(0, 3).map((n) => (
          <ActorAvatar key={n} name={n} type="employee" className="ring-1 ring-[var(--surface-elevated)]" />
        ))}
      </span>
      <span className="session-status-breathing h-1.5 w-1.5 rounded-full bg-[var(--warning-accent)]" aria-hidden />
      {t('working.badge')}
    </span>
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
  grouping = 'status',
  marks = {},
  onSelect,
  onCreate,
}: {
  issues: TeamIssue[];
  onOpen: (issue: TeamIssue) => void;
  /** 分组顺序（工作流的列）；没给按状态库分类 */
  ordered?: TeamStatus[];
  display?: CardDisplay;
  grouping?: BoardGrouping;
  marks?: IssueMarks;
  /** 给了就在行首显示勾选框（批量操作） */
  onSelect?: (ids: string[], on: boolean) => void;
  /** 给了就在组标题上放「+」：在这一组里新建（带上这一组的状态 / 负责人 / 项目） */
  onCreate?: (defaults: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const { columns, effective } = useGroups(issues, grouping, ordered);
  // 用户点过的组按点的来；没点过的：有任务展开、空组收起
  const [open, setOpen] = useState<Record<string, boolean>>({});
  return (
    <div role="list" className="pb-6">
      {columns.map((col) => {
        const rows = issues.filter(col.has);
        const expanded = open[col.key] ?? rows.length > 0;
        const defaults = createDefaults(col);
        return (
          <section key={col.key} data-status={col.status} data-group={col.status === undefined ? col.key : undefined}>
            <header className="group/header sticky top-0 z-[1] flex h-8 items-center gap-1 bg-[var(--surface)] pl-2 pr-3 text-xs font-medium text-[var(--text-secondary)]">
              <button
                type="button"
                aria-expanded={expanded}
                className="flex h-full min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => setOpen((o) => ({ ...o, [col.key]: !expanded }))}
              >
                <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)] transition-transform', expanded && 'rotate-90')} />
                {col.header}
                <span className="text-[var(--text-tertiary)]">{rows.length}</span>
              </button>
              {onCreate && defaults && (
                <button
                  type="button"
                  aria-label={t('group.add', { name: col.name })}
                  title={t('group.add', { name: col.name })}
                  className="flex h-6 w-6 items-center justify-center rounded-md opacity-0 hover:bg-[var(--surface-hover)] focus:opacity-100 group-hover/header:opacity-100"
                  onClick={() => onCreate(defaults)}
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              )}
            </header>
            {expanded &&
              rows.map((issue) => (
                <IssueRow
                  key={issue.id}
                  issue={issue}
                  onOpen={onOpen}
                  display={display}
                  hideProject={effective === 'project'}
                  working={marks.working?.get(issue.id)}
                  selected={marks.selected?.has(issue.id)}
                  highlight={marks.highlightId === issue.id}
                  onSelect={onSelect && ((on) => onSelect([issue.id], on))}
                />
              ))}
          </section>
        );
      })}
    </div>
  );
}

/**
 * 一行任务。顺序固定：优先级｜编号｜状态｜标题｜项目｜子任务进度｜日期｜负责人。
 * 标题至少留 240px、单行省略、悬停看全文；项目最宽 200px，窗口窄于 1100px 只留图标和前几个字，再窄就不显示；
 * 截止日期和负责人占固定宽度靠右，上下行对得齐。
 */
export function IssueRow({
  issue,
  onOpen,
  display = DEFAULT_DISPLAY,
  hideProject = false,
  working,
  selected,
  highlight,
  onSelect,
}: {
  issue: TeamIssue;
  onOpen: (issue: TeamIssue) => void;
  display?: CardDisplay;
  /** 已经按项目分组时不再重复显示项目 */
  hideProject?: boolean;
  working?: string[];
  selected?: boolean;
  highlight?: boolean;
  onSelect?: (on: boolean) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const card = display.card;
  const assignee = issue.assignee_type ? catalog.actorName(issue.assignee_type, issue.assignee_id) : '';
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (highlight) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [highlight]);
  return (
    <div
      ref={ref}
      role="listitem"
      data-issue-id={issue.id}
      data-selected={selected || undefined}
      className={cn(
        'group flex h-9 w-full items-center border-b border-[var(--border-default)] text-sm transition-colors duration-700',
        selected ? SELECTED : 'hover:bg-[var(--surface-hover)]',
        highlight && HIGHLIGHT,
      )}
    >
      {onSelect && (
        <input
          type="checkbox"
          aria-label={t('selectIssue', { id: issue.identifier })}
          className={cn('ml-3 shrink-0', !selected && 'opacity-0 focus:opacity-100 group-hover:opacity-100')}
          checked={!!selected}
          onChange={(e) => onSelect(e.target.checked)}
        />
      )}
      <button
        type="button"
        className={cn('flex h-full min-w-0 flex-1 items-center gap-2 overflow-hidden pr-4 text-left', onSelect ? 'pl-2' : 'pl-4')}
        onClick={() => onOpen(issue)}
      >
        {card.priority && <PriorityIcon priority={issue.priority} />}
        <span className="w-16 shrink-0 truncate text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>
        <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
        <span className="min-w-[120px] flex-1 truncate" title={issue.title}>
          {issue.title}
        </span>
        <WorkingBadge names={working} />
        <WakeupCardCue issue={issue} />
        {card.project && !hideProject && (
          <ProjectBadge id={issue.project_id} className="max-[1100px]:max-w-[8em] max-[860px]:hidden" />
        )}
        {card.labels && issue.labels.length > 0 && (
          <span className="hidden max-w-[220px] min-[1100px]:flex">
            <LabelChips labels={issue.labels} max={2} />
          </span>
        )}
        <span className="hidden items-center gap-2 min-[1100px]:flex">
          <CustomProps issue={issue} display={display} />
        </span>
        {card.childProgress && <ChildProgress issue={issue} />}
        {card.startDate && <DueDate value={issue.start_date} start />}
        {card.dueDate && (
          <span className="flex w-[88px] shrink-0 justify-end">
            <DueDate value={issue.due_date} />
          </span>
        )}
        {card.assignee && (
          <span className="flex w-5 shrink-0 justify-end" title={assignee || undefined}>
            {issue.assignee_type && <ActorAvatar name={assignee} type={issue.assignee_type} className="h-5 w-5 text-[11px]" />}
          </span>
        )}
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
  /** 「已开始」类的状态列（不含受阻）：看板上铺一层浅色底 */
  started?: boolean;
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

/** 分组的列（列表的组 / 看板的列）；属性分组指向的属性没了（归档 / 删除 / 不是单选）就退回按状态（照 Multica） */
function useGroups(
  issues: TeamIssue[],
  grouping: BoardGrouping,
  ordered?: TeamStatus[],
): { columns: BoardColumn[]; effective: BoardGrouping } {
  const { t } = useTranslation('teamIssues');
  const tv = useTranslation('teamIssueViews').t;
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  const property = grouping.startsWith('property:')
    ? catalog.properties.find((p) => `property:${p.id}` === grouping && p.type === 'select')
    : undefined;
  const effective: BoardGrouping = grouping.startsWith('property:') && !property ? 'status' : grouping;
  const columns: BoardColumn[] =
    effective === 'status'
      ? columnsFor(catalog.statuses, issues, ordered).map((s) => ({
          key: s.key,
          name: label(s),
          status: s.key,
          started: s.category === 'started' && s.key !== 'blocked',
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
  return { columns, effective };
}

/** 在某一组里新建时预填的值；按属性分组的组新建对话框填不了，不给 */
function createDefaults(col: BoardColumn): Record<string, unknown> | null {
  if (col.status !== undefined) return { status: col.status };
  if (!col.patch || 'properties' in col.patch) return null;
  return col.patch;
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
  marks = {},
  onCreate,
  onHideStatus,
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
  marks?: IssueMarks;
  /** 给了就在列头放「+」：在这一列新建 */
  onCreate?: (defaults: Record<string, unknown>) => void;
  /** 给了就在状态列的「…」菜单里放「隐藏此列」 */
  onHideStatus?: (status: string) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const tv = useTranslation('teamIssueViews').t;
  const [dragId, setDragId] = useState<string | null>(null);
  const [hover, setHover] = useState<{ status: string; index: number } | null>(null);
  const { columns, effective } = useGroups(issues, grouping, ordered);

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
        const defaults = createDefaults(col);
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
              'flex w-72 shrink-0 flex-col rounded-lg',
              // 照 Multica：正在推进的列（进行中、待验收这类「已开始」且不是受阻的）铺一层很淡的暖色，只在列底区分，不压卡片
              col.started ? 'bg-[color-mix(in_srgb,var(--warning-accent)_4%,var(--surface-hover-soft))]' : 'bg-[var(--surface-hover-soft)]',
              hover?.status === key && 'ring-1 ring-[var(--border-default)]',
            )}
            onDragOver={over(column.length)}
            onDrop={(e) => {
              e.preventDefault();
              drop(col, column, hover?.status === key ? hover.index : column.length);
            }}
          >
            <header className="group/col flex h-9 items-center gap-2 pl-3 pr-1.5 text-xs font-medium text-[var(--text-secondary)]">
              {col.header}
              <span className="text-[var(--text-tertiary)]">{column.length}</span>
              <span className="flex-1" />
              {onHideStatus && col.status !== undefined && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={tv('group.menu', { name: col.name })}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => onHideStatus(col.status as string)}>{tv('group.hide')}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {onCreate && defaults && (
                <button
                  type="button"
                  aria-label={tv('group.add', { name: col.name })}
                  title={tv('group.add', { name: col.name })}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
                  onClick={() => onCreate(defaults)}
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              )}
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
                    showProject={effective !== 'project'}
                    showAssignee={effective !== 'assignee'}
                    working={marks.working?.get(issue.id)}
                    selected={marks.selected?.has(issue.id)}
                    highlight={marks.highlightId === issue.id}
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

/**
 * 看板卡片（照 Multica board-card）：第一行优先级 + 编号，右边「工作中」；标题两行省略；
 * 项目（跨项目时）/ 标签 / 自定义属性一行；底部左边负责人头像 + 全名，右边日期、子任务进度，都没有时显示更新时间。
 */
function IssueCard({
  issue,
  display = DEFAULT_DISPLAY,
  showProject,
  showAssignee,
  working,
  selected,
  highlight,
  dragging,
  onOpen,
  onDragStart,
  onDragEnd,
}: {
  issue: TeamIssue;
  display?: CardDisplay;
  showProject: boolean;
  showAssignee: boolean;
  working?: string[];
  selected?: boolean;
  highlight?: boolean;
  dragging: boolean;
  onOpen: (issue: TeamIssue) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const common = useTranslation().t;
  const catalog = useIssueCatalog();
  const card = display.card;
  const assignee = card.assignee && showAssignee && issue.assignee_type && issue.assignee_id
    ? { type: issue.assignee_type, name: catalog.actorName(issue.assignee_type, issue.assignee_id) }
    : null;
  const progress = card.childProgress && (issue.child_progress?.total ?? 0) > 0;
  const start = card.startDate && issue.start_date;
  const due = card.dueDate && issue.due_date;
  const updated = Date.parse(issue.updated_at);
  const project = card.project && showProject && issue.project_id;
  const labels = card.labels && issue.labels.length > 0;
  return (
    <button
      type="button"
      draggable
      data-issue-id={issue.id}
      data-selected={selected || undefined}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', issue.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(issue)}
      className={cn(
        'flex w-full flex-col gap-1.5 rounded-md border border-[var(--border-default)] p-2.5 text-left text-sm transition-colors duration-700',
        selected ? SELECTED : 'bg-[var(--surface-elevated)] hover:bg-[var(--surface-hover)]',
        highlight && HIGHLIGHT,
        dragging && 'opacity-40',
      )}
    >
      <span className="flex items-center gap-1.5 text-xs text-[var(--text-tertiary)]">
        {card.priority && <PriorityIcon priority={issue.priority} />}
        {issue.identifier}
        <span className="flex-1" />
        <WorkingBadge names={working} />
      </span>
      <span className="line-clamp-2 font-medium" title={issue.title}>
        {issue.title}
      </span>
      {card.description && issue.description && (
        <span className="line-clamp-2 text-xs text-[var(--text-tertiary)]">{issue.description}</span>
      )}
      {(project || labels || (display.propertyIds?.length ?? 0) > 0) && (
        <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
          {project && <ProjectBadge id={issue.project_id} className="max-w-full" />}
          {labels && <LabelChips labels={issue.labels} max={2} />}
          <CustomProps issue={issue} display={display} />
        </span>
      )}
      <WakeupCardCue issue={issue} />
      <span className="flex min-h-5 items-center gap-2 text-xs text-[var(--text-tertiary)]">
        {assignee && (
          <span className="flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
            <ActorAvatar name={assignee.name} type={assignee.type} className="h-5 w-5 text-[11px]" />
            <span className="truncate">{assignee.name}</span>
          </span>
        )}
        <span className="flex-1" />
        {start && <DueDate value={issue.start_date} start />}
        {due && <DueDate value={issue.due_date} />}
        {progress && <ChildProgress issue={issue} />}
        {!start && !due && !progress && !Number.isNaN(updated) && (
          <span className="shrink-0" title={issue.updated_at}>
            {t('card.updatedAgo', { time: formatRelative(updated, Date.now(), common) })}
          </span>
        )}
      </span>
    </button>
  );
}
