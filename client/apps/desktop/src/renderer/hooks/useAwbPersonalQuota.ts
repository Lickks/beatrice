import { useSyncExternalStore } from 'react';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { TeamEvent } from '@/features/team/events';
import {
  getAwbUsageGeneration,
  isAwbUsageConfigured,
  watchAwbUsageIdentity,
} from './awbUsageIdentity';

export interface AwbPersonalQuotaWindow {
  used: number;
  limit: number;
  utilization: number;
  resetsAt: number | null;
}

const POLL_MS = 180_000;
// 节点每 10 秒扫描一次引擎用量，回合结束的通知可能早于记账。
const POST_TURN_READ_MS = 12_000;
const RESET_RETRY_MS = 5_000;
const RESET_RETRY_WINDOW_MS = 60_000;
const listeners = new Set<() => void>();
let snapshot: AwbPersonalQuotaWindow | null = null;
let watchingEvents = false;
let reading = false;
const emptyStatus = { failed: false, refreshing: false };
let status = emptyStatus;
let readStartedAt = -Infinity;
let nextReadAt = 0;
let postTurnReadAt = Infinity;
let remainingPostTurnReads = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function getSnapshot(): AwbPersonalQuotaWindow | null {
  return snapshot;
}

function getEmptySnapshot(): null {
  return null;
}

function publish(next: AwbPersonalQuotaWindow | null): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function setReadStatus(failed: boolean, refreshing: boolean): void {
  if (status.failed === failed && status.refreshing === refreshing) return;
  status = { failed, refreshing };
  for (const listener of listeners) listener();
}

function parseStatus(raw: unknown): AwbPersonalQuotaWindow | null {
  const { limit, used, resetsAt } = raw as Partial<AwbPersonalQuotaWindow>;
  if (limit === null) return null;
  if (
    typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0 ||
    typeof used !== 'number' || !Number.isFinite(used) || used < 0 ||
    (resetsAt !== null && (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0))
  ) {
    throw new Error('Invalid personal quota status');
  }
  return { limit, used, resetsAt, utilization: used / limit * 100 };
}

function scheduleRead(): void {
  clearTimeout(timer);
  if (
    reading || listeners.size === 0 || !isAwbUsageConfigured() ||
    document.visibilityState === 'hidden'
  ) return;
  const resetAt = (snapshot?.resetsAt ?? 0) * 1000;
  // 过点后仍拿到旧档，或查询失败时，在有限时间里再确认几次。
  const resetReadAt = readStartedAt < resetAt ? resetAt : readStartedAt + RESET_RETRY_MS;
  const resetDeadline = resetAt > 0 && resetReadAt <= resetAt + RESET_RETRY_WINDOW_MS
    ? resetReadAt
    : Infinity;
  const dueAt = Math.min(nextReadAt, postTurnReadAt, resetDeadline);
  const delay = dueAt - Date.now();
  if (delay > 0) {
    timer = setTimeout(scheduleRead, delay);
  } else {
    void readQuota();
  }
}

async function readQuota(): Promise<void> {
  const owner = getAwbUsageGeneration();
  reading = true;
  setReadStatus(status.failed, true);
  readStartedAt = Date.now();
  nextReadAt = readStartedAt + POLL_MS;
  if (postTurnReadAt <= readStartedAt) {
    remainingPostTurnReads -= 1;
    postTurnReadAt = remainingPostTurnReads > 0 ? readStartedAt + POST_TURN_READ_MS : Infinity;
  }
  try {
    const response = await window.electronAPI.awb.rpc('quota_status', {});
    if (owner === getAwbUsageGeneration()) {
      publish(parseStatus(response.result));
      setReadStatus(false, false);
    }
  } catch {
    if (owner === getAwbUsageGeneration()) setReadStatus(true, false);
  } finally {
    if (owner === getAwbUsageGeneration()) {
      reading = false;
      scheduleRead();
    }
  }
}

function refreshAfterTurn(): void {
  const now = Date.now();
  if (!reading) nextReadAt = now;
  postTurnReadAt = now + POST_TURN_READ_MS;
  remainingPostTurnReads = 2;
  scheduleRead();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!watchingEvents) {
    watchingEvents = true;
    watchAwbUsageIdentity(() => {
      reading = false;
      readStartedAt = -Infinity;
      nextReadAt = 0;
      postTurnReadAt = Infinity;
      remainingPostTurnReads = 0;
      setReadStatus(false, false);
      publish(null);
      scheduleRead();
    });
    // 设置页会卸载额度入口。继续接收回合通知，返回时再取数。
    window.electronAPI?.maker?.onEvent?.((payload, ownerStamp?: unknown) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if ((payload as { refreshAwbPersonalQuota?: boolean } | null)?.refreshAwbPersonalQuota === true)
        refreshAfterTurn();
    });
    // 团队私人对话在控制面运行。它的终态事件只推给这次对话的用户。
    window.electronAPI?.team?.onEvent?.((raw, ownerStamp?: unknown) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      const event = raw as TeamEvent<{ chat_id?: string }> | null;
      if (
        event?.payload?.chat_id &&
        (event.type === 'run:completed' || event.type === 'run:failed' || event.type === 'run:cancelled')
      ) refreshAfterTurn();
    });
  }
  if (listeners.size === 1) {
    document.addEventListener('visibilitychange', scheduleRead);
    scheduleRead();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      document.removeEventListener('visibilitychange', scheduleRead);
      clearTimeout(timer);
    }
  };
}

const subscribeDisabled = () => () => {};

/** 侧栏和会话底栏共用节点账本，按当前登录账号和节点隔离。 */
export function useAwbPersonalQuota(enabled: boolean): AwbPersonalQuotaWindow | null {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    enabled ? getSnapshot : getEmptySnapshot,
    getEmptySnapshot,
  );
}


export function useAwbPersonalQuotaStatus(enabled: boolean): typeof emptyStatus {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    () => enabled ? status : emptyStatus,
    () => emptyStatus,
  );
}

export function retryAwbPersonalQuota(): void {
  nextReadAt = Date.now();
  scheduleRead();
}
