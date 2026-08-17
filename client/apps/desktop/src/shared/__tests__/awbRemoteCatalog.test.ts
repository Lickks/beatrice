import { describe, expect, it } from 'vitest';

import {
  AWB_PROVIDER_ID,
  buildAwbProviderView,
  fallbackAwbRemoteCatalog,
  parseAwbRemoteCatalog,
} from '../awbRemoteCatalog';

describe('awbRemoteCatalog', () => {
  it('builds connected synthetic provider', () => {
    const p = buildAwbProviderView([
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', context_window: 64_000 },
    ]);
    expect(p.id).toBe(AWB_PROVIDER_ID);
    expect(p.connected).toBe(true);
    expect(p.agents).toContain('claude-code');
    expect(p.models['claude-code']?.[0]?.id).toBe('deepseek-v4-flash');
    expect(p.routing['claude-code']).toBeTruthy();
  });

  it('parses model_list wire', () => {
    const cat = parseAwbRemoteCatalog({
      models: [{ id: 'deepseek-v4-flash', display_name: 'DS', context_window: 128000 }],
      default_model: 'deepseek-v4-flash',
      source: 'gateway',
      permission_modes: [
        { id: 'ask', display_name: 'Ask' },
        { id: 'bypassPermissions', display_name: 'Bypass' },
      ],
    });
    expect(cat.defaultModel).toBe('deepseek-v4-flash');
    expect(cat.providers[0]?.connected).toBe(true);
    expect(cat.capabilities.permissionModes.some((m) => m.id === 'bypassPermissions')).toBe(
      true,
    );
    expect(cat.capabilities.availableModels[0]?.id).toBe('deepseek-v4-flash');
  });

  it('parses agent_capabilities camelCase', () => {
    const cat = parseAwbRemoteCatalog({
      availableModels: [
        {
          id: 'm1',
          displayName: 'M1',
          contextWindow: 1000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
      hasFastMode: false,
      effortLevels: [{ id: 'medium', displayName: 'Medium' }],
      permissionModes: [{ id: 'auto', displayName: 'Auto' }],
      defaultModel: 'm1',
      source: 'gateway',
    });
    expect(cat.defaultModel).toBe('m1');
    expect(cat.capabilities.availableModels[0]?.displayName).toBe('M1');
  });

  it('per-model efforts pass through to provider + capabilities', () => {
    const cat = parseAwbRemoteCatalog({
      availableModels: [
        {
          id: 'opus',
          displayName: 'Opus',
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
        },
        { id: 'flash', displayName: 'Flash', contextWindow: 64000 },
      ],
      hasFastMode: false,
      effortLevels: [
        { id: 'low', displayName: 'Low' },
        { id: 'max', displayName: 'Max' },
      ],
      permissionModes: [],
      defaultModel: 'opus',
      source: 'gateway',
    });
    const providerModel = cat.providers[0]?.models['claude-code']?.find((m) => m.id === 'opus');
    expect(providerModel?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(providerModel?.defaultEffort).toBe('high');
    const capsModel = cat.capabilities.availableModels.find((m) => m.id === 'opus');
    expect(capsModel?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // 无档位的模型 → 回落三段 + 默认 high
    const flash = cat.capabilities.availableModels.find((m) => m.id === 'flash');
    expect(flash?.efforts).toEqual(['low', 'medium', 'high']);
    expect(flash?.defaultEffort).toBe('high');
  });

  it('fallback catalog is non-empty', () => {
    const cat = fallbackAwbRemoteCatalog('x-model');
    expect(cat.providers[0]?.models['claude-code']?.[0]?.id).toBe('x-model');
    expect(cat.source).toBe('local-fallback');
  });
});
