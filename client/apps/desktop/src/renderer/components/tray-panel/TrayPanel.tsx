import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ArrowUpRight, ChevronRight, Gauge, RefreshCw, Settings } from 'lucide-react';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { Switch } from '@/components/ui/switch';
import { useAwbClaudeSubscriptionUsage } from '@/hooks/useAwbClaudeSubscriptionUsage';
import { retryAwbPersonalQuota, useAwbPersonalQuota } from '@/hooks/useAwbPersonalQuota';
import { requestCodexAccountRefresh, useAccountUsage } from '@/hooks/useAccountUsage';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import { localDayKey, useAwbUsageHistory, useAwbUsageTaskRanking } from '@/hooks/useAwbUsageHistory';
import { formatCompactTokens } from '@/lib/usageFormat';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  buildClaudeUsageCard, buildCodexUsageCard, formatQuotaResetAt,
  myQuotaWindow, roundRemainingQuotaPercent, type UsageCardWindow,
} from '@/components/status/usageCardModel';
import { quotaSeverity } from '@/components/status/QuotaBar';
import { useSoloTrayActivity, useTeamTrayActivity, type TrayActivityRow } from './trayActivity';

const HISTORY_DAYS = 30;
const SOURCE_PREFERENCE_KEY = 'beatrice.windowsTray.hiddenQuotaSources';
const QUOTA_SOURCES = ['mine', 'claude', 'codex'] as const;
type QuotaSource = typeof QUOTA_SOURCES[number];

function readHiddenSources(): QuotaSource[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(SOURCE_PREFERENCE_KEY) ?? '[]');
    return Array.isArray(saved) ? QUOTA_SOURCES.filter(source => saved.includes(source)) : [];
  } catch {
    return [];
  }
}

type Tab = 'unread' | 'running' | 'today';
type Open = (path?: string) => void;

function QuotaColumn({ entry, label, icon: Icon }: {
  entry: UsageCardWindow; label: string; icon: typeof Gauge | typeof AnthropicMark | typeof OpenAIMark;
}) {
  const { t, i18n } = useTranslation();
  const remaining = roundRemainingQuotaPercent(100 - entry.window.utilization);
  const reset = formatQuotaResetAt(entry.window.resetsAt, Date.now(), i18n.resolvedLanguage);
  return (
    <div className="beatrice-tray-quota">
      <div className="beatrice-tray-percent">{remaining}<small>%</small></div>
      <div className="beatrice-tray-gauge" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}>
        <span data-severity={quotaSeverity(entry.window.utilization)} style={{ height: `${remaining}%` }} />
      </div>
      <Icon size={14} />
      <strong>{label}</strong>
      <span title={entry.title}>{entry.title}</span>
      {reset && <span>{t('trayPanel.resetAt', { time: reset })}</span>}
    </div>
  );
}

function Trend({ data }: { data: readonly number[] }) {
  if (data.length < 2) return null;
  const max = Math.max(1, ...data);
  const path = data.map((value, index) => `${index * 112 / (data.length - 1)},${25 - 23 * value / max}`).join(' ');
  return <svg aria-hidden="true" width="112" height="26" viewBox="0 0 112 26">
    <polyline points={path} fill="none" stroke="currentColor" strokeWidth="1.4" />
  </svg>;
}

function TrayRows({ rows, loading, failed, empty }: {
  rows: readonly TrayActivityRow[]; loading: boolean; failed: boolean; empty: string;
}) {
  const { t } = useTranslation();
  if (rows.length) return rows.map(({ id, title, trailing, open }) => (
    <button type="button" className="beatrice-tray-row" key={id} onClick={open} title={title}>
      <span>{title}</span>{trailing && <small>{trailing}</small>}<ChevronRight size={14} />
    </button>
  ));
  return <p className="beatrice-tray-empty" role="status">{failed ? t('trayPanel.unavailable') : loading ? t('trayPanel.loading') : empty}</p>;
}

