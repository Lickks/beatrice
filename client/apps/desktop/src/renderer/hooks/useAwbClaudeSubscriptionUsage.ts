/**
 * useAwbClaudeSubscriptionUsage — 节点共享 Claude 订阅余量。
 *
 * 桌面不持有订阅票；节点 RPC `claude_subscription_usage` 代查
 * GET /api/oauth/usage，只回百分比和重置时间。网关模式 reason=gateway。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  ClaudeExtraUsageSnapshot,
  ClaudeMyQuotaWindow,
  ClaudeScopedUsageWindow,
  ClaudeSubscriptionUsageSnapshot,
  ClaudeUsageWindow,
} from '../../shared/claudeSubscriptionUsage';

export type AwbClaudeSubscriptionUsageState = {
  snapshot: ClaudeSubscriptionUsageSnapshot | null;
  available: boolean;
  reason: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  refresh: (force?: boolean) => void;
};

const POLL_MS = 180_000;

function finiteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseWindow(v: unknown): ClaudeUsageWindow | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const rec = v as Record<string, unknown>;
  const utilization = finiteNumber(rec.utilization);
  if (utilization === null) return null;
  const resetsAt = finiteNumber(rec.resetsAt);
  const severity = typeof rec.severity === 'string' ? rec.severity : null;
  return {
    utilization,
    resetsAt: resetsAt === null ? null : Math.floor(resetsAt),
    severity,
  };
}

function parseExtraUsage(v: unknown): ClaudeExtraUsageSnapshot | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const rec = v as Record<string, unknown>;
  const isEnabled = rec.isEnabled === true;
  const utilization = finiteNumber(rec.utilization);
  const usedCredits = finiteNumber(rec.usedCredits);
  const monthlyLimit = finiteNumber(rec.monthlyLimit);
  if (!isEnabled && utilization === null && usedCredits === null) return null;
  return {
    isEnabled,
    utilization,
    usedCredits,
    monthlyLimit,
  };
}

/** 个人 token 额度：窗口形状 + used/limit；缺任一必需字段就当没配额度。 */
function parseMyQuota(v: unknown): ClaudeMyQuotaWindow | null {
  const window = parseWindow(v);
  if (!window || !v || typeof v !== 'object') return null;
  const rec = v as Record<string, unknown>;
  const used = finiteNumber(rec.used);
  const limit = finiteNumber(rec.limit);
  if (used === null || limit === null || limit <= 0) return null;
  return { ...window, used, limit };
}

export function parseAwbClaudeSubscriptionUsage(raw: unknown): {
  snapshot: ClaudeSubscriptionUsageSnapshot | null;
  available: boolean;
  reason: string | null;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { snapshot: null, available: false, reason: 'error' };
  }
  const rec = raw as Record<string, unknown>;
  const available = rec.available === true;
  const reason = typeof rec.reason === 'string' ? rec.reason : null;
  const myQuota = parseMyQuota(rec.myQuota);
  if (!available) {
    // 网关模式 / 订阅不可用时订阅窗口没有，但个人额度照样要显示。
    if (!myQuota) return { snapshot: null, available: false, reason };
    return {
      available: true,
      reason,
      snapshot: {
        fiveHour: null,
        sevenDay: null,
        scoped: [],
        myQuota,
        extraUsage: null,
        subscriptionType: null,
        source: 'awb-token-quota',
        updatedAt: Date.now(),
      },
    };
  }
  const fiveHour = parseWindow(rec.fiveHour);
  const sevenDay = parseWindow(rec.sevenDay);
  const scoped: ClaudeScopedUsageWindow[] = Array.isArray(rec.scoped)
    ? rec.scoped.flatMap((item) => {
        const window = parseWindow(item);
        if (!window || !item || typeof item !== 'object' || Array.isArray(item)) return [];
        const displayName = (item as { modelDisplayName?: unknown }).modelDisplayName;
        if (typeof displayName !== 'string' || !displayName.trim()) return [];
        const modelId = (item as { modelId?: unknown }).modelId;
        return [
          {
            ...window,
            modelDisplayName: displayName.trim(),
            modelId: typeof modelId === 'string' ? modelId : null,
          },
        ];
      })
    : [];
  if (!fiveHour && !sevenDay && scoped.length === 0 && !myQuota) {
    return { snapshot: null, available: false, reason: reason ?? 'empty' };
  }
  const updatedAt = finiteNumber(rec.updatedAt);
  return {
    available: true,
    reason: null,
    snapshot: {
      fiveHour,
      sevenDay,
      scoped,
      myQuota,
      extraUsage: parseExtraUsage(rec.extraUsage),
      subscriptionType: typeof rec.subscriptionType === 'string' ? rec.subscriptionType : null,
      source: typeof rec.source === 'string' ? rec.source : 'oauth-endpoint',
      updatedAt,
    },
  };
}

export function useAwbClaudeSubscriptionUsage(
  enabled: boolean,
): AwbClaudeSubscriptionUsageState {
  const [snapshot, setSnapshot] = useState<ClaudeSubscriptionUsageSnapshot | null>(null);
  const [available, setAvailable] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  const [status, setStatus] = useState<AwbClaudeSubscriptionUsageState['status']>('idle');
  const [tick, setTick] = useState(0);
  const forceRef = useRef(false);
  const requestIdRef = useRef(0);

  const refresh = useCallback((force = false) => {
    forceRef.current = force;
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setSnapshot(null);
      setAvailable(false);
      setReason(null);
      setStatus('idle');
      return undefined;
    }
    const requestId = ++requestIdRef.current;
    let cancelled = false;
    setStatus((prev) => (prev === 'ready' ? prev : 'loading'));
    void (async () => {
      try {
        const api = window.electronAPI?.awb;
        if (!api?.rpc) {
          throw new Error('AWB bridge unavailable');
        }
        const snap = await api.get();
        if (!snap?.configured) {
          if (cancelled || requestId !== requestIdRef.current) return;
          setSnapshot(null);
          setAvailable(false);
          setReason('unconfigured');
          setStatus('idle');
          return;
        }
        const force = forceRef.current;
        forceRef.current = false;
        const res = await api.rpc(
          'claude_subscription_usage',
          force ? { force: true } : {},
        );
        const raw = (res as { result?: unknown })?.result ?? res;
        if (cancelled || requestId !== requestIdRef.current) return;
        const parsed = parseAwbClaudeSubscriptionUsage(raw);
        setSnapshot(parsed.snapshot);
        setAvailable(parsed.available);
        setReason(parsed.reason);
        setStatus('ready');
      } catch (e) {
        if (cancelled || requestId !== requestIdRef.current) return;
        setSnapshot(null);
        setAvailable(false);
        setReason(e instanceof Error ? e.message : 'error');
        setStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, tick]);

  useEffect(() => {
    if (!enabled) return undefined;
    const timer = window.setInterval(() => {
      forceRef.current = false;
      setTick((n) => n + 1);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled]);

  return { snapshot, available, reason, status, refresh };
}
