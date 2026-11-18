import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { toUsageHistoryPayload } from '@/hooks/useAwbUsageHistory';
import { NodeUsageTable } from './NodeUsageTable';
import { nodeUsageDay, nodeUsageRequest, type History, type Quotas } from './nodeUsageModel';
import { UsageHistoryCard, UsageHistoryView } from './UsageHistoryView';

export function NodeUsageSection({
  onDenied,
  scopeControl,
}: {
  onDenied: () => void;
  scopeControl?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const today = nodeUsageDay();
  const [report, setReport] = useState<History | null>(null);
  const [member, setMember] = useState<{ id: string; name: string } | null>(null);
  const [memberReport, setMemberReport] = useState<History | null>(null);
  const [memberLoading, setMemberLoading] = useState(false);
  const [quotas, setQuotas] = useState<Quotas | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [quotaFailed, setQuotaFailed] = useState(false);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [quotaAttempt, setQuotaAttempt] = useState(0);
  const denied = useRef(onDenied);
  denied.current = onDenied;

  useEffect(() => {
    const interval = setInterval(() => setQuotaAttempt(attempt => attempt + 1), 60_000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    let live = true;
    setHistoryLoading(true);
    const start = new Date(`${today}T00:00:00Z`);
    start.setUTCDate(start.getUTCDate() - 279);
    void nodeUsageRequest<History>({
      view: 'history',
      start_date: start.toISOString().slice(0, 10),
      end_date: today,
    }).then(
      result => {
        if (live) setReport(result);
      },
      error => {
        if (!live) return;
        setReport(null);
        if (String(error).includes('node_usage_forbidden')) denied.current();
      },
    ).finally(() => {
      if (live) setHistoryLoading(false);
    });
    return () => { live = false; };
  }, [today, historyAttempt]);

  useEffect(() => {
    let live = true;
    void nodeUsageRequest<Quotas>({ view: 'quota' }).then(
      result => {
        if (!live) return;
        setQuotas(result);
        setQuotaFailed(false);
      },
      error => {
        if (!live) return;
        setQuotas(null);
        setQuotaFailed(true);
        if (String(error).includes('node_usage_forbidden')) denied.current();
      },
    );
    return () => { live = false; };
  }, [quotaAttempt]);

  useEffect(() => {
    if (!member || !report) return;
    let live = true;
    setMemberLoading(true);
    void nodeUsageRequest<History>({
      view: 'history',
      start_date: report.start_date,
      end_date: report.end_date,
      member_id: member.id,
    }).then(
      result => {
        if (live) setMemberReport(result);
      },
      error => {
        if (!live) return;
        setMemberReport(null);
        if (String(error).includes('node_usage_forbidden')) denied.current();
      },
    ).finally(() => {
      if (live) setMemberLoading(false);
    });
    return () => { live = false; };
  }, [member, report]);

  const history = useMemo(() => {
    if (!report) return null;
    return toUsageHistoryPayload(member ? memberReport?.member_history : report, report.end_date);
  }, [member, memberReport, report]);
  const selectMember = (id: string, name: string) => {
    setMemberReport(null);
    setMemberLoading(true);
    setMember({ id, name });
  };
  return (
    <UsageHistoryView
      scopeControl={<>
        {scopeControl}
        {member && <>
          <span className="max-w-52 truncate text-13">{member.name}</span>
          <Button size="xs" variant="secondary" tone="quiet" onClick={() => setMember(null)}>{t('nodeUsage.back')}</Button>
        </>}
      </>}
      history={history}
      refreshing={member ? memberLoading : historyLoading}
      partial={false}
      retry={() => member ? selectMember(member.id, member.name) : setHistoryAttempt(attempt => attempt + 1)}
      nodeMembers={range => report || quotas || quotaFailed ? (
        <UsageHistoryCard title={t('nodeUsage.byMember')}>
          {quotaFailed && (
            <ErrorNotice
              role="status"
              message={t('nodeUsage.quotaFailed')}
              actions={<button type="button" onClick={() => setQuotaAttempt(attempt => attempt + 1)} className="text-13 underline">{t('nodeUsage.retry')}</button>}
            />
          )}
          {(report || quotas) && (
            <NodeUsageTable key={range} history={report} quotas={quotas} today={report?.end_date ?? today} range={range} onSelect={selectMember} />
          )}
        </UsageHistoryCard>
      ) : null}
    />
  );
}
