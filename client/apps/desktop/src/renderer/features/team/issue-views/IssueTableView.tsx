/**
 * 表格视图（照 Multica table-view）：列可选、表头点按排序、行首勾选、状态 / 优先级 / 负责人列内直接改。
 */
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { PriorityIcon, StatusIcon } from '../issues/icons';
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
import type { ActorType, TeamIssue } from '../issues/types';
import { ChildProgress, PropertyValue } from './display';
import { sortForColumn, type TableColumn, type ViewConfig } from './viewConfig';

export type IssueEdit = (
  issue: TeamIssue,
  patch: Record<string, unknown>,
  handoff?: HandoffChoice,
) => void;

const WIDTH: Partial<Record<string, string>> = {
  title: 'min-w-[280px]',
  identifier: 'w-24',
  status: 'w-40',
  priority: 'w-32',
  assignee: 'w-44',
  labels: 'w-52',
  project: 'w-40',
  child_progress: 'w-28',
  creator: 'w-36',
};

export function useColumnLabel(): (col: TableColumn) => string {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  return (col) =>
    col.startsWith('property:')
      ? (catalog.properties.find((p) => p.id === col.slice('property:'.length))?.name ?? col)
      : t(`column.${col}`);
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
  // 已归档 / 删掉的属性列不显示
  const columns = config.columns.filter(
    (c) => !c.startsWith('property:') || props.has(c.slice('property:'.length)),
  );
  const allOn = issues.length > 0 && issues.every((i) => selected.has(i.id));

  const cell = (issue: TeamIssue, col: TableColumn) => {
    switch (col) {
      case 'title':
        return (
          <button
            type="button"
            className="w-full truncate text-left hover:underline"
            onClick={() => onOpen(issue)}
          >
            {issue.title}
          </button>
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
        return <LabelChips labels={issue.labels} />;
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
    <div className="h-full overflow-auto">
      <table className="w-full border-collapse text-sm" aria-label={t('mode.table')}>
        <thead className="sticky top-0 z-[1] bg-[var(--surface)]">
          <tr className="border-b border-[var(--border-default)] text-left text-xs text-[var(--text-secondary)]">
            <th className="w-8 px-2">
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
              return (
                <th
                  key={col}
                  className={cn('whitespace-nowrap px-2 py-1.5 font-medium', WIDTH[col] ?? 'w-36')}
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
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {issues.map((issue) => (
            <tr
              key={issue.id}
              data-issue-id={issue.id}
              className={cn(
                'h-9 border-b border-[var(--border-default)] hover:bg-[var(--surface-hover)]',
                selected.has(issue.id) && 'bg-[var(--surface-hover-soft)]',
              )}
            >
              <td className="px-2">
                <input
                  type="checkbox"
                  aria-label={t('selectIssue', { id: issue.identifier })}
                  checked={selected.has(issue.id)}
                  onChange={(e) => onSelect([issue.id], e.target.checked)}
                />
              </td>
              {columns.map((col) => (
                <td key={col} className={cn('max-w-0 px-2', WIDTH[col] ?? 'w-36')}>
                  <div className="flex min-w-0 items-center">{cell(issue, col)}</div>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
