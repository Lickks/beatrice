/**
 * 任务的运行时间线（照 Multica issue-run-timeline）：侧栏的迷你费用柱和「运行记录」弹窗画的全是这里算出来的数，
 * 组件只管把数映射成像素。数据全来自 `run_view`（每次运行自带 usage / model / 各时间点），不另取接口。
 * 没有用量记录的运行是「没数」，不是「免费」；还在跑的运行费用结束前是 0。
 */
import type { TeamRun } from '../types';
import { hasUsage, runStartMs, runTokens } from './runTime';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE = new Set(['queued', 'dispatched', 'waiting_local_directory', 'running']);

/** 单次运行要占整个任务费用的这个比例以上，累计图才点名它；比例太小时点名只是在指一堆差不多的小步骤里的噪声 */
const PEAK_MIN_SHARE = 0.15;

export interface TimelineRun {
  run: TeamRun;
  startMs: number;
  /** 结束时间；还在跑的取 now */
  endMs: number;
  active: boolean;
  cost: number;
  /** 有用量记录（false = 没数，画虚线而不是 $0） */
  priced: boolean;
  tokens: number;
  /** 真正开始工作到结束；没开始过 / 还在跑的是 null */
  workedMs: number | null;
  /** 这次运行结束时任务的累计费用 */
  costSoFar: number;
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface CostShare {
  key: string;
  cost: number;
}

export interface RunTimeline {
  /** 最早的在前 */
  runs: TimelineRun[];
  totalCost: number;
  pricedCount: number;
  tokens: TokenTotals;
  /** 已结束运行的工作时长之和 */
  agentMs: number;
  /** 第一次开始到最后一次结束（还有在跑的算到 now） */
  elapsedMs: number;
  failedCount: number;
  cancelledCount: number;
  activeCount: number;
  /** 每次已结束运行完成后的累计费用，按完成先后 */
  cumulative: { t: number; cost: number }[];
  maxRunCost: number;
  /** 单次花得最多、且够显眼的那次 */
  peak: TimelineRun | null;
  costByEmployee: CostShare[];
  costByModel: CostShare[];
}

const sortShares = (m: Map<string, number>): CostShare[] => [...m].map(([key, cost]) => ({ key, cost })).sort((a, b) => b.cost - a.cost);

export function buildRunTimeline(all: readonly TeamRun[], nowMs: number): RunTimeline {
  const runs: TimelineRun[] = [];
  for (const run of all) {
    const active = ACTIVE.has(run.status);
    if (!active && !TERMINAL.has(run.status)) continue;
    const startMs = runStartMs(run);
    if (startMs == null) continue;
    const done = run.completed_at ? Date.parse(run.completed_at) : NaN;
    const endMs = active ? Math.max(nowMs, startMs) : Math.max(Number.isNaN(done) ? startMs : done, startMs);
    const started = run.started_at ? Date.parse(run.started_at) : NaN;
    runs.push({
      run,
      startMs,
      endMs,
      active,
      cost: run.usage?.cost_usd ?? 0,
      priced: hasUsage(run),
      tokens: run.usage ? runTokens(run.usage) : 0,
      workedMs: active || Number.isNaN(started) ? null : Math.max(0, endMs - started),
      costSoFar: 0,
    });
  }
  runs.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const tokens: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const byEmployee = new Map<string, number>();
  const byModel = new Map<string, number>();
  let totalCost = 0;
  let pricedCount = 0;
  let agentMs = 0;
  let maxRunCost = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let activeCount = 0;
  for (const r of runs) {
    if (r.priced && r.run.usage) {
      const u = r.run.usage;
      totalCost += r.cost;
      pricedCount += 1;
      maxRunCost = Math.max(maxRunCost, r.cost);
      tokens.input += u.input_tokens;
      tokens.output += u.output_tokens;
      tokens.cacheRead += u.cache_read_tokens;
      tokens.cacheWrite += u.cache_creation_tokens;
      tokens.total += r.tokens;
      byEmployee.set(r.run.employee_name, (byEmployee.get(r.run.employee_name) ?? 0) + r.cost);
      if (r.run.model) byModel.set(r.run.model, (byModel.get(r.run.model) ?? 0) + r.cost);
    }
    if (r.workedMs != null) agentMs += r.workedMs;
    if (r.run.status === 'failed') failedCount += 1;
    else if (r.run.status === 'cancelled') cancelledCount += 1;
    else if (r.active) activeCount += 1;
  }

  // 累计费用按完成先后叠加（同一时刻的运行按开始先后）
  const cumulative: { t: number; cost: number }[] = [];
  let acc = 0;
  for (const r of runs.filter((x) => !x.active && x.priced).sort((a, b) => a.endMs - b.endMs || a.startMs - b.startMs)) {
    acc += r.cost;
    r.costSoFar = acc;
    cumulative.push({ t: r.endMs, cost: acc });
  }
  const peak = runs.reduce<TimelineRun | null>((best, r) => (r.priced && (!best || r.cost > best.cost) ? r : best), null);

  return {
    runs,
    totalCost,
    pricedCount,
    tokens,
    agentMs,
    elapsedMs: runs.length ? Math.max(...runs.map((r) => r.endMs)) - runs[0].startMs : 0,
    failedCount,
    cancelledCount,
    activeCount,
    cumulative,
    maxRunCost,
    peak: peak && totalCost > 0 && peak.cost / totalCost >= PEAK_MIN_SHARE && pricedCount > 1 ? peak : null,
    costByEmployee: sortShares(byEmployee),
    costByModel: sortShares(byModel),
  };
}

/** 迷你柱的最少 / 最多柱数（照 Multica 的 MIN_BAR_SLOTS / MAX_BAR_SLOTS）：运行少时留空位，多了只画最近的 */
export const MIN_BAR_SLOTS = 20;
export const MAX_BAR_SLOTS = 30;

/** 迷你柱的高度占比：按单次最高费用定比例，没数的 / 零费用的给个小桩 */
export function barRatio(r: TimelineRun, maxRunCost: number): number {
  return r.priced && maxRunCost > 0 ? r.cost / maxRunCost : 0;
}
