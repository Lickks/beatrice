/**
 * 任务的列表视图与看板视图（照 Multica list-view / board-view），两者共用「分组」：按状态（工作流的列）、负责人、
 * 项目或单选属性分组。列表的组可折叠，空组默认收起；看板拖到别的列就把这一项改成那一列的值，
 * 按状态分列且手动排序时列内拖拽改 position。看板用原生拖放：SortableList 只支持单列重排，跨列移动用不上。
 * 给了 `paging`（按组分页）时组 / 列头的条数是服务端全量，每组 / 每列滚到底自动加载下一页（照 Multica ListLoadMoreFooter）。
 */
import { AlertTriangle, CalendarDays, CalendarPlus, ChevronLeft, ChevronRight, FolderKanban, MoreHorizontal, Plus } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { formatAbsolute, formatRelative } from '@/hooks/useRelativeTime';
import { cn } from '@/lib/utils';

import { useContextMenu } from '../components/contextMenu';
import { ChildProgress, PropertyValue } from '../issue-views/display';
import { WakeupCardCue } from '../wakeups/WakeupCardCue';
import { useIssueCatalog } from './catalog';
import { useFailure } from './detail/RunFailureNotice';
import { IssueActionsMenu } from './IssueActionsMenu';
import { groupStatuses, PriorityIcon, StatusIcon } from './icons';
import { ActorAvatar, LabelChips, LabelDot, useStatusLabel } from './pickers';
import type { TeamIssue, TeamProperty, TeamRun, TeamStatus } from './types';
import { GROUP_PAGE, type GroupPaging } from './useIssues';

/** 选中的行 / 卡片：和 Solo 自动化列表的选中项同一种浅色填充（悬停时保持选中色）；列表行另带圆角 */
export const SELECTED = 'bg-[var(--chat-input-chip-bg)]';

/** 刚新建的任务：短暂高亮一下，方便在列表里找到 */
const HIGHLIGHT = 'bg-[color-mix(in_srgb,var(--remote-status-ready)_18%,transparent)]';

/** 卡片 / 行上显示哪些属性（照 Multica CardProperties）；不给按默认。 */
export interface CardDisplay {
  card: Partial<Record<'priority' | 'description' | 'assignee' | 'startDate' | 'dueDate' | 'project' | 'labels' | 'childProgress', boolean>>;
  /** 显示值的自定义属性 */
  propertyIds?: string[];
}

const DEFAULT_DISPLAY: CardDisplay = { card: { priority: true, assignee: true, dueDate: true, labels: true } };

/** 视图上和任务一起显示的运行时信息：谁在干活、哪些运行失败了、选中了哪些、刚建的是哪条 */
export interface IssueMarks {
  /** 任务 id → 正在运行的数字员工名字 */
  working?: Map<string, string[]>;
  /** 任务 id → 最近一次失败的运行（之后成功过或正在跑的不在里面） */
  failed?: Map<string, TeamRun>;
  /** 点「运行失败」标签：打开那次运行的执行记录 */
  onOpenRun?: (run: TeamRun) => void;
  selected?: Set<string>;
  highlightId?: string | null;
}