export function TrayPanelFooter({ open, onSettings }: { open: Open; onSettings?: () => void }) {
  const { t } = useTranslation();
  return <footer className="beatrice-tray-footer">
    <button type="button" className="beatrice-tray-open" onClick={() => open()}>{t('trayPanel.open', { brand: BRAND_NAME })}<ArrowUpRight size={14} /></button>
    {onSettings && <button type="button" className="beatrice-tray-icon" aria-label={t('trayPanel.settings')} title={t('trayPanel.settings')} onClick={onSettings}><Settings size={17} /></button>}
  </footer>;
}

type Activity = ReturnType<typeof useSoloTrayActivity>;

function TrayPanelView({ activity, open }: { activity: Activity; open: Open }) {
  const { t, i18n } = useTranslation();
  const [tab, setTab] = useState<Tab>('unread');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hiddenSources, setHiddenSources] = useState(readHiddenSources);
  const labels = { mine: t('trayPanel.mine'), claude: 'Claude Code', codex: 'Codex' };
  const personalQuota = myQuotaWindow(useAwbPersonalQuota(true), t);
  const mine = hiddenSources.includes('mine') ? null : personalQuota;
  const claude = useAwbClaudeSubscriptionUsage(true);
  const codexEnabled = useAwbRemoteCatalog('awb', 'codex').authMode === 'claude_subscription';
  const codex = useAccountUsage(undefined, codexEnabled ? 'codex' : undefined);
  const usage = useAwbUsageHistory(HISTORY_DAYS);
  const now = new Date();
  const todayKey = localDayKey(now);
  const ranking = useAwbUsageTaskRanking(tab === 'today' ? todayKey : undefined, tab === 'today' ? todayKey : undefined);

  useEffect(() => { if (codexEnabled) requestCodexAccountRefresh(); }, [codexEnabled]);

  const claudeWindow = hiddenSources.includes('claude') ? null : buildClaudeUsageCard(claude.snapshot, t).windows[0];
  const codexWindows = codexEnabled && !hiddenSources.includes('codex')
    ? buildCodexUsageCard(codex, null, t, Date.now()).windows
    : [];
  const codexWindow = codexWindows.find(entry => entry.title === t('quotaCard.fiveHourLabel')) ?? codexWindows[0];
  const history = usage.history;
  const refreshedAt = history?.generatedAt;
  const updated = refreshedAt
    ? new Intl.DateTimeFormat(i18n.resolvedLanguage, { hour: '2-digit', minute: '2-digit' }).format(refreshedAt)
    : null;
  const today = history?.totals.todayTokens;
  const recordedDays = new Map(history?.days.map(day => [day.day, day.tokens]));
  const trend = history && Array.from({ length: HISTORY_DAYS }, (_, index) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - HISTORY_DAYS + 1 + index);
    return recordedDays.get(localDayKey(day)) ?? 0;
  });
  const refresh = () => {
    retryAwbPersonalQuota();
    claude.refresh(true);
    if (codexEnabled) requestCodexAccountRefresh();
    usage.retry();
    if (tab === 'today') ranking.retry();
    activity.refresh();
  };

  if (settingsOpen) {
    return <main className="beatrice-tray-panel" data-testid="windows-tray-panel">
      <header className="beatrice-tray-header">
        <button type="button" className="beatrice-tray-icon" aria-label={t('trayPanel.back')} onClick={() => setSettingsOpen(false)}>
          <ArrowLeft size={17} />
        </button>
        <h1 className="beatrice-tray-settings-title">{t('trayPanel.traySettings')}</h1>
      </header>
      <section aria-labelledby="tray-quota-sources">
        <h2 id="tray-quota-sources" className="beatrice-tray-settings-label">{t('trayPanel.sources')}</h2>
        <div className="beatrice-tray-source-list">
          {QUOTA_SOURCES.map(source => (
            <label className="beatrice-tray-source" key={source}>
              <span>{labels[source]}</span>
              <Switch checked={!hiddenSources.includes(source)} onCheckedChange={checked => {
                const next = checked ? hiddenSources.filter(item => item !== source) : [...hiddenSources, source];
                setHiddenSources(next);
                window.localStorage.setItem(SOURCE_PREFERENCE_KEY, JSON.stringify(next));
              }} />
            </label>
          ))}
        </div>
      </section>
    </main>;
  }

  return <main className="beatrice-tray-panel" data-testid="windows-tray-panel">
    <header className="beatrice-tray-header">
      <strong>{BRAND_NAME}</strong>
      <span>{usage.refreshing ? t('trayPanel.loading') : updated && t('trayPanel.updated', { time: updated })}</span>
      <button type="button" className="beatrice-tray-icon" onClick={refresh} aria-label={t('trayPanel.refresh')} title={t('trayPanel.refresh')}>
        <RefreshCw size={15} />
      </button>
    </header>
    <section aria-label={t('trayPanel.quota')}>
      <h1>{t('trayPanel.quota')}</h1>
      <div className="beatrice-tray-quotas">
        {mine && <QuotaColumn entry={mine} label={t('trayPanel.mine')} icon={Gauge} />}
        {claudeWindow && <QuotaColumn entry={claudeWindow} label="Claude Code" icon={AnthropicMark} />}
        {codexWindow && <QuotaColumn entry={codexWindow} label="Codex" icon={OpenAIMark} />}
        {!mine && !claudeWindow && !codexWindow && <p className="beatrice-tray-empty">{t(hiddenSources.length === QUOTA_SOURCES.length ? 'trayPanel.sourcesHidden' : 'trayPanel.noQuota')}</p>}
      </div>
      {(claudeWindow || codexWindow) && <p className="beatrice-tray-shared">{t('trayPanel.shared')}</p>}
    </section>
    <nav aria-label={t('trayPanel.activity')} className="beatrice-tray-tabs">
      {(['unread', 'running', 'today'] as const).map(key => (
        <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>{t(`trayPanel.${key}`)}</button>
      ))}
    </nav>
    <section className="beatrice-tray-list" aria-label={t(`trayPanel.${tab}`)}>
      {tab !== 'today'
        ? <TrayRows {...activity[tab]} empty={t(tab === 'unread' ? 'trayPanel.noUnread' : 'trayPanel.noRunning')} />
        : <>
          {today !== undefined && <strong className="beatrice-tray-today">{formatCompactTokens(today)} <small>Token</small></strong>}
          <TrayRows
            loading={ranking.refreshing}
            failed={!!ranking.failed}
            empty={t('trayPanel.noToday')}
            rows={ranking.rows.map((task) => ({
              id: task.taskKey,
              title: task.title || t('trayPanel.untitled'),
              trailing: formatCompactTokens(task.tokens),
              open: () => {
                if (task.deviceId === 'local') void resolveSessionRoute(task.sessionId).then(open);
                else open('/settings?tab=usage');
              },
            }))}
          />
          {ranking.partial && <small>{t('trayPanel.partial')}</small>}
        </>}
    </section>
    <button className="beatrice-tray-history" type="button" onClick={() => open('/settings?tab=usage')}>
      <span className="beatrice-tray-history-label">{t('trayPanel.last30')}</span>
      <span className="beatrice-tray-history-expand">{t('trayPanel.expand')} <ArrowUpRight size={13} /></span>
      <strong>{history ? formatCompactTokens(history.totals.last30DaysTokens) : '—'} <small>Token</small></strong>
      {trend && <Trend data={trend} />}
      {usage.partial && <span className="beatrice-tray-partial">{t(history ? 'trayPanel.partial' : 'trayPanel.unavailable')}</span>}
    </button>
    <TrayPanelFooter open={open} onSettings={() => setSettingsOpen(true)} />
  </main>;
}

function SoloTrayPanel({ open }: { open: Open }) {
  const activity = useSoloTrayActivity(open);
  return <TrayPanelView activity={activity} open={open} />;
}

function TeamTrayPanel({ spaceId, open }: { spaceId: string; open: Open }) {
  const activity = useTeamTrayActivity(spaceId, open);
  return <TrayPanelView activity={activity} open={open} />;
}

export function TrayPanel({ spaceId, open }: { spaceId: string | null; open: Open }) {
  return spaceId ? <TeamTrayPanel spaceId={spaceId} open={open} /> : <SoloTrayPanel open={open} />;
}
