import { describe, expect, it } from 'vitest';

import {
  AWB_PROVIDER_ID,
  buildAwbProviderView,
  catalogContainsModel,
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
    expect(cat.startModel).toBe('deepseek-v4-flash');
    expect(cat.providers[0]?.connected).toBe(true);
    expect(cat.capabilities.permissionModes.some((m) => m.id === 'bypassPermissions')).toBe(
      true,
    );
    expect(cat.capabilities.availableModels[0]?.id).toBe('deepseek-v4-flash');
    expect(cat.authMode).toBeNull();
  });

  it('keeps auth_mode from agent_capabilities and model_list', () => {
    const caps = parseAwbRemoteCatalog({
      availableModels: [
        {
          id: 'claude-sonnet-4-5',
          displayName: 'Sonnet',
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
      ],
      defaultModel: 'claude-sonnet-4-5',
      source: 'anthropic',
      auth_mode: 'claude_subscription',
      hasFastMode: false,
      effortLevels: [],
      permissionModes: [],
    });
    expect(caps.authMode).toBe('claude_subscription');
    expect(catalogContainsModel(caps, 'claude-sonnet-4-5')).toBe(true);
    expect(catalogContainsModel(caps, 'deepseek-v4-flash')).toBe(false);

    const list = parseAwbRemoteCatalog({
      models: [{ id: 'deepseek-v4-flash', display_name: 'DS', context_window: 128000 }],
      default_model: 'deepseek-v4-flash',
      source: 'gateway',
      auth_mode: 'gateway',
    });
    expect(list.authMode).toBe('gateway');
    expect(catalogContainsModel(list, 'deepseek-v4-flash')).toBe(true);
    expect(catalogContainsModel(list, 'claude-sonnet-4-5')).toBe(false);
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
    expect(cat.startModel).toBe('m1');
    expect(cat.capabilities.availableModels[0]?.displayName).toBe('M1');
    expect(cat.capabilities.rewind).toEqual({ supported: false, reason: 'not-implemented' });
  });

  it('keeps rewind supported from agent_capabilities', () => {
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
      effortLevels: [],
      permissionModes: [],
      defaultModel: 'm1',
      source: 'gateway',
      rewind: { supported: true },
    });
    expect(cat.capabilities.rewind).toEqual({ supported: true });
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

  it('fallback catalog names no model at all', () => {
    // 以前这里会编一个模型条目顶上,模型选择器照样把它列出来、新会话默认选中 ——
    // 网关未必供得出来,发过去就是 404。够不着 Server 时目录必须是空的。
    const cat = fallbackAwbRemoteCatalog();
    expect(cat.providers[0]?.models['claude-code'] ?? []).toEqual([]);
    expect(cat.capabilities.availableModels).toEqual([]);
    expect(cat.startModel).toBeNull();
    expect(cat.source).toBe('unavailable');
    expect(cat.error).toBeTruthy();
    expect(cat.capabilities.rewind).toEqual({ supported: true });
    expect(cat.capabilities.fork).toEqual({ supported: false, reason: 'not-implemented' });
  });
});