export function DueDate({ value, start = false, className }: { value: string | null; start?: boolean; className?: string }) {
  if (!value) return null;
  const Icon = start ? CalendarPlus : CalendarDays;
  return (
    <span className={cn('inline-flex min-w-0 shrink-0 items-center gap-1 text-xs text-[var(--text-tertiary)]', className)}>
      <Icon className="h-3 w-3 shrink-0" />
      <span className="truncate">{value}</span>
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

export function CustomProps({ issue, display }: { issue: TeamIssue; display: CardDisplay }) {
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
 * 「工作中」标记（照 Multica issue-agent-activity-indicator）：有数字员工正在跑这条任务时显示执行者头像 + 「工作中」。
 * 做成和列头同一字号的浅橙底胶囊（Solo 侧栏「运行中」的 --warning-accent + 呼吸点），扫一眼就能认出来。
 */
export function WorkingBadge({ names }: { names?: string[] }) {
  const { t } = useTranslation('teamIssueViews');
  if (!names?.length) return null;
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--warning-accent)_14%,transparent)] pl-0.5 pr-2 text-xs font-medium text-[var(--warning-accent)]"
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
 * 红色「⚠ 运行失败」标签：悬停是失败原因（和详情页红条同一句），点它打开那次运行的执行记录（没给 onOpen 就跟着点进任务详情）。
 * 卡片 / 行本身是按钮，这里用 role=button 的 span，点它不触发外层。
 */
export function FailedRunTag({ run, onOpen }: { run?: TeamRun; onOpen?: (run: TeamRun) => void }) {
  const { t } = useTranslation('teamRuns');
  const failure = useFailure();
  if (!run) return null;
  const reason = failure(run.failure_reason, run.error).label;
  const open = (e: MouseEvent | KeyboardEvent) => {
    if (!onOpen) return;
    e.stopPropagation();
    e.preventDefault();
    onOpen(run);
  };
  return (
    <span
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      data-failed-run-tag={run.id}
      title={t('failedBanner', { name: run.employee_name, reason })}
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-[var(--error-bg)] px-1.5 text-xs font-medium text-[var(--error-fg)] hover:underline"
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') open(e);
      }}
    >
      <AlertTriangle className="h-3 w-3" aria-hidden />
      {t('failedTag')}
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
  paging,
}: {
  issues: TeamIssue[];
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  /** 分组顺序（工作流的列）；没给按状态库分类 */
  ordered?: TeamStatus[];
  display?: CardDisplay;
  grouping?: BoardGrouping;
  marks?: IssueMarks;
  /** 给了就在行首显示勾选框（批量操作） */
  onSelect?: (ids: string[], on: boolean) => void;
  /** 给了就在组标题上放「+」：在这一组里新建（带上这一组的状态 / 负责人 / 项目） */
  onCreate?: (defaults: Record<string, unknown>) => void;
  /** 按组分页：组标题的条数、组尾的加载更多 */
  paging?: GroupPaging | null;
}) {
  const { t } = useTranslation('teamIssueViews');
  const { columns, effective } = useGroups(issues, grouping, ordered);
  // 用户点过的组按点的来；没点过的：有任务展开、空组收起
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const runColumn = issues.some((i) => marks.working?.has(i.id) || marks.failed?.has(i.id));
  return (
    <div role="list" className="pb-6 pr-[var(--issue-peek-reserve,0px)]">
      {columns.map((col) => {
        const rows = issues.filter(col.has);
        const count = paging?.total(col.key) ?? rows.length;
        const expanded = open[col.key] ?? count > 0;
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
                <span className="text-[var(--text-tertiary)]">{count}</span>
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
                  hideAssignee={effective === 'assignee'}
                  runColumn={runColumn}
                  working={marks.working?.get(issue.id)}
                  failed={marks.failed?.get(issue.id)}
                  onOpenRun={marks.onOpenRun}
                  selected={marks.selected?.has(issue.id)}
                  highlight={marks.highlightId === issue.id}
                  onSelect={onSelect && ((on) => onSelect([issue.id], on))}
                />
              ))}
            {expanded && <LoadMoreFooter paging={paging} groupKey={col.key} />}
          </section>
        );
      })}
    </div>
  );
}

/**
 * 一行任务。顺序固定：优先级｜编号｜状态｜标题｜项目｜标签｜开始日期｜运行状态｜子任务进度｜截止日期｜负责人。
 * 标题至少留 120px、单行省略、悬停看全文；项目最宽 200px，窗口窄于 1100px 只留图标和前几个字，再窄就不显示；
 * 标题右边的元信息各占一列固定宽度、靠右，这一行没有就留空位，上下行对得齐。运行状态那一列只在列表里有任务在工作 / 运行失败时留（`runColumn`）。
 */
