/**
 * AwbUsageSection — 设置页「用量和计费」tab，按 ZCode 使用统计页排布：
 * 时间范围切换、6 张统计卡、活跃热力图、按天堆叠柱、模型环图。
 */

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Flame, MessageSquare, RefreshCcw, Sparkles, CalendarDays, Users } from 'lucide-react';

import { cn } from '@/lib/utils';
import { formatCompactTokens } from '@/lib/usageFormat';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  useAwbOperatorUsage,
  type AwbOperatorUsage,
  type AwbOperatorUsageDailyModelPoint,
  type AwbOperatorUsageSeriesPoint,
} from '@/hooks/useAwbOperatorUsage';

const HEATMAP_DAYS = 280;
const HEAT_WEEKS = 40;
const HEAT_GAP = 4;
const MODEL_COLORS = ['#4C8DFF', '#3DDC97', '#A78BFA', '#F87171', '#FBBF24', '#22D3EE', '#FB7185'];
const HEAT_LEVELS = ['#2A2A2E', '#3B4A5C', '#4A6F99', '#5B8FC4', '#7EB6E8'];

type RangeDays = 7 | 30;

function formatZhTokens(n: number, locale: string): string {
  if (!locale.toLowerCase().startsWith('zh')) return formatCompactTokens(n);
  const abs = Math.abs(n);
  if (abs >= 100_000_000) return `${(n / 100_000_000).toFixed(1)}亿`;
  if (abs >= 10_000) return `${(n / 10_000).toFixed(1)}万`;
  return String(Math.round(n));
}

function formatInt(n: number): string {
  return new Intl.NumberFormat('en-US').format(Math.round(n));
}

