/**
 * AwbModelCatalogSection — 设置页「模型供应商」tab 的 AWB 产品模式视图。
 *
 * AWB 下模型全部由 Beatrice Server 下发（合成 ProviderView，remoteHostId='awb'），
 * 本机供应商配置（OAuth / API key / 自定义供应商）对 AWB 会话没有作用，原版
 * ProvidersSection 整块在 AWB 下无意义。本组件直接用 useAwbRemoteCatalog('awb')
 * 拉 Server 的 model_list / agent_capabilities，只读展示模型目录。
 */

import { useTranslation } from 'react-i18next';
import { CheckCircle2, RefreshCcw, Server } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import type { AwbModelDescriptor } from '../../../shared/awbRemoteCatalog';

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : Number(k.toFixed(0))}K`;
  }
  return String(tokens);
}

function modelModeLabel(mode: string | undefined, t: (key: string) => string): string {
  if (mode === 'chat') return t('settings.awb.catalog.modeChat');
  if (mode === 'edit') return t('settings.awb.catalog.modeEdit');
  return mode || t('settings.awb.catalog.modeChat');
}

export function AwbModelCatalogSection() {
  const { t } = useTranslation();
  const catalog = useAwbRemoteCatalog('awb');
  const models: AwbModelDescriptor[] = catalog.capabilities?.availableModels ?? [];
  const providerName = catalog.providers[0]?.name ?? t('settings.awb.title');
  const defaultModel = catalog.defaultModel;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 className="text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
          {t('settings.awb.catalog.title')}
        </h2>
        <p className="text-13 leading-[1.5] text-[var(--settings-section-desc)]">
          {t('settings.awb.catalog.description', { defaultModel: defaultModel ?? '' })}
        </p>
      </div>

      {/* 读不到目录时保留整块框架，用提示条如实说明失败原因并给重试入口 */}
      {catalog.error ? (
        <div className="flex items-start gap-3 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-[18px] py-3">
          <div className="min-w-0 flex-1">
            <p className="text-12 leading-[1.5] text-[var(--settings-section-sublabel)]">
              {t('settings.awb.catalog.loadFailed')}
            </p>
            <p className="mt-0.5 truncate text-10 leading-4 text-[var(--settings-section-sublabel)] opacity-70">
              {catalog.error}
            </p>
          </div>
          <button
            type="button"
            onClick={() => catalog.refetch()}
            disabled={catalog.loading}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--settings-theme-card-border)] px-3 text-11 font-medium text-[var(--settings-section-sublabel)] transition-colors hover:bg-[var(--surface-hover-soft)] disabled:opacity-50"
          >
            <RefreshCcw size={12} />
            {t('settings.remote.detail.button.refresh')}
          </button>
        </div>
      ) : null}

      {/* Server 身份与来源 */}
      <div className="flex items-center gap-2 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-[18px] py-3 text-12 text-[var(--settings-section-sublabel)]">
        <Server size={14} className="shrink-0 opacity-70" aria-hidden="true" />
        <span className="truncate">{providerName}</span>
        <span className="opacity-50">·</span>
        <span className="truncate">
          {t('settings.awb.catalog.source')}: {catalog.source}
        </span>
      </div>

      {catalog.loading && models.length === 0 ? (
        <div className="flex items-center gap-2 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-[18px] py-5 text-13 text-[var(--settings-section-sublabel)]">
          <Spinner size={16} />
          {t('settings.awb.catalog.loading')}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
          <table className="w-full border-collapse text-13">
            <thead>
              <tr className="border-b border-[var(--settings-theme-card-border)] text-11 text-[var(--settings-section-sublabel)]">
                <th className="px-[18px] py-2.5 text-left font-normal">
                  {t('settings.awb.catalog.modelColumn')}
                </th>
                <th className="px-3 py-2.5 text-right font-normal">
                  {t('settings.awb.catalog.contextColumn')}
                </th>
                <th className="px-[18px] py-2.5 text-left font-normal">
                  {t('settings.awb.catalog.modeColumn')}
                </th>
              </tr>
            </thead>
            <tbody>
              {models.length === 0 ? (
                <tr>
                  <td
                    colSpan={3}
                    className="px-[18px] py-5 text-13 text-[var(--settings-section-sublabel)]"
                  >
                    {t('settings.awb.catalog.empty')}
                  </td>
                </tr>
              ) : null}
              {models.map((m) => {
                const isDefault = m.id === defaultModel;
                return (
                  <tr
                    key={m.id}
                    className="border-b border-[var(--settings-theme-card-border)] last:border-b-0"
                  >
                    <td className="px-[18px] py-2.5">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-[var(--settings-section-title)]">
                          {m.displayName}
                        </span>
                        {isDefault && (
                          <span
                            className={cn(
                              'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-10',
                              'bg-[var(--sidebar-item-active)] text-[var(--sidebar-item-active-foreground)]',
                            )}
                          >
                            <CheckCircle2 size={10} aria-hidden="true" />
                            {t('settings.awb.catalog.defaultBadge')}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-11 text-[var(--settings-section-sublabel)] opacity-70">
                        {m.id}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-[var(--settings-section-sublabel)]">
                      {formatContextWindow(m.contextWindow)}
                    </td>
                    <td className="px-[18px] py-2.5 text-[var(--settings-section-sublabel)]">
                      {modelModeLabel(m.mode, t)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
