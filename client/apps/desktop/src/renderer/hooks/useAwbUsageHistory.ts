/**
 * useAwbUsageHistory — 设置 → 用量历史的数据 hook（AWB 产品模式）。
 *
 * 页面组件照搬上游，吃的是上游的 UsageHistoryPayload；数据源换成 Server 的
 * `personal_usage_history`：控制面汇总本人在所有节点的历史，迁移前后的用量连续展示，所以不走上游的本机库 + 跨设备同步。这里只做形状转换：
 *   - daily_by_engine_model → days / modelDaily / models（engine claude → claude-code）
 *   - task_daily / tasks → taskDaily / tasks。Server 会话对回本机会话：桌面建 Server 会话时
 *     title 填的就是桌面会话 id（chatTransport 的 session_create），再加上本机的 `awb:<sess>`
 *     绑定与 resume 标识兜底。对上了能点开，标题 / 上下文 / 供应商取本机当前值；对不上
 *     （别的电脑建的、本机删了）不可点，Server 的 title 是会话 id 或不存在时显示「历史会话」。
 *     供应商取 Server 记下的该会话最后一轮的认证模式：订阅按引擎显示 Anthropic / ChatGPT，
 *     网关显示 Beatrice；记这一项之前的老用量没有，显示「—」。
 * 本页只统计 token，金额字段一律填零。
 */

import { useCallback, useEffect, useState } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { zeroUsageMoney } from '../../shared/regionalMoney';
import type {
  UsageHistoryModel,
  UsageHistoryModelDay,
  UsageHistoryPayload,
  UsageHistoryTask,
} from './useUsageHistory';

/** Server 用量保留的最长窗口（个人历史接口的 days 上限）。 */
const HISTORY_DAYS = 280;
/** sessions:list 的上限；任务表只覆盖近 30 天，够用。 */
const LOCAL_SESSION_SCAN = 1000;
const LOCAL_TASK_DEVICE = 'local';
/** Server 认证模式的取值（awb_common.engine.engine_auth）。Codex 订阅复用同一个值。 */
const SUBSCRIPTION_AUTH_MODE = 'claude_subscription';
const GATEWAY_AUTH_MODE = 'gateway';
const SERVER_TASK_DEVICE = 'server';

type Raw = Record<string, unknown>;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function rows(v: unknown): Raw[] {
  return Array.isArray(v) ? v.filter((r): r is Raw => !!r && typeof r === 'object') : [];
}

