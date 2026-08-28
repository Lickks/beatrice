/**
 * AwbOfflineBanner —— AWB Server 暂时不可达时的全局提示条。
 *
 * 连接失败（ECONNREFUSED / 超时）只表示 Server 挂了，不是登录失效。
 * 本横幅挂在主界面顶部，不踢去 /login、不清 token。
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCcw, TriangleAlert, X } from 'lucide-react';

import { Tip } from '@/components/ui/tooltip';

import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { AwbPublicSnapshot } from '../../../shared/awbProfile';

function isNetworkError(message: string | null | undefined): boolean {
  if (!message) return false;
  const m = message.toLowerCase();
  return (
    m.includes('econnrefused') ||
    m.includes('econnreset') ||
    m.includes('etimedout') ||
    m.includes('enotfound') ||
    m.includes('network') ||
    m.includes('fetch failed') ||
    m.includes('socket hang up')
  );
}

export function AwbOfflineBanner() {
  const { t } = useTranslation();
  const enabled = isAwbProductModeEnabled();
  const [offline, setOffline] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const applySnapshot = useCallback((snap: AwbPublicSnapshot | null | undefined) => {
    if (!snap?.configured) {
      setOffline(false);
      return;
    }
    const down = Boolean(snap.lastError && isNetworkError(snap.lastError));
    setOffline(down);
    if (!down) setDismissed(false);
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const api = window.electronAPI?.awb;
    if (!api?.get) return undefined;
    let cancelled = false;
    void api.get().then((snap) => {
      if (!cancelled) applySnapshot(snap);
    });
    const unsubscribe = api.onChanged?.((snap: AwbPublicSnapshot) => {
      if (!cancelled) applySnapshot(snap);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [applySnapshot, enabled]);

  const retry = async () => {
    const api = window.electronAPI?.awb;
    if (!api?.testConnection || retrying) return;
    setRetrying(true);
    try {
      const result = await api.testConnection();
      applySnapshot(result.snapshot);
    } catch {
      // lastError 会经 onChanged 推上来
    } finally {
      setRetrying(false);
    }
  };

  if (!enabled || !offline || dismissed) return null;

  return (
    <div
      role="status"
      className="flex shrink-0 select-none items-center gap-2 border-b border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-4 py-2"
    >
      <TriangleAlert
        className="h-4 w-4 shrink-0 text-[var(--warning-fg)]"
        strokeWidth={2}
        aria-hidden
      />
      <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-primary)]">
        {t('awbOffline.banner', {
          defaultValue: '连不上 AWB Server，登录态仍保留。恢复后点重试即可。',
        })}
      </span>
      <button
        type="button"
        onClick={() => void retry()}
        disabled={retrying}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-[var(--border-default)] px-2.5 text-11 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover-soft)] disabled:opacity-50"
      >
        <RefreshCcw size={11} className={retrying ? 'animate-spin' : undefined} />
        {t('awbOffline.retry', { defaultValue: '重试' })}
      </button>
      <Tip text={t('common.close', { defaultValue: '关闭' })} side="bottom">
        <button
          type="button"
          onClick={() => setDismissed(true)}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover-soft)]"
          aria-label={t('common.close', { defaultValue: '关闭' })}
        >
          <X size={13} />
        </button>
      </Tip>
    </div>
  );
}
