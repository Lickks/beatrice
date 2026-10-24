/**
 * 任务筛选的补充（照 Multica issues-header / filter-chips-bar）：自定义属性筛选、日期筛选、「有数字员工在工作」快捷开关，
 * 以及把生效的筛选逐维显示成 chip、可单独清除的筛选条。
 */
import { Bot, CalendarRange, Check, SlidersHorizontal, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { useStatusLabel } from '../issues/pickers';
import type { TeamProperty } from '../issues/types';
import { propertyText } from './display';
import {
  activeDimensions,
  clearDimension,
  toggleIn,
  type DateFilter,
  type FilterDimension,
  type ViewFilters,
} from './viewConfig';

export const NO_VALUE = '__none__';

function chipClass(on: boolean) {
  return cn(
    'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs',
    on
      ? 'border-[var(--border-default)] bg-[var(--surface-chip)]'
      : 'border-dashed border-[var(--border-default)] text-[var(--text-secondary)]',
  );
}

function Row({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={on}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-[var(--surface-hover)]"
      onClick={onClick}
    >
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {on && <Check className="h-3.5 w-3.5 shrink-0" />}
    </button>
  );
}

/** 一个属性能选的值（文本类另有输入框）。 */
function propertyChoices(
  p: TeamProperty,
  members: { user_id: string; display_name: string; username: string }[],
) {
  if (p.type === 'select' || p.type === 'multi_select')
    return (p.config.options ?? []).map((o) => ({ value: o.id, label: o.name }));
  if (p.type === 'checkbox') return [{ value: 'true', label: '✓' }];
  if (p.type === 'actor' || p.type === 'multi_actor')
    return members.map((m) => ({
      value: `member:${m.user_id}`,
      label: m.display_name || m.username,
    }));
  return [];
}

export function PropertyFilterMenu({
  value,
  onChange,
}: {
  value: ViewFilters['property'];
  onChange: (v: Record<string, string[]>) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const current = value ?? {};
  const count = Object.values(current).filter((v) => v.length).length;
  if (catalog.properties.length === 0) return null;
  const toggle = (pid: string, v: string) =>
    onChange({ ...current, [pid]: toggleIn(current[pid], v) });
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={t('filter.property')}>
          <span className={chipClass(count > 0)}>
            <SlidersHorizontal className="h-3 w-3" />
            {t('filter.property')}
            {count > 0 && <span className="text-[var(--text-tertiary)]">· {count}</span>}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="z-[10001] max-h-96 w-72 overflow-auto p-1"
        role="menu"
        aria-label={t('filter.property')}
      >
        {catalog.properties.map((p) => {
          const sel = current[p.id] ?? [];
          const choices = propertyChoices(p, catalog.members);
          const freeText = choices.length === 0;
          return (
            <div key={p.id} className="pb-1">
              <div className="px-2 pb-0.5 pt-1.5 text-xs text-[var(--text-tertiary)]">{p.name}</div>
              {choices.map((c) => (
                <Row key={c.value} on={sel.includes(c.value)} onClick={() => toggle(p.id, c.value)}>
                  {c.label}
                </Row>
              ))}
              {freeText &&
                sel
                  .filter((v) => v !== NO_VALUE)
                  .map((v) => (
                    <Row key={v} on onClick={() => toggle(p.id, v)}>
                      {v}
                    </Row>
                  ))}
              {freeText && (
                <input
                  aria-label={t('filter.propertyValue', { name: p.name })}
                  placeholder={t('filter.propertyValuePlaceholder')}
                  type={p.type === 'number' ? 'number' : p.type === 'date' ? 'date' : 'text'}
                  className="mx-2 my-0.5 h-7 w-[calc(100%-16px)] rounded-md border border-[var(--border-default)] bg-transparent px-2 text-sm outline-none"
                  value={drafts[p.id] ?? ''}
                  onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    const v = (drafts[p.id] ?? '').trim();
                    if (e.key === 'Enter' && v) {
                      if (!sel.includes(v)) toggle(p.id, v);
                      setDrafts((d) => ({ ...d, [p.id]: '' }));
                    }
                  }}
                />
              )}
              <Row on={sel.includes(NO_VALUE)} onClick={() => toggle(p.id, NO_VALUE)}>
                <span className="text-[var(--text-tertiary)]">{t('filter.noValue')}</span>
              </Row>
            </div>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

export function DateFilterMenu({
  value,
  onChange,
}: {
  value: DateFilter | null | undefined;
  onChange: (v: DateFilter | null) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const on = !!(value?.from || value?.to);
  const cur: DateFilter = value ?? { field: 'created' };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={t('filter.date')}>
          <span className={chipClass(on)}>
            <CalendarRange className="h-3 w-3" />
            {t('filter.date')}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="z-[10001] flex w-64 flex-col gap-2 p-3"
        aria-label={t('filter.date')}
      >
        <div role="radiogroup" className="flex gap-1">
          {(['created', 'updated'] as const).map((f) => (
            <button
              key={f}
              type="button"
              role="radio"
              aria-checked={cur.field === f}
              className={cn(
                'h-7 flex-1 rounded-md text-xs',
                cur.field === f
                  ? 'bg-[var(--surface-chip)] font-medium'
                  : 'hover:bg-[var(--surface-hover)]',
              )}
              onClick={() => onChange({ ...cur, field: f })}
            >
              {t(`filter.dateField.${f}`)}
            </button>
          ))}
        </div>
        {(['from', 'to'] as const).map((k) => (
          <label key={k} className="flex items-center gap-2 text-xs">
            <span className="w-8 text-[var(--text-tertiary)]">{t(`filter.${k}`)}</span>
            <input
              type="date"
              aria-label={t(`filter.${k}`)}
              className="h-7 flex-1 rounded-md border border-[var(--border-default)] bg-transparent px-1.5 text-sm"
              value={cur[k] ?? ''}
              onChange={(e) => onChange({ ...cur, [k]: e.target.value || undefined })}
            />
          </label>
        ))}
        {on && (
          <button
            type="button"
            className="self-end text-xs text-[var(--text-secondary)] hover:underline"
            onClick={() => onChange(null)}
          >
            {t('filter.clear')}
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function WorkingToggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  const { t } = useTranslation('teamIssueViews');
  return (
    <button type="button" aria-pressed={on} onClick={() => onChange(!on)}>
      <span className={chipClass(on)}>
        <Bot className="h-3 w-3" />
        {t('filter.working')}
      </span>
    </button>
  );
}

/** 生效的筛选一维一个 chip（「状态：待办、进行中 ×」），点 × 单独清掉那一维。 */
export function FilterChipsBar({
  filters,
  onChange,
  working,
  onWorking,
}: {
  filters: ViewFilters;
  onChange: (f: ViewFilters) => void;
  working: boolean;
  onWorking: (v: boolean) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const ti = useTranslation('teamIssues').t;
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const dims = activeDimensions(filters);
  if (!dims.length && !working) return null;

  const actor = (v: string) => {
    if (v === 'none') return ti('assignee.none');
    const [type, ...rest] = v.split(':');
    return catalog.actorName(type, rest.join(':')) || v;
  };
  const describe = (dim: FilterDimension): [string, string] => {
    if (dim.startsWith('property:')) {
      const prop = catalog.properties.find((p) => p.id === dim.slice('property:'.length));
      const values = filters.property?.[dim.slice('property:'.length)] ?? [];
      const text = values.map((v) =>
        v === NO_VALUE
          ? t('filter.noValue')
          : prop
            ? propertyText(prop, v, catalog.actorName) || v
            : v,
      );
      return [prop?.name ?? dim, text.join(', ')];
    }
    switch (dim) {
      case 'status':
        return [
          ti('field.status'),
          (filters.status ?? []).map((k) => statusLabel(catalog.status(k), k)).join(', '),
        ];
      case 'priority':
        return [
          ti('field.priority'),
          (filters.priority ?? []).map((p) => ti(`priority.${p}`)).join(', '),
        ];
      case 'assignee':
        return [ti('field.assignee'), (filters.assignee ?? []).map(actor).join(', ')];
      case 'creator':
        return [ti('field.creator'), (filters.creator ?? []).map(actor).join(', ')];
      case 'project':
        return [
          ti('field.project'),
          (filters.project ?? [])
            .map((p) =>
              p === 'none'
                ? ti('project.none')
                : (catalog.projects.find((x) => x.id === p)?.title ?? p),
            )
            .join(', '),
        ];
      case 'label':
        return [
          ti('field.labels'),
          (filters.label ?? [])
            .map((l) => catalog.labels.find((x) => x.id === l)?.name ?? l)
            .join(', '),
        ];
      default: {
        const d = filters.date;
        return [
          t(`filter.dateField.${d?.field ?? 'created'}`),
          `${d?.from ?? '…'} → ${d?.to ?? '…'}`,
        ];
      }
    }
  };

  const chip = (key: string, label: string, text: string, clear: () => void) => (
    <span
      key={key}
      data-filter-chip={key}
      className="inline-flex h-6 max-w-80 items-center gap-1 rounded-full bg-[var(--surface-chip)] pl-2 pr-1 text-xs"
    >
      <span className="shrink-0 text-[var(--text-tertiary)]">{label}</span>
      {text && <span className="truncate">{text}</span>}
      <button
        type="button"
        aria-label={t('filter.clearOne', { name: label })}
        className="rounded-full p-0.5 hover:bg-[var(--surface-hover)]"
        onClick={clear}
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-default)] px-4 py-1.5"
      aria-label={t('filter.active')}
    >
      {dims.map((dim) => {
        const [label, text] = describe(dim);
        return chip(dim, label, text, () => onChange(clearDimension(filters, dim)));
      })}
      {working && chip('working', t('filter.working'), '', () => onWorking(false))}
    </div>
  );
}
