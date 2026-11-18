import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Avatar } from '@/components/avatar/Avatar';
import { Button } from '@/components/ui/button';
import { QuotaBar } from '@/components/status/QuotaBar';
import { formatQuotaResetAt } from '@/components/status/usageCardModel';
import { formatUsagePercent } from './formatUsagePercent';
import { isUsageDayInRange, type UsageHistoryRange } from './usageHistoryStats';
import {
  quotaRemaining, quotaState, usageTokens, type History, type QuotaMember, type Quotas,
} from './nodeUsageModel';

const PAGE_SIZE = 8;
const header = 'whitespace-nowrap border-b border-[var(--border-default)] pb-2 pl-3 text-right text-12 font-medium text-[var(--text-secondary)]';
const cell = 'whitespace-nowrap border-b border-[var(--border-default)] py-2 pl-3 text-right text-13 tabular-nums';

function MemberQuota({ quota, reset }: { quota?: QuotaMember; reset: string | null }) {
  const { t } = useTranslation();
  const state = quota ? quotaState(quota) : 'unavailable';
  if (!quota || state === 'unavailable' || state === 'unlimited') {
    return <span className="text-12 text-[var(--text-secondary)]">{t(`nodeUsage.${state}`)}</span>;
  }
  const limit = quota.token_quota_limit!;
  const remaining = quotaRemaining(quota)!;
  const usedPercent = 100 - (remaining / limit) * 100;
  return (
    <div className="ml-auto flex w-44 flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span>{usageTokens(remaining)} / {usageTokens(limit)}</span>
        <span className="text-12 text-[var(--text-secondary)]">{Math.round(100 - usedPercent)}%</span>
      </div>
      <QuotaBar usedPercent={usedPercent} showRemaining ariaLabel={t('nodeUsage.memberQuotaLabel', { name: quota.name })} />
      {reset && <span className="text-12 text-[var(--text-secondary)]">{t('nodeUsage.resetsAt', { time: reset })}</span>}
    </div>
  );
}

export function NodeUsageTable({
  history, quotas, today, range, onSelect,
}: {
  history: History | null;
  quotas: Quotas | null;
  today: string;
  range: UsageHistoryRange;
  onSelect: (id: string, name: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState(0);
  const quotasById = new Map(quotas?.members.map(quota => [quota.user_id, quota]));
  const rows = new Map<string, { name: string; userId: string | null; tokens: number }>();
  for (const member of history?.current.members ?? []) {
    if (member.kind === 'ai') continue;
    const tokens = member.daily.reduce((sum, point) =>
      sum + (isUsageDayInRange(point.day, today, range) ? point.total_tokens ?? 0 : 0), 0);
    rows.set(member.account_key, { name: member.name, userId: member.user_id, tokens });
  }
  for (const quota of quotasById.values()) {
    const historical = rows.get(quota.user_id);
    rows.set(quota.user_id, { userId: quota.user_id, name: quota.name, tokens: historical?.tokens ?? 0 });
  }
  const total = (history?.current.daily ?? []).reduce((sum, point) =>
    sum + (isUsageDayInRange(point.day, today, range) ? point.total_tokens ?? 0 : 0), 0);
  const sorted = [...rows.entries()].sort(([, a], [, b]) =>
    b.tokens - a.tokens || a.name.localeCompare(b.name, i18n.language));
  const last = Math.max(0, Math.ceil(sorted.length / PAGE_SIZE) - 1);
  const index = Math.min(last, page);
  const start = index * PAGE_SIZE;
  const now = Date.now();
  const resets = new Set(quotas?.members.flatMap(quota =>
    quota.token_quota_resets_at != null ? [quota.token_quota_resets_at] : []));
  const commonResetAt = resets.size === 1 ? [...resets][0] : null;
  const commonReset = formatQuotaResetAt(commonResetAt, now, i18n.language);

  if (!sorted.length) {
    return <p className="py-3 text-13 text-[var(--text-secondary)]">{t('nodeUsage.empty')}</p>;
  }

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th scope="col" className={header + ' w-full min-w-24 pl-0 text-left'}>{t('nodeUsage.member')}</th>
              <th scope="col" className={header}>{t('nodeUsage.tokens')}</th>
              <th scope="col" className={header}>{t('nodeUsage.share')}</th>
              <th scope="col" className={header}>
                {t('nodeUsage.fiveHourQuota')}
                {commonReset && (
                  <span className="ml-2 font-normal text-[var(--text-tertiary)]">
                    {t('nodeUsage.resetsAt', { time: commonReset })}
                  </span>
                )}
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.slice(start, start + PAGE_SIZE).map(([key, member]) => {
              const quota = member.userId ? quotasById.get(member.userId) : undefined;
              const reset = commonReset ? null : formatQuotaResetAt(quota?.token_quota_resets_at ?? null, now, i18n.language);
              return (
                <tr key={key}>
                  <td className={cell + ' pl-0 text-left'}>
                    <div className="flex min-w-0 items-center gap-2">
                      <Avatar kind="member" size="sm" name={member.name} avatar={member.userId ? history?.avatars[member.userId] : null} />
                      {member.userId ? (
                        <button
                          type="button"
                          className="max-w-52 truncate text-left hover:underline"
                          title={member.name}
                          onClick={() => onSelect(member.userId!, member.name)}
                        >
                          {member.name}
                        </button>
                      ) : <span className="max-w-52 truncate" title={member.name}>{member.name}</span>}
                    </div>
                  </td>
                  <td className={cell}>{history ? usageTokens(member.tokens) : '—'}</td>
                  <td className={cell + ' text-[var(--text-tertiary)]'}>
                    {history ? formatUsagePercent(total ? member.tokens / total : 0) : '—'}
                  </td>
                  <td className={cell}><MemberQuota quota={quota} reset={reset} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {last > 0 && (
        <div className="mt-2 flex items-center justify-end gap-2 text-12 text-[var(--text-secondary)]">
          {t('nodeUsage.pageCount', { from: start + 1, to: Math.min(start + PAGE_SIZE, sorted.length), total: sorted.length })}
          <Button size="xs" variant="secondary" tone="quiet" disabled={index === 0} aria-label={t('nodeUsage.previousPage')} onClick={() => setPage(index - 1)}>
            <ChevronLeft size={14} />
          </Button>
          <Button size="xs" variant="secondary" tone="quiet" disabled={index === last} aria-label={t('nodeUsage.nextPage')} onClick={() => setPage(index + 1)}>
            <ChevronRight size={14} />
          </Button>
        </div>
      )}
    </>
  );
}