function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y, (m ?? 1) - 1, d ?? 1);
  dt.setDate(dt.getDate() + delta);
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${dt.getFullYear()}-${mm}-${dd}`;
}

/** 周一=0 … 周日=6，热力图一列从上到下是一周。 */
function weekdayMon0(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return (new Date(y, (m ?? 1) - 1, d ?? 1).getDay() + 6) % 7;
}

function formatDayLabel(day: string, locale: string): string {
  const [y, m, d] = day.split('-').map(Number);
  if (locale.toLowerCase().startsWith('zh')) return `${m}月${d}日`;
  return `${m}/${d}`;
}

function formatAxisDay(day: string, locale: string): string {
  const [, m, d] = day.split('-').map(Number);
  if (locale.toLowerCase().startsWith('zh')) return `${m}月${d}日`;
  return `${m}/${d}`;
}

function activeDays(series: AwbOperatorUsageSeriesPoint[]): number {
  return series.filter((p) => p.turns > 0 || p.input_tokens + p.output_tokens > 0).length;
}

function currentStreak(series: AwbOperatorUsageSeriesPoint[]): number {
  let streak = 0;
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const p = series[i];
    const on = p.turns > 0 || p.input_tokens + p.output_tokens > 0;
    if (!on) break;
    streak += 1;
  }
  return streak;
}

function tokensOf(p: { input_tokens: number; output_tokens: number }): number {
  return p.input_tokens + p.output_tokens;
}

/** 网关路由后缀（如 [1m]）不参与分组，避免同一模型拆成两行。 */
function displayModel(id: string): string {
  return id.replace(/\[[^\]]*\]\s*$/, '') || id;
}

function StatCard({
  icon,
  label,
  value,
  hint,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="flex min-h-[92px] flex-col justify-between rounded-xl bg-[var(--surface-elevated)] px-4 py-3">
      <div className="flex items-center gap-1.5 text-11 text-[var(--text-tertiary)]">
        <span className="opacity-70">{icon}</span>
        <span>{label}</span>
      </div>
      <div>
        <p className="truncate text-[26px] font-semibold leading-8 tracking-[-0.03em] text-[var(--text-primary)] tabular-nums">
          {value}
        </p>
        {hint ? (
          <p className="mt-0.5 truncate text-11 leading-4 text-[var(--text-tertiary)]">{hint}</p>
        ) : null}
      </div>
    </div>
  );
}

function Heatmap({
  series,
  today,
  locale,
}: {
  series: AwbOperatorUsageSeriesPoint[];
  today: string;
  locale: string;
}) {
  const { t } = useTranslation();
  const byDay = useMemo(
    () => new Map(series.map((p) => [p.day, { tokens: tokensOf(p), turns: p.turns }])),
    [series],
  );
  const values = [...byDay.values()].map((v) => v.tokens).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) =>
    values.length ? values[Math.min(values.length - 1, Math.floor(p * values.length))] : 0;
  const thresholds: [number, number, number] = [q(0.25), q(0.5), q(0.75)];
  const levelOf = (n: number) => {
    if (n <= 0) return 0;
    if (n <= thresholds[0]) return 1;
    if (n <= thresholds[1]) return 2;
    if (n <= thresholds[2]) return 3;
    return 4;
  };

  const start = shiftDay(today, -((HEAT_WEEKS - 1) * 7 + weekdayMon0(today)));
  const cols: string[][] = [];
  let cursor = start;
  for (let c = 0; c < HEAT_WEEKS; c += 1) {
    const col: string[] = [];
    for (let r = 0; r < 7; r += 1) {
      col.push(cursor);
      cursor = shiftDay(cursor, 1);
    }
    cols.push(col);
  }

  return (
    <div className="rounded-xl bg-[var(--surface-elevated)] px-4 py-4">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-13 font-medium text-[var(--text-primary)]">
          {t('awbUsage.heatmap.title')}
        </h3>
        <div className="flex items-center gap-1.5 text-10 text-[var(--text-tertiary)]">
          <span>{t('awbUsage.heatmap.less')}</span>
          {HEAT_LEVELS.map((c) => (
            <span key={c} className="h-2.5 w-2.5 rounded-[2px]" style={{ background: c }} />
          ))}
          <span>{t('awbUsage.heatmap.more')}</span>
        </div>
      </div>
      <div
        className="grid w-full overflow-visible"
        style={{
          gridTemplateColumns: `repeat(${HEAT_WEEKS}, minmax(0, 1fr))`,
          gap: HEAT_GAP,
        }}
      >
        {cols.map((col) => (
          <div key={col[0]} className="grid grid-rows-7 overflow-visible" style={{ gap: HEAT_GAP }}>
            {col.map((day) => {
              const cell = byDay.get(day) ?? { tokens: 0, turns: 0 };
              const level = levelOf(cell.tokens);
              const swatch = (
                <span
                  className="block aspect-square w-full rounded-[3px] transition-[transform,box-shadow] duration-150 hover:z-10 hover:scale-125 hover:shadow-[0_0_0_1px_rgba(255,255,255,0.55)]"
                  style={{
                    background: HEAT_LEVELS[level],
                  }}
                />
              );
              return (
                <Tip
                  key={day}
                  delay={150}
                  text={
                    <span className="whitespace-nowrap">
                      {t('awbUsage.heatmap.tip', {
                        date: formatDayLabel(day, locale),
                        tokens: formatZhTokens(cell.tokens, locale),
                        turns: cell.turns,
                      })}
                    </span>
                  }
                >
                  {swatch}
                </Tip>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

function StackedBars({
  series,
  dailyByModel,
  models,
  locale,
  range,
}: {
  series: AwbOperatorUsageSeriesPoint[];
  dailyByModel: AwbOperatorUsageDailyModelPoint[];
  models: { model: string; color: string }[];
  locale: string;
  range: RangeDays;
}) {
  const { t } = useTranslation();
  const byDayModel = useMemo(() => {
    const map = new Map<string, Map<string, number>>();
    for (const row of dailyByModel) {
      let inner = map.get(row.day);
      if (!inner) {
        inner = new Map();
        map.set(row.day, inner);
      }
      const name = displayModel(row.model);
      inner.set(name, (inner.get(name) ?? 0) + row.total_tokens);
    }
    return map;
  }, [dailyByModel]);
  const max = Math.max(
    1,
    ...series.map((p) => tokensOf(p)),
  );
  const zoomed = range === 7;
  const axisDays = new Set([1, 6, 11, 16, 17, 22, 27]);
  const axis30 = series.filter((p, i) => {
    const n = Number(p.day.slice(8));
    return axisDays.has(n) || i === 0 || i === series.length - 1;
  });
  const axis7 = series.slice(-7);
  const count = Math.max(series.length, 1);
  const trackPct = zoomed ? (count / 7) * 100 : 100;
  const shiftPct = zoomed ? ((count - 7) / count) * 100 : 0;

  return (
    <div className="rounded-xl bg-[var(--surface-elevated)] px-4 py-4">
      <h3 className="text-13 font-medium text-[var(--text-primary)]">
        {t('awbUsage.trend.title')}
      </h3>
      <div className="mt-3 overflow-hidden rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] px-3 pb-2 pt-4">
        <div
          className="flex h-44 items-end will-change-transform"
          style={{
            width: `${trackPct}%`,
            gap: zoomed ? 16 : 3,
            transform: `translateX(-${shiftPct}%)`,
            transition:
              'width 520ms cubic-bezier(0.22, 1, 0.36, 1), transform 520ms cubic-bezier(0.22, 1, 0.36, 1), gap 520ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          {series.map((p) => {
            const total = tokensOf(p);
            const segs = models
              .map((m) => ({
                model: m.model,
                color: m.color,
                tokens: byDayModel.get(p.day)?.get(m.model) ?? 0,
              }))
              .filter((s) => s.tokens > 0);
            const leftover =
              total - segs.reduce((sum, s) => sum + s.tokens, 0);
            if (leftover > 0) {
              segs.push({ model: 'other', color: '#6B7280', tokens: leftover });
            }
            const height = Math.max(total > 0 ? 4 : 0, Math.round((total / max) * 160));
            return (
              <Tip
                key={p.day}
                delay={150}
                text={
                  <div className="flex min-w-[180px] flex-col gap-1.5">
                    <div className="text-12 font-medium">
                      {t('awbUsage.trend.tipHead', {
                        date: formatDayLabel(p.day, locale),
                        tokens: formatZhTokens(total, locale),
                      })}
                    </div>
                    {segs.map((s) => (
                      <div key={s.model} className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 text-11">
                        <span
                          className="h-3.5 w-[3px] shrink-0 rounded-full"
                          style={{ background: s.color }}
                        />
                        <span className="min-w-0 truncate">{s.model}</span>
                        <span className="shrink-0 pl-3 text-right tabular-nums">
                          {formatInt(s.tokens)}
                        </span>
                      </div>
                    ))}
                  </div>
                }
              >
                <div className="flex h-full min-w-0 flex-1 flex-col items-center justify-end">
                  <div
                    className="mt-auto flex w-full flex-col-reverse overflow-hidden rounded-sm"
                    style={{
                      height,
                      transition: 'height 520ms cubic-bezier(0.22, 1, 0.36, 1)',
                    }}
                  >
                    {segs.map((s) => (
                      <div
                        key={s.model}
                        style={{
                          height: `${total > 0 ? (s.tokens / total) * 100 : 0}%`,
                          background: s.color,
                        }}
                      />
                    ))}
                  </div>
                </div>
              </Tip>
            );
          })}
        </div>
        <div className="relative mt-2 h-4">
          <div
            className="absolute inset-0 flex justify-between text-10 text-[var(--text-tertiary)] transition-opacity duration-300"
            style={{ opacity: zoomed ? 0 : 1 }}
          >
            {axis30.map((p) => (
              <span key={p.day} className="shrink-0 whitespace-nowrap tabular-nums">
                {formatAxisDay(p.day, locale)}
              </span>
            ))}
          </div>
          <div
            className="absolute inset-0 flex justify-between text-10 text-[var(--text-tertiary)] transition-opacity duration-300"
            style={{ opacity: zoomed ? 1 : 0 }}
          >
            {axis7.map((p) => (
              <span key={p.day} className="shrink-0 whitespace-nowrap tabular-nums">
                {formatAxisDay(p.day, locale)}
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
        {models.map((m) => (
          <div key={m.model} className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
            <span className="h-2.5 w-2.5 rounded-[3px]" style={{ background: m.color }} />
            <span className="truncate">{m.model}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function polar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function donutSlice(
  cx: number,
  cy: number,
  inner: number,
  outer: number,
  start: number,
  end: number,
): string {
  const [x1, y1] = polar(cx, cy, outer, start);
  const [x2, y2] = polar(cx, cy, outer, end);
  const [x3, y3] = polar(cx, cy, inner, end);
  const [x4, y4] = polar(cx, cy, inner, start);
  const large = end - start > 180 ? 1 : 0;
  return [
    `M ${x1} ${y1}`,
    `A ${outer} ${outer} 0 ${large} 1 ${x2} ${y2}`,
    `L ${x3} ${y3}`,
    `A ${inner} ${inner} 0 ${large} 0 ${x4} ${y4}`,
    'Z',
  ].join(' ');
}

function Donut({
  models,
  total,
  locale,
}: {
  models: { model: string; tokens: number; color: string; pct: number }[];
  total: number;
  locale: string;
}) {
  const { t } = useTranslation();
  const [hoverModel, setHoverModel] = useState<string | null>(null);
  const hovered = models.find((m) => m.model === hoverModel) ?? null;
  const gap = models.length > 1 ? 3.2 : 0;
  const usable = Math.max(0, 360 - gap * models.length);
  let cursor = 0;
  return (
    <div className="rounded-xl bg-[var(--surface-elevated)] px-4 py-4">
      <h3 className="text-13 font-medium text-[var(--text-primary)]">
        {t('awbUsage.models.title')}
      </h3>
      <div className="mt-3 flex flex-col gap-5 sm:flex-row sm:items-center">
        <div className="relative mx-auto h-[168px] w-[168px] shrink-0 overflow-visible">
          <svg viewBox="0 0 120 120" className="h-full w-full overflow-visible">
            {models.map((m) => {
              const sweep = (m.pct / 100) * usable;
              const start = cursor + gap / 2;
              const end = start + sweep;
              cursor += sweep + gap;
              return (
                <path
                  key={m.model}
                  d={donutSlice(60, 60, 34, 50, start, end)}
                  fill={m.color}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoverModel(m.model)}
                  onMouseLeave={() => setHoverModel(null)}
                />
              );
            })}
          </svg>
          {hovered ? (
            <div className="pointer-events-none absolute left-1/2 top-[18%] z-20 -translate-x-1/2 -translate-y-1/2 rounded-lg border border-[var(--cmd-palette-border)] bg-[var(--tooltip-bg)] px-2.5 py-1.5 text-[var(--tooltip-text)] shadow-lg">
              <p className="flex items-center gap-1.5 whitespace-nowrap text-12 font-medium">
                <span
                  className="h-3.5 w-[3px] shrink-0 rounded-full"
                  style={{ background: hovered.color }}
                />
                {hovered.model}
              </p>
              <p className="whitespace-nowrap pl-[14px] text-11 text-[var(--text-tertiary)]">
                {t('awbUsage.models.tip', {
                  tokens: formatZhTokens(hovered.tokens, locale),
                  pct: hovered.pct,
                })}
              </p>
            </div>
          ) : null}
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
            <p className="text-[15px] font-semibold tabular-nums leading-5 text-[var(--text-primary)]">
              {formatZhTokens(total, locale)}
            </p>
            <p className="text-[10px] text-[var(--text-tertiary)]">tokens</p>
          </div>
        </div>
        <div className="min-w-0 flex-1 divide-y divide-[var(--border-default)]">
          {models.map((m) => (
            <div key={m.model} className="flex items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: m.color }} />
                  <p className="truncate text-13 font-medium text-[var(--text-primary)]">{m.model}</p>
                </div>
                <p className="ml-[18px] mt-0.5 text-11 text-[var(--text-tertiary)]">
                  {formatZhTokens(m.tokens, locale)} tokens
                </p>
              </div>
              <span className="shrink-0 text-13 tabular-nums text-[var(--text-secondary)]">
                {m.pct}%
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function AwbUsageSection() {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [range, setRange] = useState<RangeDays>(30);
  const { data, status, error, refetch } = useAwbOperatorUsage(true, HEATMAP_DAYS);

  const windowed = useMemo(() => {
    if (!data) return null;
    const series = data.series.slice(-range);
    const days = new Set(series.map((p) => p.day));
    const dailyByModel = data.dailyByModel.filter((p) => days.has(p.day));
    const modelMap = new Map<string, number>();
    for (const row of dailyByModel) {
      const name = displayModel(row.model);
      modelMap.set(name, (modelMap.get(name) ?? 0) + row.total_tokens);
    }
    const ranked = [...modelMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([model, tokens], i) => ({
        model,
        tokens,
        color: MODEL_COLORS[i % MODEL_COLORS.length],
      }));
    const totalTokens = series.reduce((sum, p) => sum + tokensOf(p), 0);
    const models = ranked.map((m) => ({
      ...m,
      pct: totalTokens > 0 ? Math.round((m.tokens / totalTokens) * 100) : 0,
    }));
    const top = models[0] ?? null;
    return {
      series,
      dailyByModel,
      models,
      totalTokens,
      top,
      sessions: series.reduce((sum, p) => sum + p.sessions, 0),
      turns: series.reduce((sum, p) => sum + p.turns, 0),
      active: activeDays(series),
      streak: currentStreak(data.series),
    };
  }, [data, range]);

  if (status === 'loading' && !data) {
    return (
      <div className="flex min-h-[240px] items-center justify-center">
        <Spinner size={18} />
      </div>
    );
  }

  if (status === 'error' && !data) {
    return (
      <div className="rounded-xl bg-[var(--surface-elevated)] px-5 py-6">
        <p className="text-12 leading-5 text-[var(--text-secondary)]">{t('awbUsage.unavailable')}</p>
        {error ? <p className="mt-1 truncate text-10 text-[var(--text-tertiary)]">{error}</p> : null}
      </div>
    );
  }

  if (status === 'idle' || !data || !windowed) {
    return (
      <div className="rounded-xl bg-[var(--surface-elevated)] px-5 py-6">
        <p className="text-12 leading-5 text-[var(--text-secondary)]">{t('awbUsage.notConfigured')}</p>
      </div>
    );
  }

  const today = (() => {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${now.getFullYear()}-${mm}-${dd}`;
  })();

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[22px] font-semibold leading-7 tracking-[-0.03em] text-[var(--text-primary)]">
            {t('awbUsage.page.title')}
          </h2>
          <p className="mt-1 text-12 text-[var(--text-tertiary)]">{t('awbUsage.page.rangeLabel')}</p>
        </div>
        <div className="inline-flex rounded-full border border-[var(--border-default)] p-0.5">
          {([7, 30] as const).map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setRange(d)}
              className={cn(
                'h-7 rounded-full px-3 text-11 font-medium transition-colors duration-300',
                range === d
                  ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
                  : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
              )}
            >
              {t(d === 7 ? 'awbUsage.page.last7' : 'awbUsage.page.last30')}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <StatCard
          icon={<Flame size={13} />}
          label={t('awbUsage.cards.tokens')}
          value={formatZhTokens(windowed.totalTokens, locale)}
        />
        <StatCard
          icon={<Users size={13} />}
          label={t('awbUsage.cards.sessions')}
          value={formatInt(windowed.sessions)}
        />
        <StatCard
          icon={<MessageSquare size={13} />}
          label={t('awbUsage.cards.turns')}
          value={formatInt(windowed.turns)}
        />
        <StatCard
          icon={<CalendarDays size={13} />}
          label={t('awbUsage.cards.activeDays')}
          value={formatInt(windowed.active)}
        />
        <StatCard
          icon={<CalendarDays size={13} />}
          label={t('awbUsage.cards.streak')}
          value={formatInt(windowed.streak)}
        />
        <StatCard
          icon={<Sparkles size={13} />}
          label={t('awbUsage.cards.topModel')}
          value={windowed.top?.model ?? '—'}
          hint={
            windowed.top
              ? t('awbUsage.cards.topShare', { pct: windowed.top.pct })
              : undefined
          }
        />
      </div>

      <Heatmap series={data.series} today={today} locale={locale} />
      <StackedBars
        series={data.series.slice(-30)}
        dailyByModel={data.dailyByModel}
        models={windowed.models}
        locale={locale}
        range={range}
      />
      <Donut models={windowed.models} total={windowed.totalTokens} locale={locale} />

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => refetch()}
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-default)] px-3 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover-soft)]"
        >
          <RefreshCcw size={13} />
          {t('awbUsage.refresh')}
        </button>
      </div>
    </div>
  );
}

export type { AwbOperatorUsage };
