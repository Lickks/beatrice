/**
 * useAwbRemoteCatalog — fetch Beatrice Server model_list / agent_capabilities
 * when the active session is bound to the AWB remote host (isAwbRemoteHostId).
 *
 * Mirrors useDeviceProviders' cache+inflight pattern but talks AWB RPC, not device-link.
 *
 * 缓存按 agent 分 key(见 `entries` Map)——Claude 与 Codex 的模型目录、权限档、
 * effort 档完全不同,共用一份缓存会把其中一个引擎的目录污染成另一个的(实际发生过:
 * 早期实现把 `agent_capabilities` 写死成 'claude-code',AWB 下 Codex 会话读到的
 * 是 Claude 的能力快照)。调用方不传 agent 时回落 'claude-code',与历史行为一致。
 */

import { useCallback, useEffect, useState } from 'react';

import {
  fallbackAwbRemoteCatalog,
  parseAwbRemoteCatalog,
  toAwbCatalogAgent,
  type AwbCatalogAgent,
  type AwbRemoteCatalog,
} from '../../shared/awbRemoteCatalog';
import { isAwbRemoteHostId } from '../../shared/awbProfile';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode';
import { createLogger } from '@/lib/logger';

const log = createLogger('useAwbRemoteCatalog');

const CACHE_TTL_MS = 60_000;
/** 调用方不指定 agent 时的回落值,与历史上写死的 'claude-code' 保持一致。 */
const DEFAULT_AGENT: AwbCatalogAgent = 'claude-code';

export type AwbCatalogEvent =
  | { status: 'loading' }
  | { status: 'ready'; catalog: AwbRemoteCatalog }
  | { status: 'error'; error: string; catalog: AwbRemoteCatalog };

interface CatalogCacheEntry {
  cache: AwbRemoteCatalog | null;
  cacheUpdatedAt: number;
  inflight: Promise<AwbRemoteCatalog> | null;
  gen: number;
  /** 最近一次拉取失败的原因；缓存里存的是兜底目录时靠它如实告诉用户读取失败。 */
  lastError: string | null;
  listeners: Set<(event: AwbCatalogEvent) => void>;
}

/** 每个 agent 一份独立缓存条目,惰性创建。 */
const entries = new Map<AwbCatalogAgent, CatalogCacheEntry>();

function entryFor(agent: AwbCatalogAgent): CatalogCacheEntry {
  let entry = entries.get(agent);
  if (!entry) {
    entry = {
      cache: null,
      cacheUpdatedAt: 0,
      inflight: null,
      gen: 0,
      lastError: null,
      listeners: new Set(),
    };
    entries.set(agent, entry);
  }
  return entry;
}

function notify(entry: CatalogCacheEntry, event: AwbCatalogEvent): void {
  for (const l of entry.listeners) l(event);
}

async function fetchCatalog(agent: AwbCatalogAgent, force = false): Promise<AwbRemoteCatalog> {
  const entry = entryFor(agent);
  if (!force && entry.cache && Date.now() - entry.cacheUpdatedAt < CACHE_TTL_MS) return entry.cache;
  if (entry.inflight) return entry.inflight;
  const startGen = entry.gen;
  const api = window.electronAPI?.awb;
  if (!api?.rpc) {
    const fb = fallbackAwbRemoteCatalog(agent);
    entry.cache = fb;
    entry.cacheUpdatedAt = Date.now();
    return fb;
  }
  const hadCache = entry.cache != null;
  const p = (async () => {
    try {
      // Prefer agent_capabilities (camelCase models + permissionModes).
      let result: unknown;
      try {
        const caps = await api.rpc('agent_capabilities', { agent });
        result = (caps as { result?: unknown })?.result ?? caps;
      } catch {
        const list = await api.rpc('model_list', {});
        result = (list as { result?: unknown })?.result ?? list;
      }
      const catalog = parseAwbRemoteCatalog(result, agent);
      if (startGen === entry.gen) {
        entry.cache = catalog;
        entry.cacheUpdatedAt = Date.now();
        entry.inflight = null;
        entry.lastError = null;
        notify(entry, { status: 'ready', catalog });
      }
      return catalog;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn('AWB catalog fetch failed, using fallback', { err: msg, agent });
      const catalog = fallbackAwbRemoteCatalog(agent);
      if (startGen === entry.gen) {
        entry.cache = catalog;
        entry.cacheUpdatedAt = Date.now();
        entry.inflight = null;
        entry.lastError = msg;
        notify(entry, { status: 'error', error: msg, catalog });
      }
      return catalog;
    }
  })();
  entry.inflight = p;
  if (!hadCache) notify(entry, { status: 'loading' });
  return p;
}

