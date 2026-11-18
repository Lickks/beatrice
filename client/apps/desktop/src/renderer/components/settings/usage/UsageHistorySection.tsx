import React from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useAwbUsageHistory, useAwbUsageTaskRanking } from '@/hooks/useAwbUsageHistory';
import { NodeUsageScope } from './NodeUsageScope';
import { UsageHistoryCard, UsageHistoryView } from './UsageHistoryView';
import { UsageTaskTable } from './UsageTaskTable';
import { usageTaskRangeBounds, type UsageHistoryRange } from './usageHistoryStats';

export function UsageHistorySection(): React.JSX.Element {
  return <NodeUsageScope>{scopeControl => <PersonalUsageHistorySection scopeControl={scopeControl} />}</NodeUsageScope>;
}

function PersonalUsageHistorySection({ scopeControl }: { scopeControl: React.ReactNode }) {
  const usage = useAwbUsageHistory();
  return (
    <UsageHistoryView
      scopeControl={scopeControl}
      {...usage}
      taskRanking={(range, rangeLabel, todayKey) => (
        <PersonalTaskRanking range={range} rangeLabel={rangeLabel} todayKey={todayKey} />
      )}
    />
  );
}

function PersonalTaskRanking({ range, rangeLabel, todayKey }: {
  range: UsageHistoryRange;
  rangeLabel: string;
  todayKey: string;
}) {
  const { t, i18n } = useTranslation();
  const bounds = usageTaskRangeBounds(range, todayKey);
  const ranking = useAwbUsageTaskRanking(bounds?.start, bounds?.end);
  if (!ranking.refreshing && !ranking.failed && !ranking.partial && ranking.rows.length === 0) return null;

  const subtitle = t('usageHistory.tasks.subtitle', { range: rangeLabel });
  const coverage = ranking.coverageStart
    ? t('usageHistory.tasks.coverage', {
      date: new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric' })
        .format(new Date(`${ranking.coverageStart}T12:00:00`)),
    })
    : null;

  return (
    <UsageHistoryCard
      title={t('usageHistory.tasks.title')}
      refreshing={ranking.refreshing}
      subtitle={coverage ? `${subtitle} · ${coverage}` : subtitle}
    >
      {(ranking.failed || ranking.partial) && (
        <ErrorNotice
          role="status"
          message={t(ranking.failed ? 'usageHistory.loadFailed' : 'usageHistory.partial')}
          actions={<button type="button" disabled={ranking.refreshing} onClick={ranking.retry} className="text-13 underline">{t('usageHistory.retry')}</button>}
        />
      )}
      {ranking.rows.length > 0 && (
        <div className="overflow-x-auto"><UsageTaskTable rows={ranking.rows} rangeLabel={rangeLabel} /></div>
      )}
    </UsageHistoryCard>
  );
}