export function IssueRow({
  issue,
  onOpen,
  display = DEFAULT_DISPLAY,
  hideProject = false,
  hideAssignee = false,
  runColumn = false,
  working,
  failed,
  onOpenRun,
  selected,
  highlight,
  onSelect,
}: {
  issue: TeamIssue;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  display?: CardDisplay;
  /** 已经按项目分组时不再重复显示项目 */
  hideProject?: boolean;
  /** 已经按负责人分组时不再重复显示负责人头像 */
  hideAssignee?: boolean;
  /** 给运行状态（工作中 / 运行失败）留一列固定宽度，没有的行留空位 */
  runColumn?: boolean;
  working?: string[];
  failed?: TeamRun;
  onOpenRun?: (run: TeamRun) => void;
  selected?: boolean;
  highlight?: boolean;
  onSelect?: (on: boolean) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const card = display.card;
  const assignee = issue.assignee_type ? catalog.actorName(issue.assignee_type, issue.assignee_id) : '';
  const ref = useRef<HTMLDivElement>(null);
  const ctx = useContextMenu();
  useEffect(() => {
    if (highlight) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [highlight]);
  return (
    <div
      ref={ref}
      role="listitem"
      data-issue-id={issue.id}
      data-selected={selected || undefined}
      onContextMenu={ctx.onContextMenu}
      // 和 Solo 列表一样：行之间不画线，悬停 / 选中是圆角浅色填充
      className={cn(
        'group mx-1.5 flex h-9 items-center rounded-lg text-sm transition-colors duration-700',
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
        data-issue-open
        onClick={(e) => onOpen(issue, e)}
      >
        {card.priority && <PriorityIcon priority={issue.priority} />}
        <span className="w-16 shrink-0 truncate text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>
        <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
        <span className="min-w-[120px] flex-1 truncate" title={issue.title}>
          {issue.title}
        </span>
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
        {card.startDate && (
          <span className="flex w-[88px] shrink-0 justify-end">
            <DueDate value={issue.start_date} start />
          </span>
        )}
        {(runColumn || !!working?.length || !!failed) && (
          <span className={cn('flex shrink-0 justify-end', runColumn && 'w-[104px]')} data-testid="row-run">
            <WorkingBadge names={working} />
            <FailedRunTag run={failed} onOpen={onOpenRun} />
          </span>
        )}
        {card.childProgress && (
          <span className="flex w-[72px] shrink-0 justify-end">
            <ChildProgress issue={issue} />
          </span>
        )}
        {card.dueDate && (
          <span className="flex w-[88px] shrink-0 justify-end">
            <DueDate value={issue.due_date} />
          </span>
        )}
        {card.assignee && !hideAssignee && (
          <span className="flex w-5 shrink-0 justify-end" title={assignee || undefined}>
            {issue.assignee_type && (
              <ActorAvatar name={assignee} type={issue.assignee_type} id={issue.assignee_id} hoverCard className="h-5 w-5 text-[11px]" />
            )}
          </span>
        )}
      </button>
      <IssueActionsMenu issue={issue} ctx={ctx} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 看板
// ---------------------------------------------------------------------------

/**
 * 卡片上的描述摘要（照 Multica descriptionPreview）：去掉转义、图片、链接 / 提及的地址、强调和代码标记、
 * 行首的 # > 和列表符号，压成一行。
 */
export function descriptionPreview(md: string): string {
  return md
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, '')
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/^\s*(?:[>#]+|[-+]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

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
  /** 状态列的颜色：列底铺一层极淡的它（照 Multica）；计数和 Multica、Solo 一样是中性灰 */
  tint?: string;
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
          tint: s.color || undefined,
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

/** 折叠的空列（竖条）宽 */
const STRIP_WIDTH = 44;

/**
 * 列宽：非空列按可用宽度均分（220～300，任务页和项目详情一样），均分后不到 220 才横向滚动。
 * 滚动条常显（滑块实色，不跟全局的自动隐藏）。
 */
const COLUMN_CLASS = 'min-w-[220px] max-w-[300px] flex-1 basis-0';
const SCROLLBAR_CLASS = '[&::-webkit-scrollbar]:h-3 [&::-webkit-scrollbar-thumb]:bg-[var(--msg-scrollbar-hover)]';

/** 按钮占的那条边（32px 圆形按钮 + 离边 8px）：这一条里内容完全隐去，按钮不压在卡片上 */
const EDGE = 40;
/** 按钮那条边往里再渐隐这么宽 */
const FADE = 48;

/**
 * 横向滚动区两边的提示（看板、表格共用）：右边还有内容时右缘渐隐 + 垂直居中的 32px 圆形「›」，左边滚过一段后左缘对称出「‹」。
 * 渐隐用 mask（不是叠色块：壁纸 / 深浅色下都对，也不挡下面的按钮）：按钮所在的最外 40px 内容完全隐去、再往里 48px 渐隐，
 * 按钮落在空出来的边上、不压着卡片；按钮不透明、悬停只加深。
 * 「›」的提示写右边完全看不见的那几项（`items` 选出的元素和 `names` 一一对应，半露的不算）；点一次平滑滚一项（一列）：
 * 右边第一项没整个露出来的滚到正好露全，「‹」对称往左；`items` 一项都没有时滚到头。
 * 每次渲染、滚动、尺寸变化时都量一次；打开总是从最左边看起。`left: false` 时只管右边（表格的标题列固定在左边，左缘不渐隐）。
 */
export function useScrollEdges(
  ref: RefObject<HTMLElement | null>,
  names: string[],
  items: string,
  { left: withLeft = true }: { left?: boolean } = {},
): { style: CSSProperties | undefined; overlay: ReactNode } {
  const tv = useTranslation('teamIssueViews').t;
  const [edges, setEdges] = useState({ left: false, right: false, hidden: [] as string[] });
  const check = useRef(() => {});
  check.current = () => {
    const el = ref.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const hidden = [...el.querySelectorAll<HTMLElement>(items)]
      .map((c, i) => (c.getBoundingClientRect().left >= box.right - 1 ? names[i] : undefined))
      .filter((n): n is string => !!n);
    const next = {
      left: withLeft && el.scrollLeft > 1,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
      hidden,
    };
    setEdges((prev) =>
      prev.left === next.left && prev.right === next.right && prev.hidden.join('\n') === hidden.join('\n') ? prev : next,
    );
  };
  useLayoutEffect(() => check.current());
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollLeft = 0;
    const onChange = () => check.current();
    el.addEventListener('scroll', onChange, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onChange);
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', onChange);
      ro?.disconnect();
    };
  }, [ref]);

  const leftStops = `transparent ${EDGE}px, black ${EDGE + FADE}px`;
  const rightStops = `black calc(100% - ${EDGE + FADE}px), transparent calc(100% - ${EDGE}px)`;
  const mask =
    edges.left && edges.right
      ? `linear-gradient(to right, ${leftStops}, ${rightStops})`
      : edges.right
        ? `linear-gradient(to right, ${rightStops})`
        : edges.left
          ? `linear-gradient(to right, ${leftStops})`
          : undefined;
  const scroll = (to: 'left' | 'right') => {
    const el = ref.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    // 两边渐隐（和按钮）占掉的那一条不算露出来
    const inset = EDGE + FADE;
    const rects = [...el.querySelectorAll<HTMLElement>(items)].map((c) => c.getBoundingClientRect());
    const next =
      to === 'right'
        ? rects.find((r) => r.right > box.right - inset + 1)
        : rects.findLast((r) => r.left < box.left + inset - 1);
    const delta = !next ? null : to === 'right' ? next.right - (box.right - inset) : next.left - (box.left + inset);
    el.scrollTo?.({ left: delta === null ? (to === 'left' ? 0 : el.scrollWidth) : el.scrollLeft + delta, behavior: 'smooth' });
  };
  const button = (side: 'left' | 'right') => {
    const label =
      side === 'left'
        ? tv('group.scrollLeft')
        : edges.hidden.length
          ? tv('group.more', { count: edges.hidden.length, names: edges.hidden.join('、') })
          : tv('group.scrollRight');
    const Icon = side === 'left' ? ChevronLeft : ChevronRight;
    return (
      <button
        type="button"
        aria-label={label}
        title={label}
        data-testid={side === 'left' ? 'scroll-left' : 'board-more'}
        className={cn(
          'absolute top-1/2 z-[2] flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] shadow-sm',
          'hover:bg-[color-mix(in_srgb,var(--text-primary)_8%,var(--surface-elevated))] hover:text-[var(--text-primary)]',
          side === 'left' ? 'left-2' : 'right-2',
        )}
        onClick={() => scroll(side)}
      >
        <Icon className="h-4 w-4" aria-hidden />
      </button>
    );
  };
  return {
    style: mask ? { WebkitMaskImage: mask, maskImage: mask } : undefined,
    overlay: (
      <>
        {edges.left && button('left')}
        {edges.right && button('right')}
      </>
    ),
  };
}

/**
 * 一组 / 一列的尾巴（照 Multica ListLoadMoreFooter + InfiniteScrollSentinel）：还有没加载的就放一个哨兵，滚到它
 * （提前 100px）自动加载下一页，加载中写「加载中…」；翻过页的组到底写「没有更多了」；一页就装下的什么都不放。
 * 一页加载完哨兵还露着（列很高）时接着加载。
 */
function LoadMoreFooter({ paging, groupKey }: { paging?: GroupPaging | null; groupKey: string }) {
  const tv = useTranslation('teamIssueViews').t;
  const ref = useRef<HTMLDivElement>(null);
  const more = !!paging?.hasMore(groupKey);
  const busy = !!paging?.loading(groupKey);
  const load = useRef(() => {});
  load.current = () => paging?.loadMore(groupKey);
  useEffect(() => {
    const el = ref.current;
    if (!el || !more || busy || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([entry]) => entry?.isIntersecting && load.current(), { rootMargin: '100px' });
    io.observe(el);
    return () => io.disconnect();
  }, [more, busy]);
  if (!paging) return null;
  if (more) {
    return (
      <div ref={ref} data-testid="load-more" className="flex min-h-8 items-center justify-center gap-1.5 py-2 text-xs text-[var(--text-tertiary)]">
        {busy && (
          <>
            <Spinner className="h-3 w-3" />
            {tv('paging.loading')}
          </>
        )}
      </div>
    );
  }
  if ((paging.total(groupKey) ?? 0) > GROUP_PAGE) {
    return <div className="py-2 text-center text-xs text-[var(--text-tertiary)]">{tv('paging.noMore')}</div>;
  }
  return null;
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
  collapseEmpty = false,
  firstTask = false,
  paging,
  columnExtra,
}: {
  issues: TeamIssue[];
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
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
  /** 「显示 › 折叠空列」：没有任务的列收成一条竖条（图标 + 竖排列名 + 0），点一下或拖卡片经过时展开 */
  collapseEmpty?: boolean;
  /** 一条任务都还没有（且没筛选）：「待办」列（没有就第一列）里放「在这里新建第一条任务」，这一列不折叠 */
  firstTask?: boolean;
  /** 按组分页：列头的条数、列尾的加载更多 */
  paging?: GroupPaging | null;
  /** 状态列列头右边多放的东西（项目看板：这一列交给谁） */
  columnExtra?: (status: string) => ReactNode;
}) {
  const { t } = useTranslation('teamIssues');
  const tv = useTranslation('teamIssueViews').t;
  const [dragId, setDragId] = useState<string | null>(null);
  const [hover, setHover] = useState<{ status: string; index: number } | null>(null);
  /** 折叠时手动展开过的空列 */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const { columns, effective } = useGroups(issues, grouping, ordered);
  const firstKey = firstTask && onCreate ? (columns.find((c) => c.key === 'todo') ?? columns.find((c) => createDefaults(c)))?.key : undefined;
  const collapsed = new Set(
    collapseEmpty ? columns.filter((c) => c.key !== firstKey && !expanded.has(c.key) && !issues.some(c.has)).map((c) => c.key) : [],
  );
  const expand = (key: string) => setExpanded((s) => new Set(s).add(key));
  const boardRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(boardRef, columns.map((c) => c.name), ':scope > *');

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
    <div className="relative h-full">
      <div
        ref={boardRef}
        data-board-scroller=""
        className={cn(
          'flex h-full gap-3 overflow-x-auto p-3',
          // 任务预览打开时末尾留出面板那么宽的空位（IssuePeekHost），每一列都能滚到面板左边
          "group-data-[peek-reserve]/peek:after:w-[var(--issue-peek-reserve)] group-data-[peek-reserve]/peek:after:shrink-0 group-data-[peek-reserve]/peek:after:content-['']",
          SCROLLBAR_CLASS,
        )}
        style={edges.style}
        aria-label={t('view.board')}
      >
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
          if (collapsed.has(key)) {
            return (
              <button
                key={key}
                type="button"
                data-status={col.status}
                data-group={col.status === undefined ? key : undefined}
                data-collapsed
                aria-label={tv('group.expand', { name: col.name })}
                title={tv('group.expand', { name: col.name })}
                style={{ width: STRIP_WIDTH }}
                className="flex shrink-0 flex-col items-center gap-2 rounded-lg border border-transparent bg-[var(--surface-hover-soft)] py-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] dark:border-[var(--border-default)]"
                onClick={() => expand(key)}
                // 拖着卡片经过就展开，好放进去
                onDragOver={(e) => {
                  if (!dragId) return;
                  e.preventDefault();
                  expand(key);
                }}
              >
                <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] [writing-mode:vertical-rl]">{col.header}</span>
                <span className="text-[var(--text-tertiary)]">0</span>
              </button>
            );
          }
          return (
            <section
              key={key}
              data-status={col.status}
              data-group={col.status === undefined ? key : undefined}
              aria-label={col.name}
              // 照 Multica：中性底上铺一层极淡的状态色（浅色 4%、深色 2%），一眼分出状态又不成色块；深色下加一圈细边
              style={col.tint ? ({ '--col-tint': col.tint } as CSSProperties) : undefined}
              className={cn(
                'flex flex-col rounded-lg border border-transparent dark:border-[var(--border-default)]',
                COLUMN_CLASS,
                col.tint
                  ? 'bg-[color-mix(in_srgb,var(--col-tint)_4%,var(--surface-hover-soft))] dark:bg-[color-mix(in_srgb,var(--col-tint)_2%,var(--surface-hover-soft))]'
                  : 'bg-[var(--surface-hover-soft)]',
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
                <span className="text-[var(--text-tertiary)]">{paging?.total(key) ?? column.length}</span>
                <span className="flex-1" />
                {col.status !== undefined && columnExtra?.(col.status)}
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
              {/* 侧边预览按列上下切换（issues/peek） */}
              <div className="flex min-h-[60px] flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2" data-peek-column>
                {key === firstKey && column.length === 0 && defaults && (
                  <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-[var(--text-secondary)]">
                    <p>{tv('group.firstTask')}</p>
                    <button
                      type="button"
                      className="flex h-7 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                      onClick={() => onCreate?.(defaults)}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {t('create.button')}
                    </button>
                  </div>
                )}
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
                      failed={marks.failed?.get(issue.id)}
                      onOpenRun={marks.onOpenRun}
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
                <LoadMoreFooter paging={paging} groupKey={key} />
              </div>
            </section>
          );
        })}
      </div>
      {edges.overlay}
    </div>
  );
}

/**
 * 看板卡片（照 Multica board-card）：第一行优先级 + 编号，右边「工作中」；标题 15px 最多 3 行、超出省略（悬停看全文）；
 * 开了「描述」时一行摘要；开始 / 截止日期、子任务进度有才单独一行小字；项目（跨项目时）/ 标签 / 自定义属性一行；
 * 底栏只有一行：左边负责人头像 + 名字（占满剩下的宽度，放不下 4 个字就只留头像、名字在悬停提示里），右边更新时间（悬停看具体时间）。
 * 最近一次运行失败的：左边 2px 红边，底栏右边换成「⚠ 运行失败」标签（点它看执行记录）。
 */
function IssueCard({
  issue,
  display = DEFAULT_DISPLAY,
  showProject,
  showAssignee,
  working,
  failed,
  onOpenRun,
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
  failed?: TeamRun;
  onOpenRun?: (run: TeamRun) => void;
  selected?: boolean;
  highlight?: boolean;
  dragging: boolean;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const common = useTranslation().t;
  const catalog = useIssueCatalog();
  const card = display.card;
  const assignee = card.assignee && showAssignee && issue.assignee_type && issue.assignee_id
    ? { type: issue.assignee_type, id: issue.assignee_id, name: catalog.actorName(issue.assignee_type, issue.assignee_id) }
    : null;
  const unassigned = card.assignee && showAssignee && !assignee;
  const preview = card.description && issue.description ? descriptionPreview(issue.description) : '';
  const progress = card.childProgress && (issue.child_progress?.total ?? 0) > 0;
  const start = card.startDate && issue.start_date;
  const due = card.dueDate && issue.due_date;
  const updated = Date.parse(issue.updated_at);
  const project = card.project && showProject && issue.project_id;
  const labels = card.labels && issue.labels.length > 0;
  const ctx = useContextMenu();
  return (
    <>
    <button
      type="button"
      draggable
      onContextMenu={ctx.onContextMenu}
      data-issue-id={issue.id}
      data-selected={selected || undefined}
      data-failed={failed ? true : undefined}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', issue.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      data-issue-open
      onClick={(e) => onOpen(issue, e)}
      className={cn(
        'flex w-full flex-col gap-1.5 rounded-md border border-[var(--border-default)] p-2.5 text-left text-sm transition-colors duration-700',
        // 悬停底色用不透明的混色：--surface-hover 是半透明的，深色下盖在卡片上会透出列底和壁纸，看着像换了一张浅色卡
        selected ? SELECTED : 'bg-[var(--surface-elevated)] hover:bg-[color-mix(in_srgb,var(--text-primary)_6%,var(--surface-elevated))]',
        failed && 'border-[color-mix(in_srgb,var(--error-fg)_40%,transparent)]',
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
      <span className="line-clamp-3 break-words text-15 font-medium leading-snug" title={issue.title}>
        {issue.title}
      </span>
      {preview && <span className="truncate text-xs text-[var(--text-secondary)]">{preview}</span>}
      {(start || due || progress) && (
        <span className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-tertiary)]" data-testid="card-dates">
          {start && <DueDate value={issue.start_date} start className="shrink" />}
          {due && <DueDate value={issue.due_date} className="shrink" />}
          {progress && <ChildProgress issue={issue} />}
        </span>
      )}
      {(project || labels || (display.propertyIds?.length ?? 0) > 0) && (
        <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
          {project && <ProjectBadge id={issue.project_id} className="max-w-full" />}
          {labels && <LabelChips labels={issue.labels} max={2} />}
          <CustomProps issue={issue} display={display} />
        </span>
      )}
      <WakeupCardCue issue={issue} />
      <span className="flex min-h-5 items-center gap-2 text-xs text-[var(--text-secondary)]">
        {/*
          名字至少要 4 个字宽（min-w-[4em]）：放不下就折到第二行，被 h-5 + overflow-hidden 裁掉，只剩头像；
          名字一直在悬停提示里。右边的时间 / 运行失败只占自己那点。
        */}
        {assignee && (
          <span
            className="flex h-5 min-w-0 flex-1 flex-wrap items-center gap-x-1.5 overflow-hidden text-[var(--text-primary)]"
            title={assignee.name}
            data-testid="card-assignee"
          >
            <ActorAvatar name={assignee.name} type={assignee.type} id={assignee.id} hoverCard className="h-5 w-5 text-[11px]" />
            <span className="min-w-[4em] flex-1 basis-0 truncate leading-5">{assignee.name}</span>
          </span>
        )}
        {unassigned && (
          <span className="flex h-5 min-w-0 flex-1 flex-wrap items-center gap-x-1.5 overflow-hidden text-[var(--text-tertiary)]" title={t('card.unassigned')}>
            <span className="h-5 w-5 shrink-0 rounded-full border border-dashed border-[var(--text-tertiary)]" aria-hidden />
            <span className="min-w-[4em] flex-1 basis-0 truncate leading-5">{t('card.unassigned')}</span>
          </span>
        )}
        {!assignee && !unassigned && <span className="flex-1" />}
        <FailedRunTag run={failed} onOpen={onOpenRun} />
        {!failed && !Number.isNaN(updated) && (
          <span className="shrink-0 text-[var(--text-tertiary)]" title={t('card.updatedAgo', { time: formatAbsolute(issue.updated_at) })}>
            {formatRelative(updated, Date.now(), common)}
          </span>
        )}
      </span>
    </button>
    <IssueActionsMenu issue={issue} ctx={ctx} />
    </>
  );
}
