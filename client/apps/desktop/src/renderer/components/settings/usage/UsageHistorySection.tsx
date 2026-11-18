import { NodeUsageScope } from './NodeUsageScope';
import { SettingsPageHeader } from '../SettingsPageHeader';
import { ErrorNotice } from '@/components/ui/error-notice';
/**
 * UsageHistorySection — 设置 → 用量历史 (issue #2785)。
 *
 * 职责边界 (维护者裁决): Billing 管 Cindy AI 的账单与账户信息; 本页只统计
 * **Cindy App 内产生的 token 消耗**, 不出现金额、账户额度、预算或限额窗口,
 * 也不纳入外部 Claude Code / Codex CLI / 网页版的用量 (那是 #2618)。
 *
 * Beatrice: 数据来自 控制面跨节点汇总的个人历史 (useAwbUsageHistory), 迁移前后的用量一起显示, 所以没有上游的设备选择器。「最耗 token 的任务」只覆盖 Server 明细保留的近 30 天。
 *
 * 两个窗口不同, 标题里分别写明:
 *   - 热力图走完整 days[]，按卡片实际宽度显示至少 20 周；连续活跃天数也走同一份历史
 *   - 按模型 / 按 agent 走按筛选范围重聚合的 models[] 与 modelDaily
 *   - 每日柱图固定展示近 30 天, 与筛选范围无关
 *
 * 首页的 HomeUsageDashboard 是金额口径的姊妹实现, 本页不复用它的外壳组件
 * (见 UsageTokenBars 的注释), 但共享同一条聚合链路。配色仅在用量历史页内统一。
 */

import './usageCharts.css';

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as Select from '@radix-ui/react-select';
import { Check, ChevronDown, RefreshCw } from 'lucide-react';

import { Spinner } from '@/components/ui/spinner';
import { DateField } from '@/components/ui/date-picker';
import { useAwbUsageHistory, useAwbUsageTaskRanking } from '@/hooks/useAwbUsageHistory';
import { UsageHeatmap } from '@/components/new-chat/UsageHeatmap';
import { usageModelKey } from '@/components/new-chat/usagePalette';
import { UsageStatRow } from './UsageStatRow';
import { UsageTokenBars } from './UsageTokenBars';
import { UsageAgentTable, UsageModelTable } from './UsageBreakdownTables';
import { UsageTaskTable } from './UsageTaskTable';
import {
  buildAgentRows,
  buildModelRows,
  buildSummary,
  chartUsageHistoryPayload,
  filterUsageHistoryPayload,
  isUsageHistorySingleDay,
  isUsageHistoryEmpty,
  usageRangeDay,
  usageTaskRangeBounds,
  type UsageHistoryRange,
} from './usageHistoryStats';

/** 与 useUsageHistory 的拉取窗口一致 (20 周)。 */
const HEATMAP_WINDOW_DAYS = 140;

