/**
 * 数字员工详情的用量卡：近 7 / 30 / 90 天的费用、tokens、运行数、运行时长，加按天费用柱状图。
 * 这个数字员工的运行结束时重取。
 *
 *   <EmployeeUsageCard employeeId={employee.id} />
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';

import { qs, teamApi } from '../api';
import { useTeamEvents } from '../events';
import { BarChart } from './BarChart';
import { bucketize, dayKeys, fmtCost, fmtDuration, fmtTokens, totalTokens, viewerTz, type EmployeeUsageDetail } from './model';

const RANGES = ['7', '30', '90'] as const;
const ENDED = new Set(['run:completed', 'run:failed', 'run:cancelled']);

export function EmployeeUsageCard({ employeeId }: { employeeId: string }) {
  const { t } = useTranslation('teamUsage');
  const [days, setDays] = useState<(typeof RANGES)[number]>('30');
  const [usage, setUsage] = useState<EmployeeUsageDetail | null>(null);

  const load = useCallback(() => {
    teamApi
      .get<EmployeeUsageDetail>(`/team/v1/employees/${encodeURIComponent(employeeId)}/usage${qs({ days, tz: viewerTz() })}`)
      .then(setUsage)
      .catch(() => setUsage(null));
  }, [employeeId, days]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || (ENDED.has(e.type) && (e.payload as { employee_id?: string } | undefined)?.employee_id === employeeId)) load();
  });

  const keys = useMemo(() => dayKeys(Number(days)), [days]);
  const byDate = useMemo(() => new Map((usage?.daily ?? []).map((d) => [d.date, d.cost_usd])), [usage]);
  const totals = usage?.totals;

  return (
    <section className="rounded-lg border border-[var(--border-default)] p-4" aria-label={t('employee.title')}>
      <div className="mb-3 flex items-center gap-2">
        <h2 className="flex-1 text-13 font-medium">{t('employee.title')}</h2>
        <SegmentedControl aria-label={t('page.range')} value={days} onValueChange={setDays} height={26} optionHeight={22}
          options={RANGES.map((d) => ({ value: d, label: t('range.days', { count: Number(d) }) }))} />
      </div>
      {totals && (
        <div className="mb-3 grid grid-cols-2 gap-3 text-13 sm:grid-cols-4">
          <Stat label={t('employee.cost')} value={fmtCost(totals.cost_usd)} />
          <Stat label={t('employee.tokens')} value={fmtTokens(totalTokens(totals))} />
          <Stat label={t('employee.runs')} value={`${totals.run_count}${totals.failed_count ? ` (${t('employee.failed', { count: totals.failed_count })})` : ''}`} />
          <Stat label={t('employee.time')} value={fmtDuration(t, totals.total_seconds)} />
        </div>
      )}
      <BarChart ariaLabel={t('employee.chart')} height={80} format={fmtCost}
        buckets={bucketize(keys, (k) => byDate.get(k) ?? 0, 'daily')} />
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col">
      <span className="text-12 text-[var(--text-tertiary)]">{label}</span>
      <span className="truncate font-medium tabular-nums">{value}</span>
    </div>
  );
}
