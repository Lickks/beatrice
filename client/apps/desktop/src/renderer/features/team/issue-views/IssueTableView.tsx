/**
 * 表格视图（照 Multica table-view）：列可选、表头点按排序、拖表头换列序（标题列固定在最前）、拖表头右缘改列宽、
 * 行首勾选、状态 / 优先级 / 负责人列内直接改；可按状态 / 负责人 / 项目 / 单选或勾选属性分组（组可折叠），
 * 开「层级」时子任务缩进在父任务下面（父任务也在结果里才算，照 Multica 的 membership 规则），父任务可折叠。
 * 勾选列和标题列横向滚动时固定在左边（窄窗口标题列收到 240，没拖过的状态、优先级列收到 96）；右边还有列时和看板一样右缘渐隐 + 圆形「›」（useScrollEdges）。
 */
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight } from 'lucide-react';
import { useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { groupStatuses, PriorityIcon, StatusIcon } from '../issues/icons';
import { SELECTED, useScrollEdges } from '../issues/IssueViews';
import {
  ActorAvatar,
  AssigneePicker,
  LabelChips,
  PriorityPicker,
  PropertyButton,
  StatusPicker,
  type HandoffChoice,
  useStatusLabel,
} from '../issues/pickers';
import type { ActorType, TeamIssue, TeamProperty, TeamStatus } from '../issues/types';
import { ChildProgress, PropertyValue } from './display';
import { sortForColumn, type TableColumn, type TableGrouping, type ViewConfig } from './viewConfig';

export type IssueEdit = (
  issue: TeamIssue,
  patch: Record<string, unknown>,
  handoff?: HandoffChoice,
) => void;

/** 默认列宽（照 Multica DEFAULT_TABLE_COLUMNS，其余列 150）与拖动范围（标题 260 起，其余 96 起，最宽 640） */
const DEFAULT_WIDTH: Partial<Record<string, number>> = {
  title: 360,
  status: 150,
  priority: 130,
  assignee: 180,
  due_date: 140,
  labels: 220,
};
export const columnWidth = (c: ViewConfig, col: TableColumn) =>
  c.column_widths[col] ?? DEFAULT_WIDTH[col] ?? 150;
export const clampWidth = (col: TableColumn, w: number) =>
  Math.round(Math.min(640, Math.max(col === 'title' ? 260 : 96, w)));

/** 把 from 列挪到 to 列的位置（照 Multica reorderTableColumn；标题列不动） */
export function moveColumn(cols: TableColumn[], from: TableColumn, to: TableColumn): TableColumn[] {
  if (from === 'title' || to === 'title' || from === to) return cols;
  const i = cols.indexOf(from);
  const j = cols.indexOf(to);
  if (i < 0 || j < 0) return cols;
  const next = [...cols];
  next.splice(i, 1);
  next.splice(j, 0, from);
  return next;
}

export interface TableGroup {
  key: string;
  label: string;
  issues: TeamIssue[];
}

const ASSIGNEE_ORDER: Record<string, number> = { member: 0, employee: 1, squad: 2 };

/**
 * 表格分组（照 Multica issue_table_group 的组序）：状态按状态列顺序；负责人成员、数字员工、小队、无负责人依次，同类按名字；
 * 项目「无项目」在前、其余按名字；单选属性按选项顺序、最后「无值」；勾选属性 否、是、无值。只出有任务的组。
 */
export function tableGroups(
  issues: TeamIssue[],
  grouping: Exclude<TableGrouping, 'none'>,
  ctx: {
    statuses: TeamStatus[];
    statusLabel: (key: string) => string;
    actorName: (type: string, id: string) => string;
    projectTitle: (id: string) => string | undefined;
    property: TeamProperty | undefined;
    labels: { noAssignee: string; noProject: string; noValue: string };
  },
): TableGroup[] {
  const buckets = new Map<string, TeamIssue[]>();
  const rank = new Map<string, [number, string]>();
  const add = (key: string, order: number, label: string, issue: TeamIssue) => {
    if (!buckets.has(key)) {
      buckets.set(key, []);
      rank.set(key, [order, label]);
    }
    buckets.get(key)?.push(issue);
  };
  const statusOrder = new Map(ctx.statuses.map((st, i) => [st.key, i]));
  const prop = ctx.property;
  const options = prop?.config.options ?? [];
  for (const i of issues) {
    if (grouping === 'status') {
      add(i.status, statusOrder.get(i.status) ?? 999, ctx.statusLabel(i.status), i);
    } else if (grouping === 'assignee') {
      if (i.assignee_type && i.assignee_id)
        add(`${i.assignee_type}:${i.assignee_id}`, ASSIGNEE_ORDER[i.assignee_type] ?? 3,
          ctx.actorName(i.assignee_type, i.assignee_id), i);
      else add('none', 3, ctx.labels.noAssignee, i);
    } else if (grouping === 'project') {
      if (i.project_id) add(i.project_id, 1, ctx.projectTitle(i.project_id) ?? i.project_id, i);
      else add('none', 0, ctx.labels.noProject, i);
    } else if (prop) {
      const v = i.properties?.[prop.id];
      if (prop.type === 'checkbox') {
        if (typeof v === 'boolean') add(String(v), v ? 1 : 0, v ? '✓' : '✗', i);
        else add('none', 2, ctx.labels.noValue, i);
      } else {
        const at = options.findIndex((o) => o.id === v);
        if (at >= 0) add(options[at].id, at, options[at].name, i);
        else add('none', options.length, ctx.labels.noValue, i);
      }
    }
  }
  return [...buckets.entries()]
    .map(([key, list]) => ({ key, label: rank.get(key)?.[1] ?? key, issues: list }))
    .sort((a, b) => {
      const [ra, la] = rank.get(a.key) ?? [0, ''];
      const [rb, lb] = rank.get(b.key) ?? [0, ''];
      return ra - rb || (grouping === 'status' ? 0 : la.localeCompare(lb));
    });
}

export interface TableRow {
  issue: TeamIssue;
  depth: number;
  hasChildren: boolean;
}

/**
 * 层级行（照 Multica table hierarchy）：父任务不在这批里的算顶层，子任务排在父任务下面、深一层；折叠的父任务不展开。
 * 同层保持传入的排序。
 */
export function hierarchyRows(issues: TeamIssue[], collapsed: ReadonlySet<string>): TableRow[] {
  const ids = new Set(issues.map((i) => i.id));
  const kids = new Map<string, TeamIssue[]>();
  for (const i of issues)
    if (i.parent_id && ids.has(i.parent_id)) kids.set(i.parent_id, [...(kids.get(i.parent_id) ?? []), i]);
  const out: TableRow[] = [];
  const seen = new Set<string>();
  const walk = (issue: TeamIssue, depth: number) => {
    if (seen.has(issue.id)) return;
    seen.add(issue.id);
    const children = kids.get(issue.id) ?? [];
    out.push({ issue, depth, hasChildren: children.length > 0 });
    if (!collapsed.has(issue.id)) for (const c of children) walk(c, depth + 1);
  };
  for (const i of issues) if (!i.parent_id || !ids.has(i.parent_id)) walk(i, 0);
  return out;
}

export function useColumnLabel(): (col: TableColumn) => string {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  return (col) =>
    col.startsWith('property:')
      ? (catalog.properties.find((p) => p.id === col.slice('property:'.length))?.name ?? col)
      : t(`column.${col}`);
}

const NARROW_QUERY = '(max-width: 1099px)';
/** 窄窗口下标题列宽；状态、优先级没拖过宽度时收到 96，让负责人不用横向滚动就看得到 */
const NARROW_TITLE = 240;
const NARROW_COMPACT = 96;

/**
 * 横向滚动时固定在左边的格子（勾选列 left 0、标题列 left 32）：底色是页面底色，再用内阴影叠这一行的悬停 / 选中色（行上的 --row-bg），
 * 滚过去的格子不会从下面透出来，悬停 / 选中时和整行同色。不用 background-image 叠：开壁纸时全局样式会把 sticky 格子的
 * background-image 换成壁纸画布，叠的那层就没了，标题格悬停时比同一行别的格子白一截。
 */
const STICKY_CELL = 'sticky z-[1] bg-[var(--surface)] [box-shadow:inset_0_0_0_9999px_var(--row-bg)]';

/** 窗口是否窄于 1100px（跟着窗口大小变） */
function useNarrow(): boolean {
  return useSyncExternalStore(
    (fn) => {
      const mq = window.matchMedia?.(NARROW_QUERY);
      mq?.addEventListener('change', fn);
      return () => mq?.removeEventListener('change', fn);
    },
    () => window.matchMedia?.(NARROW_QUERY).matches ?? false,
  );
}

export function IssueTableView({
  issues,
  config,
  onConfig,
  onOpen,
  onEdit,
  selected,
  onSelect,
}: {
  issues: TeamIssue[];
  config: ViewConfig;
  onConfig: (patch: Partial<ViewConfig>) => void;
  onOpen: (issue: TeamIssue) => void;
  onEdit: IssueEdit;
  selected: Set<string>;
  onSelect: (ids: string[], on: boolean) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const columnLabel = useColumnLabel();
  const statusLabel = useStatusLabel();
  const ti = useTranslation('teamIssues').t;
  const props = new Map(catalog.properties.map((p) => [p.id, p]));
  const narrow = useNarrow();
  // 已归档 / 删掉的属性列不显示；窗口窄时先让出标签列，负责人等不用横向滚动就看得到
  const columns = config.columns.filter(
    (c) => (!c.startsWith('property:') || props.has(c.slice('property:'.length))) && !(narrow && c === 'labels'),
  );
  // 没单独开「编号」列时，编号显示在标题前（和列表、看板一样认得出是哪条）
  const inlineId = !columns.includes('identifier');
  const allOn = issues.length > 0 && issues.every((i) => selected.has(i.id));
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [collapsedParents, setCollapsedParents] = useState<Set<string>>(new Set());
  const [live, setLive] = useState<{ col: TableColumn; width: number } | null>(null);
  const [dragCol, setDragCol] = useState<TableColumn | null>(null);
  const flip = (set: Set<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };
  const widthOf = (col: TableColumn) =>
    live?.col === col
      ? live.width
      : col === 'title' && narrow
        ? Math.min(NARROW_TITLE, columnWidth(config, col))
        : narrow && (col === 'status' || col === 'priority') && config.column_widths[col] === undefined
          ? NARROW_COMPACT
          : columnWidth(config, col);
  const scrollRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(scrollRef, columns.map(columnLabel), 'thead th[data-column]', { left: false });

  /** 拖表头右缘：拖动中只改本地宽度，松手才写进配置 */
  const startResize = (col: TableColumn) => (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = widthOf(col);
    let width = w0;
    const move = (ev: PointerEvent) => {
      width = clampWidth(col, w0 + ev.clientX - x0);
      setLive({ col, width });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setLive(null);
      if (width !== w0) onConfig({ column_widths: { ...config.column_widths, [col]: width } });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // 分组属性没了（归档 / 删除）或类型不对就不分组（照 Multica）
  const groupProp = config.table_grouping.startsWith('property:')
    ? props.get(config.table_grouping.slice('property:'.length))
    : undefined;
  const grouping: TableGrouping =
    config.table_grouping.startsWith('property:') &&
    !(groupProp && (groupProp.type === 'select' || groupProp.type === 'checkbox'))
      ? 'none'
      : config.table_grouping;
  const groups: (TableGroup | null)[] =
    grouping === 'none'
      ? [null]
      : tableGroups(issues, grouping, {
          statuses: groupStatuses(catalog.statuses).flatMap((g) => g.statuses),
          statusLabel: (k) => statusLabel(catalog.status(k), k),
          actorName: catalog.actorName,
          projectTitle: (id) => catalog.projects.find((p) => p.id === id)?.title,
          property: groupProp,
          labels: {
            noAssignee: ti('assignee.none'),
            noProject: ti('project.none'),
            noValue: t('filter.noValue'),
          },
        });
  const rowsOf = (list: TeamIssue[]): TableRow[] =>
    config.table_hierarchy
      ? hierarchyRows(list, collapsedParents)
      : list.map((issue) => ({ issue, depth: 0, hasChildren: false }));

  const cell = (row: TableRow, col: TableColumn) => {
    const issue = row.issue;
    switch (col) {
      case 'title':
        return (
          <span className="flex min-w-0 flex-1 items-center gap-1" style={{ paddingLeft: row.depth * 16 }}>
            {row.hasChildren ? (
              <button
                type="button"
                aria-label={t('table.toggleChildren')}
                aria-expanded={!collapsedParents.has(issue.id)}
                className="shrink-0 rounded p-0.5 hover:bg-[var(--surface-chip)]"
                onClick={() => setCollapsedParents((c) => flip(c, issue.id))}
              >
                {collapsedParents.has(issue.id) ? (
                  <ChevronRight className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            ) : (
              row.depth > 0 && <span className="w-[18px] shrink-0" />
            )}
            {inlineId && <span className="w-14 shrink-0 truncate text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>}
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-left hover:underline"
              title={issue.title}
              onClick={() => onOpen(issue)}
            >
              {issue.title}
            </button>
          </span>
        );
      case 'identifier':
        return <span className="text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>;
      case 'status': {
        const st = catalog.status(issue.status);
        return (
          <StatusPicker
            value={issue.status}
            projectId={issue.project_id}
            issue={{ id: issue.id, identifier: issue.identifier }}
            onChange={(status, handoff) => onEdit(issue, { status }, handoff)}
            trigger={
              <PropertyButton
                icon={<StatusIcon status={st} category={issue.status_category} />}
                label={statusLabel(st, issue.status)}
              />
            }
          />
        );
      }
      case 'priority':
        return (
          <PriorityPicker
            value={issue.priority}
            onChange={(priority) => onEdit(issue, { priority })}
            trigger={
              <PropertyButton
                icon={<PriorityIcon priority={issue.priority} />}
                label={ti(`priority.${issue.priority}`)}
              />
            }
          />
        );
      case 'assignee':
        return (
          <AssigneePicker
            type={issue.assignee_type}
            id={issue.assignee_id}
            onChange={(type: ActorType | null, id: string | null) =>
              onEdit(issue, { assignee_type: type, assignee_id: id })
            }
          />
        );
      case 'labels':
        return <LabelChips labels={issue.labels} max={2} />;
      case 'project':
        return (
          <span className="truncate">
            {catalog.projects.find((p) => p.id === issue.project_id)?.title ?? ''}
          </span>
        );
      case 'start_date':
      case 'due_date':
        return <span className="text-xs">{issue[col] ?? ''}</span>;
      case 'created_at':
      case 'updated_at':
        return (
          <span className="text-xs text-[var(--text-tertiary)]">{issue[col]?.slice(0, 10)}</span>
        );
      case 'child_progress':
        return <ChildProgress issue={issue} />;
      case 'creator': {
        const name = catalog.actorName(issue.creator_type, issue.creator_id);
        return (
          <span className="flex min-w-0 items-center gap-1.5">
            <ActorAvatar name={name} type={issue.creator_type} />
            <span className="truncate">{name}</span>
          </span>
        );
      }
      default: {
        const prop = props.get(col.slice('property:'.length));
        return prop ? <PropertyValue property={prop} issue={issue} /> : null;
      }
    }
  };

  return (
    <div className="relative h-full">
      <div ref={scrollRef} className="h-full overflow-auto" style={edges.style}>
        <table
          className="min-w-full table-fixed border-collapse text-sm"
          style={{ width: 32 + columns.reduce((sum, c) => sum + widthOf(c), 0) }}
          aria-label={t('mode.table')}
        >
          <colgroup>
            <col style={{ width: 32 }} />
            {columns.map((col) => (
              <col key={col} style={{ width: widthOf(col) }} />
            ))}
            {/* 末尾的空列吃掉多出来的宽度：表格铺满，各列仍是设定的宽度 */}
            <col />
          </colgroup>
          <thead className="sticky top-0 z-[2] bg-[var(--surface)]">
            <tr className="border-b border-[var(--border-default)] text-left text-xs text-[var(--text-secondary)] [--row-bg:transparent]">
              <th className={cn('left-0 w-8 px-2', STICKY_CELL)}>
                <input
                  type="checkbox"
                  aria-label={t('selectAll')}
                  checked={allOn}
                  onChange={(e) =>
                    onSelect(
                      issues.map((i) => i.id),
                      e.target.checked,
                    )
                  }
                />
              </th>
              {columns.map((col) => {
                const next = sortForColumn(config, col);
                const active = next && config.sort === next.sort;
                const movable = col !== 'title';
                return (
                  <th
                    key={col}
                    data-column={col}
                    draggable={movable}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', col);
                      setDragCol(col);
                    }}
                    onDragEnd={() => setDragCol(null)}
                    onDragOver={(e) => {
                      if (dragCol && movable) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragCol) onConfig({ columns: moveColumn(config.columns, dragCol, col) });
                      setDragCol(null);
                    }}
                    className={cn(
                      'overflow-hidden whitespace-nowrap px-2 py-1.5 font-medium',
                      movable ? 'relative cursor-grab' : cn('left-8', STICKY_CELL),
                      dragCol === col && 'opacity-50',
                    )}
                  >
                    {next ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                        aria-sort={
                          active
                            ? config.direction === 'asc'
                              ? 'ascending'
                              : 'descending'
                            : undefined
                        }
                        onClick={() => onConfig(next)}
                      >
                        {columnLabel(col)}
                        {active &&
                          (config.direction === 'asc' ? (
                            <ArrowUp className="h-3 w-3" />
                          ) : (
                            <ArrowDown className="h-3 w-3" />
                          ))}
                      </button>
                    ) : (
                      columnLabel(col)
                    )}
                    <span
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={t('table.resize', { column: columnLabel(col) })}
                      className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--border-default)]"
                      draggable={false}
                      onDragStart={(e) => e.preventDefault()}
                      onPointerDown={startResize(col)}
                    />
                  </th>
                );
              })}
              <th aria-hidden />
            </tr>
          </thead>
          <tbody>
            {groups.flatMap((group) => {
              const folded = !!group && collapsedGroups.has(group.key);
              return [
                group && (
                  <tr
                    key={`group:${group.key}`}
                    data-group={group.key}
                    className="h-8 border-b border-[var(--border-default)] bg-[var(--surface-hover-soft)]"
                  >
                    <td colSpan={columns.length + 2} className="px-2">
                      <button
                        type="button"
                        aria-expanded={!folded}
                        // 横向滚动时组名跟着标题列留在左边
                        className="sticky left-2 flex items-center gap-1.5 text-xs font-medium"
                        onClick={() => setCollapsedGroups((c) => flip(c, group.key))}
                      >
                        {folded ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        {group.label}
                        <span className="font-normal text-[var(--text-tertiary)]">{group.issues.length}</span>
                      </button>
                    </td>
                  </tr>
                ),
                ...(folded ? [] : rowsOf(group ? group.issues : issues)).map((row) => (
                  <tr
                    key={row.issue.id}
                    data-issue-id={row.issue.id}
                    data-depth={row.depth}
                    data-selected={selected.has(row.issue.id) || undefined}
                    className={cn(
                      'h-9 border-b border-[var(--border-default)]',
                      selected.has(row.issue.id)
                        ? cn(SELECTED, '[--row-bg:var(--chat-input-chip-bg)]')
                        : '[--row-bg:transparent] hover:bg-[var(--surface-hover)] hover:[--row-bg:var(--surface-hover)]',
                    )}
                  >
                    <td className={cn('left-0 px-2', STICKY_CELL)}>
                      <input
                        type="checkbox"
                        aria-label={t('selectIssue', { id: row.issue.identifier })}
                        checked={selected.has(row.issue.id)}
                        onChange={(e) => onSelect([row.issue.id], e.target.checked)}
                      />
                    </td>
                    {columns.map((col) => (
                      <td key={col} className={cn('max-w-0 overflow-hidden px-2', col === 'title' && cn('left-8', STICKY_CELL))}>
                        <div className="flex min-w-0 items-center">{cell(row, col)}</div>
                      </td>
                    ))}
                    <td aria-hidden />
                  </tr>
                )),
              ];
            })}
          </tbody>
        </table>
      </div>
      {edges.overlay}
    </div>
  );
}