export function localDayKey(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function agentKindOf(engine: string): UsageHistoryModelDay['agentKind'] {
  return engine === 'codex' ? 'codex' : 'claude-code';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function usageTaskProvider(engine: string, authMode: string): string | null {
  if (authMode === SUBSCRIPTION_AUTH_MODE) return engine === 'codex' ? 'ChatGPT' : 'Anthropic';
  if (authMode === GATEWAY_AUTH_MODE) return 'Beatrice';
  return null;
}

function findLocalSession(
  sessions: readonly Session[],
  serverSessionId: string,
  serverTitle: string,
  resumeId: string,
): Session | null {
  const marker = `awb:${serverSessionId}`;
  return (
    sessions.find(
      (s) =>
        s.id === serverTitle ||
        s.sdkSessionId === marker ||
        (!!resumeId && s.sdkSessionId === resumeId),
    ) ?? null
  );
}

/** 跨节点个人历史 + 本机会话 → 上游 UsageHistoryPayload。null = 不是用量载荷。 */
export function toUsageHistoryPayload(
  raw: unknown,
  sessions: readonly Session[],
  todayKey: string,
  now = Date.now(),
): UsageHistoryPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  if (!Array.isArray(r.daily_by_engine_model)) return null;
  const zero = zeroUsageMoney();

  const modelDaily: UsageHistoryModelDay[] = [];
  const dayTokens = new Map<string, number>();
  const models = new Map<string, UsageHistoryModel>();
  for (const row of rows(r.daily_by_engine_model)) {
    const day = str(row.day);
    if (!day) continue;
    const agentKind = agentKindOf(str(row.engine));
    const model = str(row.model) || 'unknown';
    const inputTokens = num(row.input_tokens);
    const outputTokens = num(row.output_tokens);
    const cacheReadTokens = num(row.cache_read_tokens);
    const cacheCreateTokens = num(row.cache_creation_tokens);
    const tokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
    modelDaily.push({
      day,
      agentKind,
      model,
      money: zero,
      apiMoney: zero,
      subscriptionEstimateMoney: zero,
      tokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreateTokens,
    });
    dayTokens.set(day, (dayTokens.get(day) ?? 0) + tokens);
    const key = `${agentKind}\u0000${model}`;
    const acc = models.get(key) ?? {
      agentKind,
      model,
      money: zero,
      estimatedMoney: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    };
    acc.inputTokens += inputTokens;
    acc.outputTokens += outputTokens;
    acc.cacheReadTokens += cacheReadTokens;
    acc.cacheCreateTokens += cacheCreateTokens;
    models.set(key, acc);
  }
  modelDaily.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const days = [...dayTokens.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, tokens]) => ({ day, money: zero, tokens }));

  const tasks: UsageHistoryTask[] = rows(r.tasks).flatMap((t) => {
    const sid = str(t.session_id);
    if (!sid) return [];
    const serverTitle = str(t.title);
    const local = findLocalSession(sessions, sid, serverTitle, str(t.resume_id));
    const lastActiveAt = Date.parse(str(t.last_active_at));
    return [
      {
        taskKey: sid,
        deviceId: local ? LOCAL_TASK_DEVICE : SERVER_TASK_DEVICE,
        sessionId: local?.id ?? sid,
        title: local?.title || (UUID_RE.test(serverTitle) ? '' : serverTitle),
        model: local?.model || str(t.model),
        provider: usageTaskProvider(str(t.engine), str(t.auth_mode)),
        contextTokens: local?.contextTokens ?? 0,
        contextWindow: local?.contextWindow ?? 0,
        lastActiveAt: Number.isFinite(lastActiveAt) ? lastActiveAt : 0,
      },
    ];
  });
  const taskDaily = rows(r.task_daily).flatMap((t) => {
    const day = str(t.day);
    const taskKey = str(t.session_id);
    return day && taskKey ? [{ day, taskKey, tokens: num(t.total_tokens) }] : [];
  });

  const todayTokens = dayTokens.get(todayKey) ?? 0;
  return {
    generatedAt: now,
    todayKey,
    days,
    modelDaily,
    models: [...models.values()],
    streak: { current: 0, longest: 0 },
    totals: {
      today: zero,
      last30Days: zero,
      last30DaysWithEstimatedValue: zero,
      last30DaysEstimatedValue: zero,
      todayTokens,
      last30DaysTokens: days.reduce((sum, d) => sum + d.tokens, 0),
    },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
    taskDaily,
    tasks,
  };
}

/**
 * 进页面拉一次。读不到（未配置 Server / 网络失败）时 history 保持 null、refreshing=false，
 * 页面走上游的「加载失败」态。
 */
export function useAwbUsageHistory(): {
  history: UsageHistoryPayload | null; refreshing: boolean; partial: boolean; retry: () => void;
} {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const [state, setState] = useState({
    history: null as UsageHistoryPayload | null, refreshing: true, partial: false,
  });
  useEffect(() => {
    let cancelled = false;
    setState((old) => ({ ...old, refreshing: true }));
    void (async () => {
      let history: UsageHistoryPayload | null = null;
      let partial = false;
      try {
        const api = window.electronAPI?.awb;
        const snap = await api?.get();
        if (api?.rpc && snap?.configured) {
          const [res, sessions] = await Promise.all([
            api.rpc('personal_usage_history', { days: HISTORY_DAYS }),
            sessionService.list(LOCAL_SESSION_SCAN, 'all').catch(() => [] as Session[]),
          ]);
          const raw = (res as { result?: unknown })?.result ?? res;
          history = toUsageHistoryPayload(raw, sessions, localDayKey(new Date()));
          if (!history) throw new Error('invalid usage history');
          partial = rows((raw as Raw)?.errors).length > 0;
        }
      } catch {
        partial = true;
      }
      if (!cancelled) setState((old) => ({
        history: history ?? old.history, refreshing: false, partial,
      }));
    })();
    return () => { cancelled = true; };
  }, [attempt]);
  return { ...state, retry };
}
