/**
 * 「显示」菜单（照 Multica issues-header 的 display 面板 + hidden-columns-panel）：
 * 显示子任务、卡片属性（看板 / 列表 / 泳道）、隐藏的状态列、表格列、泳道分组。
 */
import { SlidersVertical } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import { useStatusLabel } from '../issues/pickers';
import type { TeamStatus } from '../issues/types';
import { useColumnLabel } from './IssueTableView';
import {
  CARD_PROPS,
  SWIMLANE_GROUPINGS,
  SYSTEM_COLUMNS,
  toggleIn,
  type TableColumn,
  type ViewConfig,
} from './viewConfig';

function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-[var(--surface-hover)]">
      <input type="checkbox" checked={checked} onChange={onChange} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">{children}</span>
    </label>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pb-1">
      <div className="px-2 pb-0.5 pt-1.5 text-xs text-[var(--text-tertiary)]">{title}</div>
      {children}
    </div>
  );
}

export function DisplayMenu({
  config,
  onConfig,
  columns,
}: {
  config: ViewConfig;
  onConfig: (patch: Partial<ViewConfig>) => void;
  /** 看板 / 列表的状态列（隐藏列设置用） */
  columns: TeamStatus[];
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const columnLabel = useColumnLabel();
  const cards = config.mode === 'board' || config.mode === 'list' || config.mode === 'swimlane';
  const allColumns: TableColumn[] = [
    ...SYSTEM_COLUMNS,
    ...catalog.properties.map((p) => `property:${p.id}` as TableColumn),
  ];

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]"
        >
          <SlidersVertical className="h-3.5 w-3.5" />
          {t('display.label')}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="z-[10001] max-h-[70vh] w-72 overflow-auto p-1"
        aria-label={t('display.label')}
      >
        {config.mode === 'swimlane' && (
          <Section title={t('display.swimlane')}>
            <div
              role="radiogroup"
              aria-label={t('display.swimlane')}
              className="flex gap-1 px-2 py-1"
            >
              {SWIMLANE_GROUPINGS.map((g) => (
                <button
                  key={g}
                  type="button"
                  role="radio"
                  aria-checked={config.swimlane === g}
                  className={cn(
                    'h-7 flex-1 rounded-md text-xs',
                    config.swimlane === g
                      ? 'bg-[var(--surface-chip)] font-medium'
                      : 'hover:bg-[var(--surface-hover)]',
                  )}
                  onClick={() => onConfig({ swimlane: g })}
                >
                  {t(`swimlane.by.${g}`)}
                </button>
              ))}
            </div>
          </Section>
        )}
        <Check
          checked={config.show_sub_issues}
          onChange={() => onConfig({ show_sub_issues: !config.show_sub_issues })}
        >
          {t('display.showSubIssues')}
        </Check>
        {config.mode === 'table' && (
          <Section title={t('display.columns')}>
            {allColumns.map((col) => (
              <Check
                key={col}
                checked={config.columns.includes(col)}
                onChange={() =>
                  col !== 'title' && onConfig({ columns: toggleIn(config.columns, col) })
                }
              >
                {columnLabel(col)}
              </Check>
            ))}
          </Section>
        )}
        {cards && (
          <Section title={t('display.cardProperties')}>
            {CARD_PROPS.filter(
              (k) => config.mode === 'board' || config.mode === 'swimlane' || k !== 'description',
            ).map((k) => (
              <Check
                key={k}
                checked={config.card[k]}
                onChange={() => onConfig({ card: { ...config.card, [k]: !config.card[k] } })}
              >
                {t(`card.${k}`)}
              </Check>
            ))}
            {catalog.properties.map((p) => (
              <Check
                key={p.id}
                checked={config.card_property_ids.includes(p.id)}
                onChange={() =>
                  onConfig({ card_property_ids: toggleIn(config.card_property_ids, p.id) })
                }
              >
                {p.name}
              </Check>
            ))}
          </Section>
        )}
        {cards && (
          <Section title={t('display.hiddenColumns')}>
            {columns.map((s) => (
              <Check
                key={s.key}
                checked={!config.hidden_statuses.includes(s.key)}
                onChange={() =>
                  onConfig({ hidden_statuses: toggleIn(config.hidden_statuses, s.key) })
                }
              >
                <StatusIcon status={s} />
                {statusLabel(s)}
              </Check>
            ))}
          </Section>
        )}
      </PopoverContent>
    </Popover>
  );
}
