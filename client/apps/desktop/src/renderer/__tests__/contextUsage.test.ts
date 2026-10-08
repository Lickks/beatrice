import { describe, expect, it } from 'vitest';
import type { Provider } from '@cindy/model-providers';

import { resolveSessionContextUsage } from '@/lib/contextUsage';
import { AWB_PROVIDER_ID, buildAwbProviderView } from '../../shared/awbRemoteCatalog';
import { resolveSessionContextWindow } from '../../shared/sessionContextWindow';

const localRoute: Provider = {
  id: 'openai',
  name: 'openai',
  source: 'builtin',
  agents: ['codex', 'claude-code'],
  auth: { method: 'oauth' },
  routing: {},
  models: {
    codex: [{ id: 'gpt-6-astra', name: 'Astra', contextWindow: 272_000, contextWindowVerified: true, efforts: [], defaultEffort: null }],
    'claude-code': [{ id: 'gpt-6-astra', name: 'Astra', contextWindow: 272_000, contextWindowVerified: true, efforts: [], defaultEffort: null }],
  },
};

describe('resolveSessionContextUsage verified route window', () => {
  it.each(['cc', 'codex'] as const)('local %s route: the verified window replaces a restored snapshot', (agentKind) => {
    const verifiedContextWindow = resolveSessionContextWindow(
      { providers: [localRoute] },
      { agentKind, model: 'gpt-6-astra', providerId: 'openai' },
    );
    expect(verifiedContextWindow).toBe(272_000);
    expect(resolveSessionContextUsage({
      contextTokens: 136_000,
      sdkContextWindow: 1_050_000,
      model: 'gpt-6-astra',
      vendorKey: agentKind,
      verifiedContextWindow,
    })).toEqual({ contextWindow: 272_000, percentage: 50 });
  });

  it.each([
    ['cc', 'claude-code'],
    ['codex', 'codex'],
  ] as const)('AWB / ssh:// %s: the Server catalog carries no verified flag, awbModels decide', (vendorKey, agent) => {
    const providers = [buildAwbProviderView([{ id: 'deepseek-v4-flash', context_window: 1_048_576 }], agent)];
    const verifiedContextWindow = resolveSessionContextWindow(
      { providers },
      { agentKind: vendorKey, model: 'deepseek-v4-flash', providerId: AWB_PROVIDER_ID },
    );
    expect(verifiedContextWindow).toBeNull();
    expect(resolveSessionContextUsage({
      contextTokens: 524_288,
      sdkContextWindow: 200_000,
      model: 'deepseek-v4-flash',
      vendorKey,
      awbModels: [{ id: 'deepseek-v4-flash', contextWindow: 1_048_576 }],
      verifiedContextWindow,
    })).toEqual({ contextWindow: 1_048_576, percentage: 50 });
  });
});
