/**
 * 时间表编辑器（照 Multica schedule-editor）：时间「定时 / 间隔」分段 + 时间框；重复（每天 / 工作日 / 每周几天 / 每月 / 每年 /
 * 自定义 cron）用 Solo 同款胶囊下拉，每周是星期 chip；时区选择器显示「上海 GMT+8」。
 * 底下预览卡：人话描述、小号 cron（✎ 直接改 cron）、控制面 cron 预览给的「接下来」几次和距现在多久。
 */
import { Clock, Globe, Pencil } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { ChipButton } from '@/features/scheduler/components/ScheduleChips';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { OptionsPicker } from '../issues/pickers';
import {
  countdown,
  cronPreviewPath,
  describeSchedule,
  formatDateTime,
  fromCron,
  timezoneCity,
  timezoneOffset,
  toCron,
  type RepeatKind,
  type ScheduleParts,
} from './autopilotData';

export interface ScheduleValue {
  cron: string;
  timezone: string;
}

const REPEATS: RepeatKind[] = ['daily', 'weekdays', 'weekly', 'monthly', 'yearly', 'custom'];
/** 星期 chip 的顺序：周一在前 */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const pad = (n: number) => String(n).padStart(2, '0');

function timezones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}

export function SectionLabel({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="mb-1.5 flex items-baseline gap-2">
      <span className="text-xs text-[var(--cmd-palette-item-meta)]">{children}</span>
      {hint && <span className="text-xs text-[var(--text-tertiary)]">{hint}</span>}
    </div>
  );
}

/** HH:MM 文本框（不用系统时间控件）：输入合法才生效，失焦时回到当前值。 */
function TimeField({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <div className="relative w-28">
      <Clock size={13} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
      <Input size="sm" mono aria-label={label} value={draft} maxLength={5} inputClassName="pl-8" placeholder="09:00"
        onChange={(v) => {
          setDraft(v);
          const m = TIME_RE.exec(v.trim());
          if (m) onChange(`${pad(Number(m[1]))}:${m[2]}`);
        }}
        onBlur={() => setDraft(value)} />
    </div>
  );
}