/** 不传 agent 时清空全部引擎的缓存;传了只清那一个。 */
export function evictAwbRemoteCatalog(agent?: AwbCatalogAgent | null): void {
  const targets = agent ? [entries.get(agent)].filter((e): e is CatalogCacheEntry => !!e) : [...entries.values()];
  for (const entry of targets) {
    entry.gen += 1;
    entry.cache = null;
    entry.cacheUpdatedAt = 0;
    entry.inflight = null;
    entry.lastError = null;
  }
}

export function prefetchAwbRemoteCatalog(agent: AwbCatalogAgent = DEFAULT_AGENT): void {
  void fetchCatalog(agent).catch(() => {
    /* notified */
  });
}

export interface UseAwbRemoteCatalogResult {
  /** True when remoteHostId is AWB and catalog should drive selectors. */
  active: boolean;
  providers: AwbRemoteCatalog['providers'];
  capabilities: AwbRemoteCatalog['capabilities'] | null;
  /** 新会话起点模型;目录为空时 null。 */
  startModel: string | null;
  loading: boolean;
  error: string | null;
  source: string | null;
  authMode: string | null;
  /** 丢掉缓存重新拉一次目录，供「读取失败 → 刷新」这类入口调用。 */
  refetch: () => void;
}

export function useAwbRemoteCatalog(
  remoteHostId?: string | null,
  /** 目标引擎;不传回落 'claude-code'(历史默认值)。Server 供不出目录的引擎(pi)一律 inactive。 */
  agent?: string | null,
): UseAwbRemoteCatalogResult {
  // 不传 = 沿用历史默认;传了但 Server 供不出(pi) = 这条链路对该会话不适用,
  // 而不是拿 Claude 的目录顶上。
  const serverAgent = agent == null ? DEFAULT_AGENT : toAwbCatalogAgent(agent);
  const resolvedAgent: AwbCatalogAgent = serverAgent ?? DEFAULT_AGENT;
  const active =
    serverAgent !== null &&
    (remoteHostId === undefined ? isAwbProductModeEnabled() : isAwbRemoteHostId(remoteHostId));
  const [catalog, setCatalog] = useState<AwbRemoteCatalog | null>(() =>
    active ? entryFor(resolvedAgent).cache : null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    active ? entryFor(resolvedAgent).lastError : null,
  );

  useEffect(() => {
    if (!active) {
      setCatalog(null);
      setLoading(false);
      setError(null);
      return undefined;
    }
    const entry = entryFor(resolvedAgent);
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = (): void => {
      if (refreshTimer) clearTimeout(refreshTimer);
      if (!entry.cacheUpdatedAt) return;
      const delay = Math.max(0, entry.cacheUpdatedAt + CACHE_TTL_MS - Date.now());
      refreshTimer = setTimeout(() => {
        void fetchCatalog(resolvedAgent).finally(scheduleRefresh);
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
    entry.listeners.add(onEvent);
    if (entry.cache) {
      setCatalog(entry.cache);
      setLoading(false);
      setError(entry.lastError);
      void fetchCatalog(resolvedAgent, true).then((c) => {
        setCatalog(c);
        setError(entry.lastError);
        scheduleRefresh();
      });
    } else {
      setLoading(true);
      void fetchCatalog(resolvedAgent).then((c) => {
        setCatalog(c);
        setLoading(false);
        scheduleRefresh();
      });
    }
    return () => {
      entry.listeners.delete(onEvent);
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [active, resolvedAgent]);

  const refetch = useCallback(() => {
    if (!active) return;
    evictAwbRemoteCatalog(resolvedAgent);
    setLoading(true);
    setError(null);
    void fetchCatalog(resolvedAgent)
      .then((c) => {
        setCatalog(c);
        setError(entryFor(resolvedAgent).lastError);
      })
      .finally(() => setLoading(false));
  }, [active, resolvedAgent]);

  return {
    active,
    providers: catalog?.providers ?? [],
    capabilities: catalog?.capabilities ?? null,
    startModel: catalog?.startModel ?? null,
    loading,
    error,
    source: catalog?.source ?? null,
    authMode: catalog?.authMode ?? null,
    refetch,
  };
}
