import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { QuotaBar } from '@/components/status/QuotaBar';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

import { TeamApiError, teamApi } from '../api';
import { useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';

const ENGINES = { claude: 'Claude Code', codex: 'Codex' } as const;
type Engine = keyof typeof ENGINES;
type Window = { used_percent: number; duration_seconds: number | null; resets_at: number | null };
type EngineUsage = {
  status: 'available' | 'gateway' | 'not_configured' | 'no_data' | 'stale' | 'unavailable';
  collected_at?: number | null;
  windows?: Window[];
};
type SubscriptionUsage =
  | { status: 'available'; node_name: string; engines: Record<Engine, EngineUsage> }
  | { status: 'no_node' | 'node_unavailable' | 'assignment_changed' };

const durationUnits = [
  ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1],
] as const;
const engineKeys = Object.keys(ENGINES) as Engine[];

function durationLabel(seconds: number, language: string): string {
  const [unit, scale] = durationUnits.find(([, scale]) => seconds % scale === 0) ?? durationUnits[3];
  return new Intl.NumberFormat(language, { style: 'unit', unit }).format(seconds / scale);
}

export function EmployeeSubscriptionUsageCard({ employeeId }: { employeeId: string }) {
  const { t, i18n } = useTranslation('teamUsage');
  const { t: common } = useTranslation();
  const { t: team } = useTranslation('team');
  const viewer = useAuth().user?.id;
  const space = useTeamSpaceId();
  const query = useQuery({
    queryKey: ['employee-subscription-usage', viewer, space, employeeId],
    queryFn: ({ signal }) => teamApi.get<SubscriptionUsage>(
      `/team/v1/employees/${encodeURIComponent(employeeId)}/subscription-usage`, signal,
    ),
    enabled: !!viewer,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  }, teamQueryClient);

  if (!viewer || (query.error instanceof TeamApiError && [401, 403, 404].includes(query.error.status))) {
    return null;
  }

  const title = t('nodeSubscription.title');
  const data = query.isSuccess && !query.isFetching ? query.data : undefined;
  const date = new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const percent = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 });
  const state = query.isFetching || query.isPending
    ? team('state.loading')
    : data?.status === 'available' ? null
      : data ? t(`nodeSubscription.${data.status}`) : team('state.loadFailed');

  return (
    <section className={cn(SETTINGS_CARD_CLASS, 'px-4 py-3.5')} aria-label={title}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-14 font-medium text-[var(--settings-section-title)]">{title}</h2>
        <Button size="sm" compact tone="quiet" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {query.isError || (data && data.status !== 'available') ? team('state.retry') : t('nodeSubscription.refresh')}
        </Button>
      </div>
      {state && <p role="status" className="text-13 text-[var(--text-secondary)]">{state}</p>}
      {data?.status === 'available' && (
        <>
          <p className="mb-3 break-words text-12 text-[var(--text-secondary)]">
            {data.node_name} · {common('quotaCard.sharedNodeNote')}
          </p>
          <div className="grid gap-4 text-13 sm:grid-cols-2">
            {engineKeys.map((key) => {
              const usage = data.engines[key];
              return (
                <div key={key} className="min-w-0 space-y-2">
                  <h3 className="font-medium">{ENGINES[key]}</h3>
                  {usage.status !== 'available' && (
                    <p className="text-[var(--text-secondary)]">{t(`nodeSubscription.${usage.status}`)}</p>
                  )}
                  {usage.windows?.map((window, index) => {
                    const label = window.duration_seconds
                      ? durationLabel(window.duration_seconds, i18n.language) : t('nodeSubscription.window');
                    const used = common('quotaCard.usedPercent', { percent: percent.format(window.used_percent) });
                    return (
                      <div key={index} className="space-y-1">
                        <div className="flex flex-wrap justify-between gap-x-2 text-12">
                          <span>{label} · {used}</span>
                          <span className="text-[var(--text-secondary)]">
                            {window.resets_at ? common('quotaCard.resetAt', { at: date.format(window.resets_at * 1000) })
                              : t('nodeSubscription.resetUnknown')}
                          </span>
                        </div>
                        <QuotaBar usedPercent={window.used_percent} ariaLabel={`${ENGINES[key]} · ${label}`} aria-valuetext={used} />
                      </div>
                    );
                  })}
                  {usage.collected_at && (
                    <p className="text-12 text-[var(--text-secondary)]">
                      {t('nodeSubscription.collected', { time: date.format(usage.collected_at * 1000) })}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