/** 小数字框（间隔、第几分），超出范围不生效 */
function NumberField({ value, min, max, label, onChange }: {
  value: number; min: number; max: number; label: string; onChange: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  return (
    <Input size="sm" mono className="w-16" inputMode="numeric" aria-label={label} value={draft}
      onChange={(v) => {
        setDraft(v);
        const n = Number(v);
        if (/^\d+$/.test(v) && n >= min && n <= max) onChange(n);
      }}
      onBlur={() => setDraft(String(value))} />
  );
}

function Pick<T extends string | number>({ label, value, options, onChange, text, searchable = false }: {
  label: string;
  value: T;
  options: T[];
  onChange: (v: T) => void;
  text: (v: T) => string;
  searchable?: boolean;
}) {
  return (
    <OptionsPicker ariaLabel={label} searchable={searchable} width="w-44"
      options={options.map((o) => ({ value: String(o), label: text(o) }))}
      selected={[String(value)]}
      onSelect={(v) => onChange((typeof value === 'number' ? Number(v) : v) as T)}
      trigger={<ChipButton variant="pill" className="max-w-full" label={text(value)} />} />
  );
}

export function ScheduleEditor({ spaceId, value, onChange }: {
  spaceId: string;
  value: ScheduleValue;
  onChange: (next: ScheduleValue) => void;
}) {
  const { t, i18n } = useTranslation('teamAutopilots');
  const [parts, setParts] = useState<ScheduleParts>(() => fromCron(value.cron));
  const [editCron, setEditCron] = useState(false);
  const [preview, setPreview] = useState<{ runs: string[]; error: string }>({ runs: [], error: '' });
  const zones = useMemo(() => {
    const all = timezones();
    return all.includes(value.timezone) ? all : [value.timezone, ...all];
  }, [value.timezone]);
  const zoneOptions = useMemo(() => zones.map((z) => {
    const city = timezoneCity(t, z);
    return { value: z, label: city === z.split('/').pop()?.replace(/_/g, ' ') ? z : `${city} ${z}`,
      trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{timezoneOffset(z)}</span> };
  }), [zones, t]);

  const update = (patch: Partial<ScheduleParts>) => {
    const next = { ...parts, ...patch };
    setParts(next);
    if (next.repeat !== 'custom') onChange({ ...value, cron: toCron(next) });
  };
  const setCron = (cron: string) => {
    setParts(fromCron(cron));
    onChange({ ...value, cron });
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

  const custom = parts.repeat === 'custom';
  const human = describeSchedule(t, value.cron);
  const showCronInput = custom || editCron;
  return (
    <div className="flex flex-col gap-4">
      {!custom && (
        <div>
          <SectionLabel>{t('schedule.time')}</SectionLabel>
          <SegmentedControl aria-label={t('schedule.timeKind')} value={parts.timeKind} fullWidth
            onValueChange={(timeKind) => update({ timeKind })}
            options={[{ value: 'at', label: t('schedule.at') }, { value: 'every', label: t('schedule.every') }]} />
          <div className="mt-2 flex flex-wrap items-center gap-2 text-13">
            {parts.timeKind === 'at' ? (
              <TimeField label={t('schedule.time')} value={parts.time} onChange={(time) => update({ time })} />
            ) : (
              <>
                <span>{t('schedule.everyPrefix')}</span>
                <NumberField label={t('schedule.interval')} value={parts.interval} min={1}
                  max={parts.unit === 'hours' ? 23 : 59} onChange={(interval) => update({ interval })} />
                <Pick label={t('schedule.unit')} value={parts.unit} options={['hours', 'minutes'] as ('hours' | 'minutes')[]}
                  text={(u) => t(`schedule.units.${u}`)}
                  onChange={(unit) => update({ unit, interval: Math.min(parts.interval, unit === 'hours' ? 23 : 59) })} />
                {parts.unit === 'hours' && (
                  <>
                    <span>{t('schedule.atMinute')}</span>
                    <NumberField label={t('schedule.minute')} value={parts.minute} min={0} max={59}
                      onChange={(minute) => update({ minute })} />
                    <span>{t('schedule.minuteSuffix')}</span>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      )}
      <div>
        <SectionLabel>{t('schedule.repeat')}</SectionLabel>
        <div className="flex flex-wrap items-center gap-2">
          <Pick label={t('schedule.repeat')} value={parts.repeat} options={REPEATS} text={(m) => t(`schedule.modes.${m}`)}
            onChange={(repeat) => (repeat === 'custom' ? setParts({ ...parts, repeat }) : update({ repeat }))} />
          {(parts.repeat === 'monthly' || parts.repeat === 'yearly') && (
            <>
              {parts.repeat === 'yearly' && (
                <Pick label={t('schedule.month')} value={parts.month} options={Array.from({ length: 12 }, (_, i) => i + 1)}
                  text={(m) => t('schedule.monthOption', { month: m })} onChange={(month) => update({ month })} />
              )}
              <Pick label={t('schedule.monthDay')} value={parts.monthDay} options={Array.from({ length: 31 }, (_, i) => i + 1)}
                text={(d) => t('schedule.monthDayOption', { day: d })} onChange={(monthDay) => update({ monthDay })} />
            </>
          )}
        </div>
        {parts.repeat === 'weekly' && (
          <div role="group" aria-label={t('schedule.weekday')} className="mt-2 flex gap-1">
            {WEEK.map((d) => {
              const on = parts.weekdays.includes(d);
              return (
                <button key={d} type="button" aria-pressed={on} aria-label={t(`schedule.days.${d}`)}
                  className={cn('h-8 flex-1 rounded-full border text-12 transition-colors',
                    on ? 'border-[var(--confirm-btn-secondary-border)] bg-[var(--chat-input-chip-bg)] font-medium text-[var(--msg-assistant-text)]'
                      : 'border-[var(--cmd-palette-border)] text-[var(--cmd-palette-item-meta)] hover:text-[var(--msg-assistant-text)]')}
                  onClick={() => {
                    const next = on ? parts.weekdays.filter((x) => x !== d) : [...parts.weekdays, d];
                    if (next.length) update({ weekdays: next });
                  }}>
                  {t(`schedule.daysShort.${d}`)}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div>
        <SectionLabel>{t('schedule.timezone')}</SectionLabel>
        <OptionsPicker ariaLabel={t('schedule.timezone')} width="w-72" options={zoneOptions} selected={[value.timezone]}
          onSelect={(timezone) => onChange({ ...value, timezone })}
          trigger={
            <ChipButton variant="pill" className="max-w-full" icon={<Globe size={13} />}
              label={`${timezoneCity(t, value.timezone)} ${timezoneOffset(value.timezone)}`.trim()} />
          } />
      </div>
      <div className="flex flex-col gap-2 rounded-xl bg-[var(--surface-hover-soft)] p-3 text-13">
        {human && (
          <div className="flex items-center gap-1.5 font-medium">
            <Clock size={13} className="shrink-0 text-[var(--text-secondary)]" />
            {human}
          </div>
        )}
        {showCronInput ? (
          <div className="flex flex-col gap-1">
            <Input size="sm" mono value={value.cron} aria-label={t('schedule.cron')} placeholder="0 9 * * 1-5"
              autoFocus={editCron} onChange={setCron} onBlur={() => setEditCron(false)} />
            <span className="text-11 text-muted-foreground">{t('schedule.cronHint')}</span>
          </div>
        ) : (
          <button type="button" className="group flex w-fit items-center gap-1.5 font-mono text-12 text-muted-foreground hover:text-[var(--text-primary)]"
            aria-label={t('schedule.editCron')} title={t('schedule.editCron')} onClick={() => setEditCron(true)}>
            {value.cron}
            <Pencil size={11} className="opacity-60 group-hover:opacity-100" />
          </button>
        )}
        <div aria-label={t('schedule.next')} className="text-12">
          <div className="mb-1 text-muted-foreground">{t('schedule.next')}</div>
          {preview.error ? (
            <p className="text-[var(--error-fg)]" role="alert">{preview.error}</p>
          ) : (
            <ul className={cn('flex flex-col gap-0.5', !preview.runs.length && 'text-muted-foreground')}>
              {preview.runs.length
                ? preview.runs.map((r) => (
                  <li key={r} className="flex gap-3">
                    <span className="tabular-nums">{formatDateTime(r, i18n.language)}</span>
                    <span className="text-[var(--text-tertiary)]">{countdown(t, r)}</span>
                  </li>
                ))
                : <li>{t('schedule.noPreview')}</li>}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
