/**
 * 自绘日历浮层（照 Multica 的 DateOnlyPicker）：顶上一行「无日期」（没填时带勾，点它清掉），下面是月历。
 * 日期是 YYYY-MM-DD 的日历日，不带时区；点哪天就是哪天。属性栏、卡片、子任务行共用这一个。
 */
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

const pad = (n: number) => String(n).padStart(2, '0');
export const toDateOnly = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 截止日期早于本地今天，且任务还没完成 / 关闭（照 Multica 的 isPastDateOnly + 完成态不标红） */
export function isOverdue(due: string | null | undefined, statusCategory?: string | null, today = toDateOnly(new Date())): boolean {
  if (!due || statusCategory === 'done' || statusCategory === 'closed') return false;
  return due.slice(0, 10) < today;
}

function parse(value: string | null): Date | null {
  const m = value && /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/** 月历的 6 周 × 7 天（周日起，和 Multica 英文界面一致） */
export function monthGrid(year: number, month: number): Date[] {
  const first = new Date(year, month, 1);
  return Array.from({ length: 42 }, (_, i) => new Date(year, month, 1 - first.getDay() + i));
}

export function DatePicker({
  value,
  onChange,
  trigger,
  emptyLabel,
  defaultOpen,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  /** 触发按钮，由 Popover 接管点击 */
  trigger: ReactNode;
  /** 顶上「无日期」那一行的字，默认「无日期」 */
  emptyLabel?: string;
  defaultOpen?: boolean;
}) {
  const { t, i18n } = useTranslation('teamIssues');
  const [open, setOpen] = useState(!!defaultOpen);
  const selected = parse(value);
  const [shown, setShown] = useState(() => selected ?? new Date());
  const year = shown.getFullYear();
  const month = shown.getMonth();
  const days = useMemo(() => monthGrid(year, month), [year, month]);
  const lang = i18n?.language;
  const title = new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'long' }).format(shown);
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(lang, { weekday: 'short' });
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2023, 0, 1 + i)));
  }, [lang]);
  const today = toDateOnly(new Date());
  const pick = (v: string | null) => {
    onChange(v);
    setOpen(false);
  };
  const nav = (delta: number) => setShown(new Date(year, month + delta, 1));
  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        if (v) setShown(selected ?? new Date());
        setOpen(v);
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} className="z-[10001] w-[17rem] p-0" onClick={(e) => e.stopPropagation()} data-date-picker>
        <button
          type="button"
          data-date-empty
          onClick={() => pick(null)}
          className="flex w-full items-center gap-3 border-b border-[var(--border-default)] px-3 py-2 text-left text-sm hover:bg-[var(--surface-hover)]"
        >
          <span className="min-w-0 flex-1 text-[var(--text-secondary)]">{emptyLabel ?? t('datePicker.noDate')}</span>
          <Check className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]', value && 'invisible')} />
        </button>
        <div className="p-2">
          <div className="mb-1 flex items-center justify-between">
            <button type="button" aria-label={t('datePicker.prevMonth')} className="rounded p-1 hover:bg-[var(--surface-hover)]" onClick={() => nav(-1)}>
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm font-medium" data-date-month>
              {title}
            </span>
            <button type="button" aria-label={t('datePicker.nextMonth')} className="rounded p-1 hover:bg-[var(--surface-hover)]" onClick={() => nav(1)}>
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-7 text-center text-xs text-[var(--text-tertiary)]">
            {weekdays.map((w, i) => (
              <span key={i} className="py-1">
                {w}
              </span>
            ))}
          </div>
          <div className="grid grid-cols-7 text-center text-sm">
            {days.map((d) => {
              const iso = toDateOnly(d);
              const isSel = iso === value?.slice(0, 10);
              return (
                <button
                  key={iso}
                  type="button"
                  data-date={iso}
                  aria-pressed={isSel}
                  onClick={() => pick(iso)}
                  className={cn(
                    'h-8 rounded-md tabular-nums hover:bg-[var(--surface-hover)]',
                    d.getMonth() !== month && 'text-[var(--text-tertiary)] opacity-60',
                    iso === today && !isSel && 'bg-[var(--surface-hover)] font-medium',
                    isSel && 'bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)] hover:bg-[var(--accent-cta-bg)]',
                  )}
                >
                  {d.getDate()}
                </button>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
