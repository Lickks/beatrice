/**
 * 会话行 providerId → 展示名。用量历史的任务表用它把 Session.providerId 渲染成人话。
 * 所有可改名连接优先显示目录中的名称；Cindy AI 保留统一的本地化产品名。
 * 缺少目录时才回退内置名称或连接 ID。AWB 会话的来源是 Server 合成的、不在全局目录里，
 * 统一显示产品名。
 */

import type { ProviderView } from '@cindy/model-providers';
import { AWB_PROVIDER_ID } from '../../shared/awbRemoteCatalog';

const PROVIDER_TITLE_KEY: Record<string, string> = {
  anthropic: 'settings.providers.anthropic.title',
  openai: 'settings.providers.openai.title',
  xd: 'settings.providers.xd.title',
};

type TFunc = (key: string) => string;

function providerDisplayName(provider: ProviderView, t: TFunc): string {
  const key = PROVIDER_TITLE_KEY[provider.id];
  return provider.id === 'xd' && key ? t(key) : provider.name || (key ? t(key) : provider.id);
}

export function providerDisplayNameById(
  providerId: string,
  providers: readonly ProviderView[],
  t: TFunc,
): string {
  if (providerId === AWB_PROVIDER_ID) return 'Beatrice';
  const provider = providers.find((item) => item.id === providerId);
  if (provider) return providerDisplayName(provider, t);
  const key = PROVIDER_TITLE_KEY[providerId];
  return key ? t(key) : providerId;
}
