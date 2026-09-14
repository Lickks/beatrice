/**
 * AwbUsageSection — 设置页「用量和计费」tab，按 ZCode 使用统计页排布：
 * 时间范围切换、6 张统计卡、活跃热力图、按天堆叠柱、模型环图。
 */

import React, { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Flame, MessageSquare, RefreshCcw, Sparkles, CalendarDays, Users } from 'lucide-react';

import { cn } from '@/lib/utils';
import { formatCompactTokens } from '@/lib/usageFormat';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  emptyAwbOperatorUsage,
  useAwbOperatorUsage,
  usageTokenTotal,
  type AwbOperatorUsage,
  type AwbOperatorUsageDailyModelPoint,
  type AwbOperatorUsageSeriesPoint,
  type AwbUsageTokenBuckets,
} from '@/hooks/useAwbOperatorUsage';

const HEATMAP_DAYS = 280;
const HEAT_WEEKS = 40;
const HEAT_GAP = 4;
const MODEL_COLORS = ['#4C8DFF', '#3DDC97', '#A78BFA', '#F87171', '#FBBF24', '#22D3EE', '#FB7185'];
/** 环形图/堆叠柱最多摆几个独立模型，多出来的合并成一份「其他」，避免配色撞色和环上出现一堆几乎不可见的窄缝。 */
const MODEL_SLOTS = 5;
const OTHER_MODEL_COLOR = '#6B7280';
/**
 * 页内图表浮层统一跟主题走。--tooltip-bg 是全 app 通用的深底气泡、两套主题同值，
 * 叠在浅色卡片上既不像浮层，次级文字（亮色 #6B6B67）压深底只有 1.98:1 根本读不清；
 * 换成主题面之后次级文字亮色 5.25:1、暗色 9.16:1，两套主题都过 4.5:1。
 * 正文一律用 --text-tertiary：本主题里它才是「卡片上的次级信息」档（--text-secondary
 * 亮 3.49:1 / 暗 3.28:1，压卡片上反而不达标）。
 */
const THEME_POPOVER_CLASS =
  'border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-xl';
/** 「其他」浮层最多列几个成员，多出来的收成一行计数，避免浮层长过环图本身。 */
const OTHER_MEMBER_ROWS = 6;
/** 空格走 --surface-chip，亮色浅灰 / 暗色深灰，禁止再写死暗色空格。 */
const HEAT_INK = '#5B8FC4';
const HEAT_MIX = [0.28, 0.48, 0.7, 1];

function heatFill(level: number): string {
  if (level <= 0) return 'var(--surface-chip)';
  const mix = HEAT_MIX[Math.min(level, HEAT_MIX.length) - 1] * 100;
  return `color-mix(in srgb, ${HEAT_INK} ${mix}%, var(--surface-chip))`;
}

type RangeDays = 1 | 7 | 30;

const RANGE_LABEL_KEY: Record<RangeDays, string> = {
  1: 'awbUsage.page.today',
  7: 'awbUsage.page.last7',
  30: 'awbUsage.page.last30',
};

/** 小时桶 key 形如 "2026-08-28 09"；日桶是 "2026-08-28"。 */
export function isHourKey(key: string): boolean {
  return key.includes(' ');
}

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

function formatPct1(n: number): string {
  return n.toFixed(1);
}