function Card({
  title,
  subtitle,
  refreshing,
  children,
}: {
  title: string;
  subtitle?: string;
  refreshing?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="mb-3.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-14 font-medium text-[var(--text-primary)]">{title}</span>
        {subtitle ? <span className="text-12 text-[var(--text-tertiary)]">{subtitle}</span> : null}
        {refreshing ? (
          <span className="ml-auto inline-flex items-center gap-1 text-11 font-normal leading-none text-[var(--text-tertiary)]">
            <Spinner icon={RefreshCw} size={10} className="opacity-70" />
            {t('usageDashboard.updating')}
          </span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function UsageHistorySection(): React.JSX.Element {
  return <NodeUsageScope>{scopeControl => <PersonalUsageHistorySection scopeControl={scopeControl} />}</NodeUsageScope>;
}

function PersonalUsageHistorySection({ scopeControl }: { scopeControl: React.ReactNode }): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const { history, refreshing, partial, retry } = useAwbUsageHistory();
  const [range, setRange] = useState<UsageHistoryRange>('30d');
  const [heatmapWeeks, setHeatmapWeeks] = useState(20);

  // The Today option is an exact-day range too: use the payload's main-side
  // date anchor so both dropdown and chart entry points show the same selection.
  const selectedDay = usageRangeDay(range, history?.todayKey);
  const rangeLabel = useMemo(() => {
    if (selectedDay) {
      return new Intl.DateTimeFormat(i18n.language, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(new Date(`${selectedDay}T12:00:00`));
    }
    return t(`usageHistory.range.${range}`);
  }, [i18n.language, range, selectedDay, t]);
  const todayLabel = selectedDay
    ? t('usageHistory.stats.todayTokensInRange', { range: rangeLabel })
    : t('usageHistory.stats.todayTokens');
  const hideToday = isUsageHistorySingleDay(range);

  const filteredHistory = useMemo(
    () => filterUsageHistoryPayload(history, range),
    [history, range],
  );
  const chartHistory = useMemo(() => chartUsageHistoryPayload(history), [history]);
  const summary = useMemo(() => buildSummary(filteredHistory), [filteredHistory]);
  const modelRows = useMemo(() => buildModelRows(filteredHistory), [filteredHistory]);
  const agentRows = useMemo(() => buildAgentRows(filteredHistory), [filteredHistory]);
  // 完整历史按 token 排序建立所有模型的配色，不截断前五名，也不随日期筛选重排。
  // 表格与柱图共用此顺序；history.models 的金额排序不适用于这里。
  const colorOrder = useMemo(
    () => buildModelRows(history).map((m) => usageModelKey(m.agentKind, m.model)),
    [history],
  );

  const loading = history === null && refreshing;
  const loadFailed = history === null && !refreshing;
  const empty = history !== null && isUsageHistoryEmpty(history);
  const bounds = history && !empty ? usageTaskRangeBounds(range, history.todayKey) : null;
  const ranking = useAwbUsageTaskRanking(bounds?.start, bounds?.end);

  const handleRangeChange = (value: string): void => {
    setRange(value as UsageHistoryRange);
  };

  const handleDayClick = (day: string): void => {
    setRange(`day:${day}` as UsageHistoryRange);
  };

  return (
    <div className="usage-history-charts pb-2">
      <div className="mb-[14px]"><SettingsPageHeader title={t('settings.tabs.usage')}>{scopeControl}</SettingsPageHeader></div>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <span className="text-13 font-medium text-[var(--text-secondary)]">
          {t('usageHistory.range.label')}
        </span>
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
        <Select.Root value={range} onValueChange={handleRangeChange}>
          <Select.Trigger
            aria-label={t('usageHistory.range.ariaLabel')}
            className="flex h-9 w-[190px] items-center justify-between gap-2 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13 text-[var(--text-primary)] outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)]"
          >
            <Select.Value />
            <Select.Icon asChild>
              <ChevronDown size={15} className="shrink-0 text-[var(--text-tertiary)]" />
            </Select.Icon>
          </Select.Trigger>
          <Select.Portal>
            <Select.Content
              position="popper"
              side="bottom"
              align="end"
              sideOffset={4}
              className="z-[10010] w-[var(--radix-select-trigger-width)] overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1"
            >
              <Select.Viewport>
                {(['all', '30d', '7d', 'today'] as const).map((option) => (
                  <Select.Item
                    key={option}
                    value={option}
                    className="flex w-full cursor-pointer select-none items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-13 text-[var(--text-primary)] outline-none data-[highlighted]:bg-[var(--surface-hover)] data-[state=checked]:bg-[var(--settings-menu-bg-selected)] data-[state=checked]:font-medium data-[state=checked]:text-[var(--settings-menu-text-selected)]"
                  >
                    <Select.ItemText>{t(`usageHistory.range.${option}`)}</Select.ItemText>
                    <Select.ItemIndicator>
                      <Check size={14} strokeWidth={2.25} />
                    </Select.ItemIndicator>
                  </Select.Item>
                ))}
                {range.startsWith('day:') && selectedDay ? (
                  <Select.Item
                    value={range}
                    className="flex w-full cursor-pointer select-none items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-13 text-[var(--text-primary)] outline-none data-[highlighted]:bg-[var(--surface-hover)] data-[state=checked]:bg-[var(--settings-menu-bg-selected)] data-[state=checked]:font-medium data-[state=checked]:text-[var(--settings-menu-text-selected)]"
                  >
                    <Select.ItemText>{rangeLabel}</Select.ItemText>
                    <Select.ItemIndicator>
                      <Check size={14} strokeWidth={2.25} />
                    </Select.ItemIndicator>
                  </Select.Item>
                ) : null}
              </Select.Viewport>
            </Select.Content>
          </Select.Portal>
        </Select.Root>
        <div className="flex min-w-0 items-center gap-2 text-13 text-[var(--text-secondary-mid)]">
          <span>{t('usageHistory.range.date')}</span>
          <DateField
            ariaLabel={t('usageHistory.range.date')}
            className="w-[180px] max-w-full"
            value={selectedDay}
            max={history?.todayKey}
            disabled={!history?.todayKey}
            onChange={(day) => {
              if (!history?.todayKey) return;
              if (day) handleDayClick(day);
              else setRange('30d');
            }}
          />
        </div>
        </div>
      </div>

      {partial && history ? (
        <ErrorNotice role="status" className="mb-3.5" message={t('usageHistory.partial')}
          actions={<button type="button" disabled={refreshing} onClick={retry}
            className="text-13 underline">{t('usageHistory.retry')}</button>} />
      ) : null}
      {loading ? (
        <div
          className="flex min-h-[176px] items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-tertiary)]"
          role="status"
          aria-label={t('usageDashboard.updating')}
        >
          <Spinner size={20} />
        </div>
      ) : loadFailed ? (
        <ErrorNotice role="alert" message={t('usageHistory.loadFailed')}
          actions={<button type="button" disabled={refreshing} onClick={retry}
            className="text-13 underline">{t('usageHistory.retry')}</button>} />
      ) : empty ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-8 text-center text-13 text-[var(--text-tertiary)]">
          {t('usageHistory.empty')}
        </div>
      ) : (
        <>
          <Card title={t('usageHistory.summary.title')} refreshing={refreshing}>
            <UsageStatRow
              summary={summary}
              rangeLabel={rangeLabel}
              todayLabel={todayLabel}
              hideToday={hideToday}
            />
          </Card>

          <Card
            title={t('usageHistory.heatmap.title')}
            subtitle={t('usageHistory.heatmap.subtitle', { count: heatmapWeeks })}
          >
            <UsageHeatmap
              days={chartHistory?.days ?? []}
              todayKey={chartHistory?.todayKey ?? ''}
              windowDays={HEATMAP_WINDOW_DAYS}
              metric="tokens"
              selectedDay={selectedDay}
              onDayClick={handleDayClick}
              onVisibleWeeksChange={setHeatmapWeeks}
            />
          </Card>

          <Card title={t('usageHistory.daily.title')} subtitle={t('usageHistory.daily.subtitle')}>
            <UsageTokenBars
              modelDaily={chartHistory?.modelDaily ?? []}
              colorOrder={colorOrder}
              todayKey={chartHistory?.todayKey ?? ''}
              selectedDay={selectedDay}
              highlightRecentWeek={range === '7d'}
              onDayClick={handleDayClick}
            />
          </Card>

          {agentRows.length > 0 && (
            <Card title={t('usageHistory.byAgent.title')} subtitle={rangeLabel}>
              <div className="overflow-x-auto">
                <UsageAgentTable
                  rows={agentRows}
                  rangeLabel={rangeLabel}
                  todayLabel={todayLabel}
                  hideToday={hideToday}
                />
              </div>
            </Card>
          )}

          {modelRows.length > 0 && (
            <Card title={t('usageHistory.byModel.title')} subtitle={rangeLabel}>
              <div className="overflow-x-auto">
                <UsageModelTable rows={modelRows} rangeLabel={rangeLabel} colorOrder={colorOrder} />
              </div>
            </Card>
          )}

          {(ranking.refreshing || ranking.failed || ranking.partial || ranking.rows.length > 0) && (
            <Card
              title={t('usageHistory.tasks.title')}
              refreshing={ranking.refreshing}
              subtitle={
                ranking.coverageStart
                  ? `${t('usageHistory.tasks.subtitle', { range: rangeLabel })} · ${t(
                      'usageHistory.tasks.coverage',
                      {
                        date: new Intl.DateTimeFormat(i18n.language, {
                          month: 'short',
                          day: 'numeric',
                        }).format(new Date(`${ranking.coverageStart}T12:00:00`)),
                      },
                    )}`
                  : t('usageHistory.tasks.subtitle', { range: rangeLabel })
              }
            >
              {(ranking.failed || ranking.partial) && (
                <ErrorNotice role="status"
                  message={t(ranking.failed ? 'usageHistory.loadFailed' : 'usageHistory.partial')}
                  actions={<button type="button" disabled={ranking.refreshing} onClick={ranking.retry}
                    className="text-13 underline">{t('usageHistory.retry')}</button>} />
              )}
              {ranking.rows.length > 0 && (
                <div className="overflow-x-auto">
                  <UsageTaskTable rows={ranking.rows} rangeLabel={rangeLabel} />
                </div>
              )}
            </Card>
          )}
        </>
      )}
    </div>
  );
}
