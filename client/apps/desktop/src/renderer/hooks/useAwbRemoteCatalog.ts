/**
 * useAwbRemoteCatalog — fetch Beatrice Server model_list / agent_capabilities
 * when the active session is bound to remoteHostId === 'awb'.
 *
 * Mirrors useDeviceProviders' cache+inflight pattern but talks AWB RPC, not device-link.
 */

import { useCallback, useEffect, useState } from 'react';

import {
  fallbackAwbRemoteCatalog,
  parseAwbRemoteCatalog,
  type AwbRemoteCatalog,
} from '../../shared/awbRemoteCatalog';
import { isAwbRemoteHostId } from '../../shared/awbProfile';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode';
import { createLogger } from '@/lib/logger';

const log = createLogger('useAwbRemoteCatalog');

const CACHE_TTL_MS = 60_000;
let cache: AwbRemoteCatalog | null = null;
let cacheUpdatedAt = 0;
let inflight: Promise<AwbRemoteCatalog> | null = null;
let gen = 0;
/** 最近一次拉取失败的原因；缓存里存的是兜底目录时靠它如实告诉用户读取失败。 */
let lastError: string | null = null;
const listeners = new Set<(event: AwbCatalogEvent) => void>();

export type AwbCatalogEvent =
  | { status: 'loading' }
  | { status: 'ready'; catalog: AwbRemoteCatalog }
  | { status: 'error'; error: string; catalog: AwbRemoteCatalog };

function notify(event: AwbCatalogEvent): void {
  for (const l of listeners) l(event);
}

async function fetchCatalog(): Promise<AwbRemoteCatalog> {
  if (cache && Date.now() - cacheUpdatedAt < CACHE_TTL_MS) return cache;
  if (inflight) return inflight;
  const startGen = gen;
  const api = window.electronAPI?.awb;
  if (!api?.rpc) {
    const fb = fallbackAwbRemoteCatalog();
    cache = fb;
    cacheUpdatedAt = Date.now();
    return fb;
  }
  const p = (async () => {
    try {
      // Prefer agent_capabilities (camelCase models + permissionModes).
      let result: unknown;
      try {
        const caps = await api.rpc('agent_capabilities', { agent: 'claude-code' });
        result = (caps as { result?: unknown })?.result ?? caps;
      } catch {
        const list = await api.rpc('model_list', {});
        result = (list as { result?: unknown })?.result ?? list;
      }
      const catalog = parseAwbRemoteCatalog(result);
      if (startGen === gen) {
        cache = catalog;
        cacheUpdatedAt = Date.now();
        inflight = null;
        lastError = null;
        notify({ status: 'ready', catalog });
      }
      return catalog;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn('AWB catalog fetch failed, using fallback', { err: msg });
      const catalog = fallbackAwbRemoteCatalog();
      if (startGen === gen) {
        cache = catalog;
        cacheUpdatedAt = Date.now();
        inflight = null;
        lastError = msg;
        notify({ status: 'error', error: msg, catalog });
      }
      return catalog;
    }
  })();
  inflight = p;
  notify({ status: 'loading' });
  return p;
}

export function evictAwbRemoteCatalog(): void {
  gen += 1;
  cache = null;
  cacheUpdatedAt = 0;
  inflight = null;
  lastError = null;
}

export function prefetchAwbRemoteCatalog(): void {
  void fetchCatalog().catch(() => {
    /* notified */
  });
}

export interface UseAwbRemoteCatalogResult {
  /** True when remoteHostId is AWB and catalog should drive selectors. */
  active: boolean;
  providers: AwbRemoteCatalog['providers'];
  capabilities: AwbRemoteCatalog['capabilities'] | null;
  defaultModel: string | null;
  loading: boolean;
  error: string | null;
  source: string | null;
  authMode: string | null;
  /** 丢掉缓存重新拉一次目录，供「读取失败 → 刷新」这类入口调用。 */
  refetch: () => void;
}

export function useAwbRemoteCatalog(
  remoteHostId?: string | null,
): UseAwbRemoteCatalogResult {
  const active = remoteHostId === undefined ? isAwbProductModeEnabled() : isAwbRemoteHostId(remoteHostId);
  const [catalog, setCatalog] = useState<AwbRemoteCatalog | null>(() =>
    active ? cache : null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(() => (active ? lastError : null));

  useEffect(() => {
    if (!active) {
      setCatalog(null);
      setLoading(false);
      setError(null);
      return undefined;
    }
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = (): void => {
      if (refreshTimer) clearTimeout(refreshTimer);
      if (!cacheUpdatedAt) return;
      const delay = Math.max(0, cacheUpdatedAt + CACHE_TTL_MS - Date.now());
      refreshTimer = setTimeout(() => {
        void fetchCatalog().finally(scheduleRefresh);
      }, delay);
    };
    const onEvent = (event: AwbCatalogEvent): void => {
      if (event.status === 'loading') {
        setLoading(true);
        return;
      }
      if (event.status === 'error') {
        setCatalog(event.catalog);
        setLoading(false);
        setError(event.error);
        scheduleRefresh();
        return;
      }
      setCatalog(event.catalog);
      setLoading(false);
      setError(null);
      scheduleRefresh();
    };
    listeners.add(onEvent);
    if (cache) {
      setCatalog(cache);
      const expired = Date.now() - cacheUpdatedAt >= CACHE_TTL_MS;
      setLoading(expired);
      setError(lastError);
      if (expired) {
        void fetchCatalog().then((c) => {
          setCatalog(c);
          setLoading(false);
        });
      } else {
        scheduleRefresh();
      }
    } else {
      setLoading(true);
      void fetchCatalog().then((c) => {
        setCatalog(c);
        setLoading(false);
        scheduleRefresh();
      });
    }
    return () => {
      listeners.delete(onEvent);
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [active]);

  const refetch = useCallback(() => {
    if (!active) return;
    evictAwbRemoteCatalog();
    setLoading(true);
    setError(null);
    void fetchCatalog()
      .then((c) => {
        setCatalog(c);
        setError(lastError);
      })
      .finally(() => setLoading(false));
  }, [active]);

  return {
    active,
    providers: catalog?.providers ?? [],
    capabilities: catalog?.capabilities ?? null,
    defaultModel: catalog?.defaultModel ?? null,
    loading,
    error,
    source: catalog?.source ?? null,
    authMode: catalog?.authMode ?? null,
    refetch,
  };
}