/** 把份额收成一位小数，且合计 100.0，避免整数四舍五入后饼图停在 99%。 */
function roundSharesToPct1(tokens: number[]): number[] {
  const total = tokens.reduce((sum, n) => sum + n, 0);
  if (total <= 0) return tokens.map(() => 0);
  const exact = tokens.map((n) => (n / total) * 100);
  const tenths = exact.map((p) => Math.floor(p * 10 + 1e-9));
  const remain = 1000 - tenths.reduce((sum, n) => sum + n, 0);
  const ranked = exact.map((p, i) => ({ i, frac: p * 10 - tenths[i] }));
  const out = [...tenths];
  if (remain > 0) {
    ranked.sort((a, b) => b.frac - a.frac || tokens[b.i] - tokens[a.i]);
    for (let k = 0; k < remain; k += 1) out[ranked[k % ranked.length].i] += 1;
  } else if (remain < 0) {
    ranked.sort((a, b) => a.frac - b.frac || tokens[a.i] - tokens[b.i]);
    for (let k = 0; k < -remain; k += 1) out[ranked[k % ranked.length].i] -= 1;
  }
  return out.map((n) => n / 10);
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

export function formatDayLabel(day: string, locale: string): string {
  if (isHourKey(day)) {
    const [date, hour] = day.split(' ');
    const [, m, d] = date.split('-').map(Number);
    if (locale.toLowerCase().startsWith('zh')) return `${m}月${d}日 ${Number(hour)}时`;
    return `${m}/${d} ${hour}:00`;
  }
  const [, m, d] = day.split('-').map(Number);
  if (locale.toLowerCase().startsWith('zh')) return `${m}月${d}日`;
  return `${m}/${d}`;
}

export function monthLabel(monthKey: string, locale: string): string {
  const m = Number(monthKey.split('-')[1]);
  if (locale.toLowerCase().startsWith('zh')) return `${m}月`;
  return new Date(2000, m - 1, 1).toLocaleString(locale, { month: 'short' });
}

/** 热力图每一列按它第一天所属的月份归段,给月份轴用。 */
export function monthSegments(cols: string[][]): { key: string; start: number; span: number }[] {
  const out: { key: string; start: number; span: number }[] = [];
  cols.forEach((col, i) => {
    const key = col[0].slice(0, 7);
    const last = out[out.length - 1];
    if (last && last.key === key) last.span += 1;
    else out.push({ key, start: i, span: 1 });
  });
  return out;
}

export function formatAxisDay(day: string, locale: string): string {
  if (isHourKey(day)) {
    const hour = day.split(' ')[1];
    return locale.toLowerCase().startsWith('zh') ? `${Number(hour)}时` : `${hour}:00`;
  }
  const [, m, d] = day.split('-').map(Number);
  if (locale.toLowerCase().startsWith('zh')) return `${m}月${d}日`;
  return `${m}/${d}`;
}

function hasUsage(p: AwbOperatorUsageSeriesPoint): boolean {
  return p.turns > 0 || usageTokenTotal(p) > 0;
}

function activeDays(series: AwbOperatorUsageSeriesPoint[]): number {
  return series.filter(hasUsage).length;
}

function currentStreak(series: AwbOperatorUsageSeriesPoint[]): number {
  let streak = 0;
  for (let i = series.length - 1; i >= 0; i -= 1) {
    if (!hasUsage(series[i])) break;
    streak += 1;
  }
  return streak;
}

function tokensOf(p: AwbUsageTokenBuckets): number {
  return usageTokenTotal(p);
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

  const cols = useMemo(() => {
    let cursor = shiftDay(today, -((HEAT_WEEKS - 1) * 7 + weekdayMon0(today)));
    const out: string[][] = [];
    for (let c = 0; c < HEAT_WEEKS; c += 1) {
      const col: string[] = [];
      for (let r = 0; r < 7; r += 1) {
        col.push(cursor);
        cursor = shiftDay(cursor, 1);
      }
      out.push(col);
    }
    return out;
  }, [today]);

  const months = useMemo(() => monthSegments(cols), [cols]);

  const gridRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ day: string; x: number; y: number } | null>(null);
  const handleCellOver = (e: React.MouseEvent<HTMLDivElement>) => {
    const cell = (e.target as HTMLElement).closest?.('[data-day]') as HTMLElement | null;
    const grid = gridRef.current;
    const day = cell?.dataset.day;
    if (!cell || !grid || !day) return;
    const c = cell.getBoundingClientRect();
    const g = grid.getBoundingClientRect();
    setHover({ day, x: c.left - g.left + c.width / 2, y: c.top - g.top });
  };

  return (
    <div className="rounded-xl bg-[var(--surface-elevated)] px-4 py-4">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-13 font-medium text-[var(--text-primary)]">
          {t('awbUsage.heatmap.title')}
        </h3>
        <div className="flex items-center gap-1.5 text-10 text-[var(--text-tertiary)]">
          <span>{t('awbUsage.heatmap.less')}</span>
          {[0, 1, 2, 3, 4].map((level) => (
            <span key={level} className="h-2.5 w-2.5 rounded-[2px]" style={{ background: heatFill(level) }} />
          ))}
          <span>{t('awbUsage.heatmap.more')}</span>
        </div>
      </div>
      {/*
       * 280 个格子共用一个 tooltip:hover 事件在网格上做委托,只用 data-day 定位。
       * 原先每格包一层 <Tip>(内部展开成 Provider + Root + Trigger + Content),
       * 280 格 ≈ 1120 个组件,整页挂载实测 504ms,其中 277ms 花在这里。
       */}
      <div
        ref={gridRef}
        className="relative grid w-full overflow-visible"
        style={{
          gridTemplateColumns: `repeat(${HEAT_WEEKS}, minmax(0, 1fr))`,
          gap: HEAT_GAP,
        }}
        onMouseOver={handleCellOver}
        onMouseLeave={() => setHover(null)}
      >
        {cols.map((col) => (
          <div key={col[0]} className="grid grid-rows-7 overflow-visible" style={{ gap: HEAT_GAP }}>
            {col.map((day) => (
              <span
                key={day}
                data-day={day}
                className="block aspect-square w-full rounded-[3px] transition-[transform,box-shadow] duration-150 hover:z-10 hover:scale-125 hover:shadow-[0_0_0_1px_color-mix(in_srgb,var(--text-primary)_28%,transparent)]"
                style={{ background: heatFill(levelOf((byDay.get(day)?.tokens ?? 0))) }}
              />
            ))}
          </div>
        ))}
        {hover ? (
          <div
            role="tooltip"
            className={cn(
              'pointer-events-none absolute z-[60] -translate-x-1/2 -translate-y-full select-none whitespace-nowrap rounded-xl px-2.5 py-1.5 text-13 leading-snug animate-fade-in',
              THEME_POPOVER_CLASS,
            )}
            style={{ left: hover.x, top: hover.y - 6 }}
          >
            {t('awbUsage.heatmap.tip', {
              date: formatDayLabel(hover.day, locale),
              tokens: formatZhTokens(byDay.get(hover.day)?.tokens ?? 0, locale),
              turns: byDay.get(hover.day)?.turns ?? 0,
            })}
          </div>
        ) : null}
      </div>
      {/* 月份轴:同一套列模板,每个月落在它自己那几列的起点 */}
      <div
        className="mt-2 grid w-full"
        style={{
          gridTemplateColumns: `repeat(${HEAT_WEEKS}, minmax(0, 1fr))`,
          gap: HEAT_GAP,
        }}
      >
        {months.map((m) => (
          <span
            key={m.key}
            className="truncate text-10 leading-4 text-[var(--text-tertiary)]"
            style={{ gridColumn: `${m.start + 1} / span ${m.span}` }}
          >
            {monthLabel(m.key, locale)}
          </span>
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
  hourly,
}: {
  series: AwbOperatorUsageSeriesPoint[];
  dailyByModel: AwbOperatorUsageDailyModelPoint[];
  models: { model: string; color: string }[];
  locale: string;
  hourly: boolean;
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
  const visible = series;
  const max = Math.max(1, ...visible.map((p) => tokensOf(p)));
  const zoomed = visible.length <= 7;
  const plotGridStyle = {
    gridTemplateColumns: `repeat(${visible.length}, minmax(0, 1fr))`,
    columnGap: zoomed ? 18 : 6,
  };

  return (
    <div className="rounded-xl bg-[var(--surface-elevated)] px-4 py-4">
      <h3 className="text-13 font-medium text-[var(--text-primary)]">
        {t(hourly ? 'awbUsage.trend.titleHourly' : 'awbUsage.trend.title')}
      </h3>
      <div className="mt-3 rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] px-3 pb-2 pt-4">
        <div
          key={`${hourly}-${visible.length}`}
          className="grid h-44 items-end"
          style={plotGridStyle}
        >
          {visible.map((p, index) => {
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
              segs.push({ model: t('awbUsage.models.other'), color: OTHER_MODEL_COLOR, tokens: leftover });
            }
            const height = Math.max(total > 0 ? 6 : 0, Math.round((total / max) * 160));
            return (
              <Tip
                key={p.day}
                delay={150}
                contentClassName={THEME_POPOVER_CLASS}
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
                <div className="flex h-full w-full flex-col items-center justify-end">
                  <div
                    className="mt-auto w-full origin-bottom overflow-hidden rounded-sm"
                    style={{
                      height,
                      transformOrigin: 'bottom',
                      animation: `awbBarIn 520ms cubic-bezier(0.16, 1, 0.3, 1) ${index * 18}ms both`,
                    }}
                  >
                    <div className="flex h-full w-full flex-col-reverse">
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
                </div>
              </Tip>
            );
          })}
        </div>
        <div
          className="mt-2 grid text-10 text-[var(--text-tertiary)]"
          style={plotGridStyle}
        >
          {visible.map((p, i) => {
            const show =
              zoomed || i === 0 || i === visible.length - 1 || i % 5 === 0;
            return (
              <span
                key={p.day}
                className="whitespace-nowrap text-center tabular-nums"
              >
                {show ? formatAxisDay(p.day, locale) : ''}
              </span>
            );
          })}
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

/** 环形图半径/间隙比例照抄 ZCode(innerRadius 56% · outerRadius 86% · paddingAngle 2deg),viewBox 半边长 60。 */
const DONUT_INNER_R = 60 * 0.56;
const DONUT_OUTER_R = 60 * 0.86;
const DONUT_GAP_DEG = 2;
const DONUT_STROKE = 'var(--surface-elevated)';
/**
 * 描边必须定宽:viewBox 半边长 60 而环图显示 224/256px,不写 non-scaling-stroke 时
 * strokeWidth 是按 viewBox 单位再放大 1.87~2.13 倍的,同一份代码在两个断点下缝宽还不一样。
 * 定宽 2px 才是 ZCode 的实参(strokeWidth 2),缝宽也不再随尺寸漂。
 * 只用于多片;单片走闭合 <circle>,不设描边(见下方扇区)。
 */
const DONUT_STROKE_WIDTH = 2;

type DonutModel = { model: string; tokens: number; color: string; pct: number; isOther?: boolean };
/** 占比是最后一步才算出来的，聚合阶段只有前三项。 */
type RankedModel = Omit<DonutModel, 'pct'>;

function Donut({
  models,
  otherMembers,
  total,
  locale,
}: {
  models: DonutModel[];
  /** 合进「其他」那一片的具体模型,hover 灰色扇区时列出来。 */
  otherMembers: { model: string; tokens: number }[];
  total: number;
  locale: string;
}) {
  const { t } = useTranslation();
  const [hoverModel, setHoverModel] = useState<string | null>(null);
  const hovered = models.find((m) => m.model === hoverModel) ?? null;
  const hoveredMembers = hovered?.isOther ? otherMembers : [];
  const shownMembers = hoveredMembers.slice(0, OTHER_MEMBER_ROWS);
  const restMembers = hoveredMembers.length - shownMembers.length;
  const gap = models.length > 1 ? DONUT_GAP_DEG : 0;
  const usable = Math.max(0, 360 - gap * models.length);
  let cursor = 0;
  return (
    <div className="rounded-xl bg-[var(--surface-elevated)] px-4 py-4">
      <h3 className="text-13 font-medium text-[var(--text-primary)]">
        {t('awbUsage.models.title')}
      </h3>
      <div className="mt-3 flex flex-col gap-5 sm:flex-row sm:items-center">
        <div className="relative mx-auto h-56 w-56 shrink-0 overflow-visible md:h-64 md:w-64">
          <svg viewBox="0 0 120 120" className="h-full w-full overflow-visible">
            {models.length === 0 ? (
              <path
                d={donutSlice(60, 60, DONUT_INNER_R, DONUT_OUTER_R, 0, 359.9)}
                fill="var(--surface-chip)"
              />
            ) : null}
            {models.map((m) => {
              const share = total > 0 ? m.tokens / total : 0;
              const sweep = share * usable;
              const start = cursor + gap / 2;
              const single = models.length === 1;
              const end = start + (single ? Math.min(sweep, 359.9) : sweep);
              cursor += sweep + gap;
              const hit = {
                className: 'cursor-pointer',
                onMouseEnter: () => setHoverModel(m.model),
                onMouseLeave: () => setHoverModel(null),
              };
              // 只有一片时整圈用闭合的 <circle> 画。SVG 的弧命令起终点重合会整段
              // 不渲染，所以弧线只能画到 359.9 度；那 0.1 度的切口本身看不见，但描边
              // 会从两侧各吃一半、把它撑成一道约 1.8px 的缝。<circle> 没有切口，
              // 描边只是它自己的环宽，不随 viewBox 缩放。
              if (single) {
                return (
                  <circle
                    key={m.model}
                    cx={60}
                    cy={60}
                    r={(DONUT_INNER_R + DONUT_OUTER_R) / 2}
                    fill="none"
                    stroke={m.color}
                    strokeWidth={DONUT_OUTER_R - DONUT_INNER_R}
                    {...hit}
                  />
                );
              }
              return (
                <path
                  key={m.model}
                  d={donutSlice(60, 60, DONUT_INNER_R, DONUT_OUTER_R, start, end)}
                  fill={m.color}
                  stroke={DONUT_STROKE}
                  strokeWidth={DONUT_STROKE_WIDTH}
                  vectorEffect="non-scaling-stroke"
                  {...hit}
                />
              );
            })}
          </svg>
          {hovered ? (
            <div
              data-testid="usage-model-tip"
              className={cn(
                'pointer-events-none absolute left-1/2 top-[18%] z-20 max-w-[240px] -translate-x-1/2 -translate-y-1/2 rounded-lg px-2.5 py-1.5',
                THEME_POPOVER_CLASS,
              )}
            >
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
                  pct: formatPct1(hovered.pct),
                })}
              </p>
              {shownMembers.length > 0 ? (
                // 成员不给色块:它们在环上共用那片灰色,配各自的调色板颜色会让人去环上找。
                <div className="mt-1 flex flex-col gap-0.5 border-t border-[var(--border-default)] pt-1 pl-[14px]">
                  {shownMembers.map((m) => (
                    <p
                      key={m.model}
                      className="flex items-baseline justify-between gap-3 text-11 text-[var(--text-tertiary)]"
                    >
                      <span className="min-w-0 truncate">{m.model}</span>
                      <span className="shrink-0 tabular-nums">{formatZhTokens(m.tokens, locale)}</span>
                    </p>
                  ))}
                  {restMembers > 0 ? (
                    <p className="text-11 text-[var(--text-tertiary)]">
                      {t('awbUsage.models.otherMore', { count: restMembers })}
                    </p>
                  ) : null}
                </div>
              ) : null}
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
          {models.length === 0 ? (
            <p className="py-2.5 text-12 leading-5 text-[var(--text-tertiary)]">
              {t('awbUsage.empty')}
            </p>
          ) : null}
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
                {formatPct1(m.pct)}%
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const BAR_IN_STYLE = `
@keyframes awbBarIn {
  from { transform: scaleY(0); opacity: 0.2; }
  to { transform: scaleY(1); opacity: 1; }
}
`;

export function AwbUsageSection() {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [range, setRange] = useState<RangeDays>(1);
  const { data, status, error, refetch, isRefreshing } = useAwbOperatorUsage(
    true,
    HEATMAP_DAYS,
  );
  const fallback = useMemo(() => emptyAwbOperatorUsage(HEATMAP_DAYS), []);
  // 读不到用量（Server 502 / 未配置）时不清空页面，用零值快照把骨架和 0 显示出来。
  const view = data ?? fallback;

  const windowed = useMemo(() => {
    const series = view.series.slice(-range);
    const days = new Set(series.map((p) => p.day));
    const dailyByModel = view.dailyByModel.filter((p) => days.has(p.day));
    const modelMap = new Map<string, number>();
    for (const row of dailyByModel) {
      const name = displayModel(row.model);
      modelMap.set(name, (modelMap.get(name) ?? 0) + row.total_tokens);
    }
    const sorted = [...modelMap.entries()]
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1]);
    const kept = sorted.length > MODEL_SLOTS ? sorted.slice(0, MODEL_SLOTS - 1) : sorted;
    const otherMembers = sorted.slice(kept.length).map(([model, tokens]) => ({ model, tokens }));
    const otherTokens = otherMembers.reduce((sum, m) => sum + m.tokens, 0);
    const ranked: RankedModel[] = kept.map(([model, tokens], i) => ({
      model,
      tokens,
      color: MODEL_COLORS[i % MODEL_COLORS.length],
    }));
    if (otherTokens > 0) {
      ranked.push({
        model: t('awbUsage.models.other'),
        tokens: otherTokens,
        color: OTHER_MODEL_COLOR,
        isOther: true,
      });
    }
    const totalTokens = series.reduce((sum, p) => sum + tokensOf(p), 0);
    const modelTokens = ranked.reduce((sum, m) => sum + m.tokens, 0);
    const shareTotal = modelTokens > 0 ? modelTokens : totalTokens;
    const pcts = roundSharesToPct1(ranked.map((m) => m.tokens));
    const models = ranked.map((m, i) => ({
      ...m,
      pct: shareTotal > 0 ? pcts[i] : 0,
    }));
    const top = models[0] ?? null;
    return {
      series,
      dailyByModel,
      models,
      otherMembers,
      totalTokens,
      top,
      sessions: series.reduce((sum, p) => sum + p.sessions, 0),
      turns: series.reduce((sum, p) => sum + p.turns, 0),
      active: activeDays(series),
      streak: currentStreak(view.series),
    };
  }, [view, range, t]);

  if (status === 'loading' && !data) {
    return (
      <div className="flex min-h-[240px] items-center justify-center">
        <Spinner size={18} />
      </div>
    );
  }

  const notice =
    status === 'error'
      ? { text: t('awbUsage.unavailable'), detail: error }
      : status === 'idle'
        ? { text: t('awbUsage.notConfigured'), detail: null }
        : null;

  const today = (() => {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${now.getFullYear()}-${mm}-${dd}`;
  })();

  return (
    <div className="flex flex-col gap-5">
      <style>{BAR_IN_STYLE}</style>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[22px] font-semibold leading-7 tracking-[-0.03em] text-[var(--text-primary)]">
            {t('awbUsage.page.title')}
          </h2>
          <p className="mt-1 text-12 text-[var(--text-tertiary)]">{t('awbUsage.page.rangeLabel')}</p>
        </div>
        <div className="inline-flex rounded-full border border-[var(--border-default)] p-0.5">
          {([1, 7, 30] as const).map((d) => (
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
              {t(RANGE_LABEL_KEY[d])}
            </button>
          ))}
        </div>
      </div>

      {notice ? (
        <div className="flex items-start gap-3 rounded-xl bg-[var(--surface-elevated)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-12 leading-5 text-[var(--text-secondary)]">{notice.text}</p>
            {notice.detail ? (
              <p className="mt-0.5 truncate text-10 leading-4 text-[var(--text-tertiary)]">
                {notice.detail}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => refetch()}
            disabled={isRefreshing}
            aria-busy={isRefreshing}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-default)] px-3 text-11 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover-soft)] disabled:opacity-45"
          >
            <Spinner icon={RefreshCcw} size={12} spinning={isRefreshing} />
            {t('awbUsage.refresh')}
          </button>
        </div>
      ) : null}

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
              ? t('awbUsage.cards.topShare', { pct: formatPct1(windowed.top.pct) })
              : undefined
          }
        />
      </div>

      <Heatmap series={view.series} today={today} locale={locale} />
      <StackedBars
        series={range === 1 ? view.hourly : windowed.series}
        dailyByModel={range === 1 ? view.hourlyByModel : windowed.dailyByModel}
        models={windowed.models}
        locale={locale}
        hourly={range === 1}
      />
      <Donut
        models={windowed.models}
        otherMembers={windowed.otherMembers}
        total={windowed.models.reduce((sum, m) => sum + m.tokens, 0) || windowed.totalTokens}
        locale={locale}
      />

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => refetch()}
          disabled={isRefreshing}
          aria-busy={isRefreshing}
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-default)] px-3 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover-soft)] disabled:opacity-45"
        >
          <Spinner icon={RefreshCcw} size={13} spinning={isRefreshing} />
          {t('awbUsage.refresh')}
        </button>
      </div>
    </div>
  );
}

export type { AwbOperatorUsage };
