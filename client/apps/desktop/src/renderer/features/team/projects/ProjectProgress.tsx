import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useIssueCatalog } from '../issues/catalog';

interface ProgressPoint {
  date: string;
  scope: number;
  completed: number;
  started: number;
}

export interface ProjectProgressData {
  scope: number;
  completed: number;
  started: number;
  cancelled: number;
  history: ProgressPoint[];
  completion_date: string | null;
  assignees: { key: string; count: number }[];
  labels: { key: string; count: number }[];
}

type Distribution = 'assignee' | 'label';

export interface ProjectDistributionFilter {
  field: Distribution;
  value: string;
}

const COMPLETED_COLOR = 'bg-[var(--accent-cta-bg)]';
const STARTED_COLOR = 'bg-[var(--warning-fg)]';
const TRACK_COLOR = 'bg-[color-mix(in_srgb,var(--text-tertiary)_38%,transparent)]';

export function ProjectProgress({ data }: { data: Omit<ProjectProgressData, 'assignees' | 'labels'> }) {
  const { t, i18n } = useTranslation('teamProjects');
  const { scope, completed, started, cancelled, history, completion_date: estimate } = data;
  const pending = scope - completed - started;
  const formatter = new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const format = (day: string) => formatter.format(new Date(day));
  const summary = t('insights.summary', { completed, started, pending, cancelled });
  const maxScope = Math.max(1, ...history.map((point) => point.scope));
  const firstPoint = history[0];
  const lastPoint = history[history.length - 1];
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <div className={cn('flex h-1.5 min-w-0 flex-1 overflow-hidden rounded-full', TRACK_COLOR)} aria-hidden>
          <div className={COMPLETED_COLOR} style={{ width: `${scope ? completed / scope * 100 : 0}%` }} />
          <div className={STARTED_COLOR} style={{ width: `${scope ? started / scope * 100 : 0}%` }} />
        </div>
        <span className="sr-only">{summary}</span>
        <span className="text-xs tabular-nums text-[var(--text-secondary)]">{completed}/{scope}</span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]" aria-hidden>
        {([
          [COMPLETED_COLOR, t('insights.completed', { count: completed })],
          [STARTED_COLOR, t('insights.started', { count: started })],
          [TRACK_COLOR, t('insights.pending', { count: pending })],
        ] as const).map(([color, label]) => (
          <span key={color} className="inline-flex items-center gap-1">
            <span className={cn('size-1.5 shrink-0 rounded-full', color)} />{label}
          </span>
        ))}
        {cancelled > 0 && <span>{t('insights.cancelled', { count: cancelled })}</span>}
      </div>
      {firstPoint && lastPoint && history.length > 1 && history.some((point) => point.scope > 0) && (
        <div className="space-y-1.5 border-t border-[var(--border-default)] pt-2">
          <h3 className="text-xs text-[var(--text-secondary)]">{t('insights.weekly')}</h3>
          <ol className="flex h-14 items-end gap-0.5 border-b border-[var(--border-default)]" aria-label={t('insights.weekly')}>
            {history.map((point) => {
              const description = t('insights.weeklyPoint', {
                date: format(point.date), completed: point.completed, scope: point.scope,
              });
              return (
                <li key={point.date} className="flex h-full min-w-0 flex-1 flex-col justify-end" title={description}>
                  <span className="sr-only">{description}</span>
                  <div className={cn('flex min-h-px flex-col justify-end overflow-hidden rounded-t-sm', TRACK_COLOR)}
                    style={{ height: `${point.scope / maxScope * 100}%` }} aria-hidden>
                    {point.scope > 0 && <>
                      <div className={STARTED_COLOR} style={{ height: `${point.started / point.scope * 100}%` }} />
                      <div className={COMPLETED_COLOR} style={{ height: `${point.completed / point.scope * 100}%` }} />
                    </>}
                  </div>
                </li>
              );
            })}
          </ol>
          <div className="flex justify-between gap-1 text-xs text-[var(--text-secondary)]" aria-hidden>
            <span>{format(firstPoint.date)}</span><span>{format(lastPoint.date)}</span>
          </div>
        </div>
      )}
      {estimate && <p className="text-xs text-[var(--text-secondary)]">
        {t('insights.estimate', { date: new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(estimate)) })}
      </p>}
    </div>
  );
}

export function ProjectDistribution({ data, onFilter }: {
  data: ProjectProgressData;
  onFilter: (filter: ProjectDistributionFilter) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [field, setField] = useState<Distribution>('assignee');
  const catalog = useIssueCatalog();
  const rows = field === 'assignee' ? data.assignees : data.labels;
  return (
    <div className="space-y-1">
      <div className="flex gap-2 pb-1">
        {(['assignee', 'label'] as const).map((option) => (
          <button key={option} type="button" aria-pressed={field === option}
            className={cn('rounded-md px-2 py-1 text-xs hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
              field === option ? 'bg-[var(--surface-hover)] font-medium' : 'text-[var(--text-secondary)]')}
            onClick={() => setField(option)}>{t(`insights.${option}`)}</button>
        ))}
      </div>
      <ul className="max-h-48 overflow-y-auto">
        {rows.map(({ key, count }) => {
          const [type, id] = key.split(':', 2);
          const name = field === 'assignee'
            ? catalog.actorName(type, id) || t(key === 'none' ? 'insights.unassigned' : 'insights.unknownAssignee')
            : catalog.labels.find((label) => label.id === key)?.name
              || t(key === 'none' ? 'insights.unlabeled' : 'insights.unknownLabel');
          return (
            <li key={key}>
              <button type="button" title={name} className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                onClick={() => onFilter({ field, value: key })}>
                <span className="truncate">{name}</span>{' '}
                <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">{count}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
