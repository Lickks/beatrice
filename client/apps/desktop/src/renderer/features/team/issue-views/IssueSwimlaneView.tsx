/**
 * 泳道视图（照 Multica swimlane-view）：按负责人 / 项目 / 父任务分成横向泳道，每条泳道里是按状态分列的看板，
 * 能拖卡片改状态。「无 X」的泳道固定在最后；泳道可折叠。
 */
import { ChevronDown, ChevronRight, FolderKanban } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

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

export function buildLanes(issues: TeamIssue[], by: SwimlaneGrouping): Lane[] {
  const lanes = new Map<string, TeamIssue[]>();
  for (const issue of issues) {
    const key = laneKey(issue, by);
    lanes.set(key, [...(lanes.get(key) ?? []), issue]);
  }
  const out = [...lanes.entries()]
    .filter(([k]) => k !== 'none')
    .map(([key, list]) => ({ key, issues: list }));
  if (lanes.has('none')) out.push({ key: 'none', issues: lanes.get('none') ?? [] });
  return out;
}

export function IssueSwimlaneView({
  issues,
  allIssues,
  by,
  onOpen,
  onMove,
  ordered,
  display,
}: {
  issues: TeamIssue[];
  /** 找父任务标题用（父任务本身可能被隐藏列过滤掉） */
  allIssues: TeamIssue[];
  by: SwimlaneGrouping;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  onMove: (issue: TeamIssue, status: string, position: number | undefined) => void;
  ordered?: TeamStatus[];
  display?: CardDisplay;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const lanes = buildLanes(issues, by);

  const title = (key: string) => {
    if (key === 'none')
      return <span className="text-[var(--text-tertiary)]">{t(`swimlane.none.${by}`)}</span>;
    if (by === 'assignee') {
      const [type, ...rest] = key.split(':');
      const name = catalog.actorName(type, rest.join(':'));
      return (
        <>
          <ActorAvatar name={name} type={type} />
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
    <div className="flex flex-col gap-2 p-3" aria-label={t('mode.swimlane')}>
      {lanes.map((lane) => {
        const isCollapsed = collapsed.has(lane.key);
        return (
          <section
            key={lane.key}
            data-lane={lane.key}
            className="rounded-lg border border-[var(--border-default)]"
          >
            <button
              type="button"
              aria-expanded={!isCollapsed}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium"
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
          </section>
        );
      })}
    </div>
  );
}
