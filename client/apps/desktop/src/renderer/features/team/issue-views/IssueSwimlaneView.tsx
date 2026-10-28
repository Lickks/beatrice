/**
 * 泳道视图（照 Multica swimlane-view）：按负责人 / 项目 / 父任务分成横向泳道，每条泳道里是按状态分列的看板，
 * 能拖卡片改状态。「无 X」的泳道固定在最后；泳道可折叠；整条泳道抓标题行拖动改顺序（顺序存在视图配置的 swimlane_order）。
 */
import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronDown, ChevronRight, FolderKanban, GripVertical } from 'lucide-react';
import { useState, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { IssueBoardView } from '../issues/IssueViews';
import { ActorAvatar } from '../issues/pickers';
import type { TeamIssue, TeamStatus } from '../issues/types';
import type { CardDisplay } from '../issues/IssueViews';
import type { SwimlaneGrouping } from './viewConfig';

interface Lane {
  key: string;
  issues: TeamIssue[];
}

/** 分泳道；`none` 是「无负责人 / 无项目 / 无父任务」，排最后。 */
export function laneKey(issue: TeamIssue, by: SwimlaneGrouping): string {
  if (by === 'assignee')
    return issue.assignee_type && issue.assignee_id
      ? `${issue.assignee_type}:${issue.assignee_id}`
      : 'none';
  if (by === 'project') return issue.project_id ?? 'none';
  return issue.parent_id ?? 'none';
}

/** `order` 里有的泳道按它排，没有的（新出现的）接在后面保持原顺序 */
export function buildLanes(issues: TeamIssue[], by: SwimlaneGrouping, order: string[] = []): Lane[] {
  const lanes = new Map<string, TeamIssue[]>();
  for (const issue of issues) {
    const key = laneKey(issue, by);
    lanes.set(key, [...(lanes.get(key) ?? []), issue]);
  }
  const out = [...lanes.entries()]
    .filter(([k]) => k !== 'none')
    .map(([key, list]) => ({ key, issues: list }));
  if (order.length) {
    const at = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
    out.sort((a, b) => at(a.key) - at(b.key));
  }
  if (lanes.has('none')) out.push({ key: 'none', issues: lanes.get('none') ?? [] });
  return out;
}

/**
 * 拖完后要存的顺序（照 Multica handleDragEnd）：只重排当前看得见的泳道，被筛掉的泳道在存的顺序里原位不动，
 * 存的顺序里还没有的看得见的泳道接在最后。拖的不是能拖的泳道时返回 null。
 */
export function mergeLaneOrder(visible: string[], stored: string[], from: string, to: string): string[] | null {
  const a = visible.indexOf(from);
  const b = visible.indexOf(to);
  if (a < 0 || b < 0 || a === b) return null;
  const next = arrayMove(visible, a, b);
  const seen = new Set(visible);
  let cursor = 0;
  const merged = stored.map((k) => (seen.has(k) ? next[cursor++] : k));
  return [...merged, ...next.slice(cursor)];
}

export function IssueSwimlaneView({
  issues,
  allIssues,
  by,
  onOpen,
  onMove,
  ordered,
  display,
  order,
  onReorder,
}: {
  issues: TeamIssue[];
  /** 找父任务标题用（父任务本身可能被隐藏列过滤掉） */
  allIssues: TeamIssue[];
  by: SwimlaneGrouping;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  onMove: (issue: TeamIssue, status: string, position: number | undefined) => void;
  ordered?: TeamStatus[];
  display?: CardDisplay;
  /** 这个分组方式下存的泳道顺序 */
  order?: string[];
  onReorder?: (order: string[]) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const lanes = buildLanes(issues, by, order);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const movable = lanes.filter((l) => l.key !== 'none').map((l) => l.key);

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const next = mergeLaneOrder(movable, order ?? [], String(active.id), String(over.id));
    if (next) onReorder?.(next);
  };

  const title = (key: string) => {
    if (key === 'none')
      return <span className="text-[var(--text-tertiary)]">{t(`swimlane.none.${by}`)}</span>;
    if (by === 'assignee') {
      const [type, ...rest] = key.split(':');
      const name = catalog.actorName(type, rest.join(':'));
      return (
        <>
          <ActorAvatar name={name} type={type} id={rest.join(':')} hoverCard />
          {name || key}
        </>
      );
    }
    if (by === 'project') {
      return (
        <>
          <FolderKanban className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
          {catalog.projects.find((p) => p.id === key)?.title ?? key}
        </>
      );
    }
    const parent = allIssues.find((i) => i.id === key);
    return parent ? `${parent.identifier} ${parent.title}` : t('swimlane.parentUnknown');
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={movable} strategy={verticalListSortingStrategy}>
        <div className="flex flex-col gap-2 p-3" aria-label={t('mode.swimlane')}>
          {lanes.map((lane) => {
            const isCollapsed = collapsed.has(lane.key);
            return (
              <SortableLane key={lane.key} id={lane.key} pinned={lane.key === 'none'}>
                {(handle) => (
                  <>
                    <div className="flex w-full items-center gap-1 pl-1 pr-3" {...handle}>
                      {lane.key !== 'none' && (
                        <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--text-tertiary)]" aria-hidden />
                      )}
                      <button
                        type="button"
                        aria-expanded={!isCollapsed}
                        className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-1 text-left text-sm font-medium"
                        onClick={() =>
                          setCollapsed((s) => {
                            const next = new Set(s);
                            if (next.has(lane.key)) next.delete(lane.key);
                            else next.add(lane.key);
                            return next;
                          })
                        }
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        )}
                        {title(lane.key)}
                        <span className="text-xs font-normal text-[var(--text-tertiary)]">
                          {lane.issues.length}
                        </span>
                      </button>
                    </div>
                    {!isCollapsed && (
                      <IssueBoardView
                        issues={lane.issues}
                        onOpen={onOpen}
                        onMove={onMove}
                        reorderable={false}
                        ordered={ordered}
                        display={display}
                      />
                    )}
                  </>
                )}
              </SortableLane>
            );
          })}
        </div>
      </SortableContext>
    </DndContext>
  );
}

/** 一条泳道：抓标题行拖动（点一下仍是折叠 / 展开，拖满 5px 才算拖）；「无 X」泳道固定在最后不能拖 */
function SortableLane({
  id,
  pinned,
  children,
}: {
  id: string;
  pinned: boolean;
  children: (handle: HTMLAttributes<HTMLElement>) => ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: pinned });
  return (
    <section
      ref={setNodeRef}
      data-lane={id}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn('rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)]', isDragging && 'relative z-10 opacity-60 shadow-md')}
    >
      {children(pinned ? {} : (listeners ?? {}))}
    </section>
  );
}
