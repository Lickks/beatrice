/**
 * 看板卡片 / 列表行上的唤醒小标（照 Multica issue-agent-activity-indicator 的唤醒部分）：
 * 铃铛 + 第一条在等什么 + 「+N」；悬停列出最多 3 条（触发 · 唤醒谁）；平台暂停了的规则显示警示。
 *
 *   <WakeupCardCue issue={issue} />
 *
 * 一个团队空间共用一份数据：首次挂载时取 `wakeup-summaries` 与 `wakeups/paused`，收到 `wakeup:*` / `reset` 再取（300ms 内合并）。
 */
import { Bell, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { useConditionNames } from './useConditionNames';
import { describeTrigger, waitingText, type Wakeup } from './model';

export interface WakeupSummary {
  active_count: number;
  event_count: number;
  previews: Wakeup[];
}
interface Cues {
  summaries: Record<string, WakeupSummary>;
  paused: Set<string>;
}
interface Entry {
  data: Cues;
  listeners: Set<() => void>;
  loaded: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const EMPTY: Cues = { summaries: {}, paused: new Set() };
const entries = new Map<string, Entry>();

function entryOf(spaceId: string): Entry {
  let entry = entries.get(spaceId);
  if (!entry) {
    entry = { data: EMPTY, listeners: new Set(), loaded: false };
    entries.set(spaceId, entry);
  }
  return entry;
}

async function load(spaceId: string): Promise<void> {
  const entry = entryOf(spaceId);
  entry.loaded = true;
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
  const [summaries, paused] = await Promise.all([
    teamApi.get<Record<string, WakeupSummary>>(`${base}/wakeup-summaries`).catch(() => null),
    teamApi.get<{ issue_id: string }[]>(`${base}/wakeups/paused`).catch(() => []),
  ]);
  entry.data = {
    summaries: summaries ?? {},
    paused: new Set((Array.isArray(paused) ? paused : []).map((p) => p.issue_id)),
  };
  entry.listeners.forEach((fn) => fn());
}

function subscribe(spaceId: string, fn: () => void): () => void {
  const entry = entryOf(spaceId);
  entry.listeners.add(fn);
  return () => {
    entry.listeners.delete(fn);
    // 没人看了：数据留着，下次挂载先显示旧的再重取
    if (entry.listeners.size === 0) entry.loaded = false;
  };
}

/** 每张卡都收事件（preload 一路扇出，代价很小），同一空间 300ms 内只重取一次 */
function scheduleLoad(spaceId: string): void {
  const entry = entryOf(spaceId);
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => void load(spaceId), 300);
}

export function useWakeupCues(spaceId: string): Cues {
  const sub = useCallback((fn: () => void) => (spaceId ? subscribe(spaceId, fn) : () => {}), [spaceId]);
  const data = useSyncExternalStore(sub, () => (spaceId ? entryOf(spaceId).data : EMPTY));
  useEffect(() => {
    if (spaceId && !entryOf(spaceId).loaded) void load(spaceId);
  }, [spaceId]);
  useTeamEvents((e) => {
    if (spaceId && (e.type === 'reset' || e.type.startsWith('wakeup:'))) scheduleLoad(spaceId);
  });
  return data;
}

export function WakeupCardCue({ issue }: { issue: { id: string; space_id: string } }) {
  const { t } = useTranslation('teamWakeups');
  const names = useConditionNames();
  const { summaries, paused } = useWakeupCues(issue.space_id);
  const summary = summaries[issue.id];
  const first = summary?.previews[0];
  if (!first) {
    if (!paused.has(issue.id)) return null;
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--warning-fg)]" data-testid="wakeup-cue">
        <TriangleAlert className="h-3 w-3" aria-hidden />
        {t('wait.paused')}
      </span>
    );
  }
  const details = (
    <div className="space-y-1 text-left">
      <p className="font-medium">{t('wait.upcoming', { count: summary.active_count })}</p>
      {summary.previews.map((w) => (
        <p key={w.id}>
          {describeTrigger(t, w, names)} · {t('wake_agent', { agent: w.employee_name })}
        </p>
      ))}
    </div>
  );
  return (
    <Tip text={details} contentClassName="max-w-80">
      <span
        className="inline-flex min-w-0 shrink items-center gap-1 text-[11px] text-[var(--text-tertiary)]"
        data-testid="wakeup-cue"
      >
        <Bell className="h-3 w-3 shrink-0" aria-hidden />
        <span className="max-w-36 truncate">{waitingText(t, first, names)}</span>
        {summary.active_count > 1 && <span className="shrink-0 tabular-nums">+{summary.active_count - 1}</span>}
      </span>
    </Tip>
  );
}
