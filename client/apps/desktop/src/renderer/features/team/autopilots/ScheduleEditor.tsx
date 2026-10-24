/**
 * 时间表编辑器（照 Multica schedule-editor 的用法）：常用选项（每天 / 工作日 / 每周 / 每月 / 每小时）+ 原始 cron
 * + IANA 时区，下面用控制面的 cron 预览列出「接下来」几次。
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { cronPreviewPath, formatDateTime, fromCron, toCron, type ScheduleMode, type ScheduleParts } from './autopilotData';

export interface ScheduleValue {
  cron: string;
  timezone: string;
}

const MODES: ScheduleMode[] = ['daily', 'weekdays', 'weekly', 'monthly', 'hourly', 'custom'];
const selectCls = 'h-8 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-13';

function timezones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}

export function ScheduleEditor({ spaceId, value, onChange }: {
  spaceId: string;
  value: ScheduleValue;
  onChange: (next: ScheduleValue) => void;
}) {
  const { t, i18n } = useTranslation('teamAutopilots');
  const [parts, setParts] = useState<ScheduleParts>(() => fromCron(value.cron));
  const [preview, setPreview] = useState<{ runs: string[]; error: string }>({ runs: [], error: '' });
  const zones = useMemo(timezones, []);

  const update = (patch: Partial<ScheduleParts>) => {
    const next = { ...parts, ...patch };
    setParts(next);
    if (next.mode !== 'custom') onChange({ ...value, cron: toCron(next) });
  };

  useEffect(() => {
    if (!value.cron.trim()) {
      setPreview({ runs: [], error: '' });
      return undefined;
    }
    let alive = true;
    const timer = setTimeout(() => {
      teamApi
        .post<{ next_runs: string[] }>(cronPreviewPath(spaceId), { cron_expression: value.cron, timezone: value.timezone, count: 5 })
        .then((r) => alive && setPreview({ runs: r.next_runs ?? [], error: '' }))
        .catch(() => alive && setPreview({ runs: [], error: t('schedule.invalid') }));
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [spaceId, value.cron, value.timezone, t]);

  const needsTime = parts.mode !== 'hourly' && parts.mode !== 'custom';
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-default)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t('schedule.repeat')} className={selectCls} value={parts.mode}
          onChange={(e) => update({ mode: e.target.value as ScheduleMode })}>
          {MODES.map((m) => <option key={m} value={m}>{t(`schedule.modes.${m}`)}</option>)}
        </select>
        {parts.mode === 'weekly' && (
          <select aria-label={t('schedule.weekday')} className={selectCls} value={parts.weekday}
            onChange={(e) => update({ weekday: Number(e.target.value) })}>
            {[1, 2, 3, 4, 5, 6, 0].map((d) => <option key={d} value={d}>{t(`schedule.days.${d}`)}</option>)}
          </select>
        )}
        {parts.mode === 'monthly' && (
          <select aria-label={t('schedule.monthDay')} className={selectCls} value={parts.monthDay}
            onChange={(e) => update({ monthDay: Number(e.target.value) })}>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>{t('schedule.monthDayOption', { day: d })}</option>
            ))}
          </select>
        )}
        {needsTime && (
          <input type="time" aria-label={t('schedule.time')} value={parts.time} className={selectCls}
            onChange={(e) => e.target.value && update({ time: e.target.value })} />
        )}
        {parts.mode === 'hourly' && (
          <select aria-label={t('schedule.minute')} className={selectCls} value={parts.minute}
            onChange={(e) => update({ minute: Number(e.target.value) })}>
            {Array.from({ length: 60 }, (_, i) => i).map((m) => (
              <option key={m} value={m}>{t('schedule.minuteOption', { minute: m })}</option>
            ))}
          </select>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-[220px] flex-1 items-center gap-2 text-12 text-muted-foreground">
          <span className="shrink-0">{t('schedule.cron')}</span>
          <Input size="sm" mono className="min-w-0 flex-1" value={value.cron} aria-label={t('schedule.cron')} placeholder="0 9 * * 1-5"
            onChange={(cron) => {
              setParts({ ...fromCron(cron) });
              onChange({ ...value, cron });
            }} />
        </label>
        <label className="flex min-w-[200px] flex-1 items-center gap-2 text-12 text-muted-foreground">
          <span className="shrink-0">{t('schedule.timezone')}</span>
          <Input size="sm" className="min-w-0 flex-1" value={value.timezone} aria-label={t('schedule.timezone')} list="team-autopilot-timezones"
            onChange={(timezone) => onChange({ ...value, timezone })} />
          <datalist id="team-autopilot-timezones">
            {zones.map((z) => <option key={z} value={z} />)}
          </datalist>
        </label>
      </div>
      <p className="text-11 text-muted-foreground">{t('schedule.cronHint')}</p>
      <div aria-label={t('schedule.next')} className="text-12">
        <div className="mb-1 font-medium text-muted-foreground">{t('schedule.next')}</div>
        {preview.error ? (
          <p className="text-[var(--error-fg)]" role="alert">{preview.error}</p>
        ) : (
          <ul className={cn('flex flex-col gap-0.5', !preview.runs.length && 'text-muted-foreground')}>
            {preview.runs.length
              ? preview.runs.map((r) => <li key={r}>{formatDateTime(r, i18n.language)}</li>)
              : <li>{t('schedule.noPreview')}</li>}
          </ul>
        )}
      </div>
    </div>
  );
}
