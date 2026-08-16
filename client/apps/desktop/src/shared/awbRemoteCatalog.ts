/**
 * AWB remote model/capability catalog helpers.
 * Builds synthetic ProviderView + capabilities from Server model_list /
 * agent_capabilities so AWB sessions do not depend on the local provider catalog.
 */

import type { ProviderView } from '@cindy/model-providers';

export const AWB_PROVIDER_ID = 'awb-server';

export interface AwbModelDescriptor {
  id: string;
  displayName: string;
  contextWindow: number;
  efforts: string[];
  defaultEffort: string | null;
  mode?: string;
  group?: string;
  supportsFastMode?: boolean;
}

export interface AwbNamedDescriptor {
  id: string;
  displayName: string;
  description?: string;
}

export interface AwbAgentCapabilities {
  availableModels: AwbModelDescriptor[];
  hasFastMode: boolean;
  effortLevels: AwbNamedDescriptor[];
  permissionModes: AwbNamedDescriptor[];
  supportsSessionAgentSwitch?: boolean;
  supportsSessionAgentSwitchCas?: boolean;
  planMode?: { supported: boolean; reason?: string };
  fork?: { supported: boolean; reason?: string };
  rewind?: { supported: boolean; reason?: string };
  manualCompact?: { supported: boolean; reason?: string };
}

export interface AwbModelWire {
  id: string;
  name?: string;
  display_name?: string;
  displayName?: string;
  context_window?: number;
  contextWindow?: number;
  mode?: string;
}

export interface AwbModelListResult {
  models: AwbModelWire[];
  default_model: string;
  source: string;
  gateway_base?: string | null;
  error?: string | null;
  permission_modes?: Array<{
    id: string;
    display_name?: string;
    displayName?: string;
    description?: string;
  }>;
  effort_levels?: Array<{ id: string; display_name?: string; displayName?: string }>;
  engine?: string;
}

export interface AwbRemoteCatalog {
  providers: ProviderView[];
  capabilities: AwbAgentCapabilities;
  defaultModel: string;
  source: string;
  error: string | null;
}

function modelDisplayName(m: AwbModelWire): string {
  return String(m.display_name || m.displayName || m.name || m.id).trim() || m.id;
}

function modelContextWindow(m: AwbModelWire): number {
  const n = Number(m.context_window ?? m.contextWindow ?? 128_000);
  return Number.isFinite(n) && n > 0 ? n : 128_000;
}

const DEFAULT_PERMISSION_MODES: AwbNamedDescriptor[] = [
  {
    id: 'ask',
    displayName: 'Ask permissions',
    description: 'Always ask before making changes',
  },
  {
    id: 'acceptEdits',
    displayName: 'Auto accept edits',
    description: 'Automatically accept all file edits',
  },
  {
    id: 'auto',
    displayName: 'Auto',
    description:
      'Auto-approve safe in-workspace actions; ask before out-of-workspace or risky ones',
  },
  {
    id: 'bypassPermissions',
    displayName: 'Bypass permissions',
    description: 'Accepts all permissions',
  },
];

const DEFAULT_EFFORTS: AwbNamedDescriptor[] = [
  { id: 'low', displayName: 'Low' },
  { id: 'medium', displayName: 'Medium' },
  { id: 'high', displayName: 'High' },
];

function wireModelsToDescriptors(models: AwbModelWire[]): AwbModelDescriptor[] {
  const out: AwbModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const m of models) {
    const id = String(m.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      displayName: modelDisplayName(m),
      contextWindow: modelContextWindow(m),
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      mode: String(m.mode || 'chat'),
      group: id.toLowerCase().includes('deepseek') ? 'china' : 'ungrouped',
      supportsFastMode: false,
    });
  }
  return out;
}

export function buildAwbProviderView(
  models: AwbModelWire[],
  opts?: { name?: string },
): ProviderView {
  const catalogModels = wireModelsToDescriptors(models).map((d) => ({
    id: d.id,
    name: d.displayName,
    contextWindow: d.contextWindow,
    efforts: d.efforts as Array<'low' | 'medium' | 'high'>,
    defaultEffort: 'medium' as const,
    mode: d.mode,
    group: d.group,
    supportsFastMode: false,
  }));
  return {
    id: AWB_PROVIDER_ID,
    name: opts?.name || 'Workbench Server',
    source: 'user',
    agents: ['claude-code'],
    auth: { method: 'managed' },
    access: { kind: 'managed' },
    routing: {
      'claude-code': { wireProtocol: 'anthropic-messages' },
    },
    models: {
      'claude-code': catalogModels,
    },
    connected: true,
    logoKind: 'anthropic',
  };
}

export function buildAwbCapabilitiesFromModels(
  models: AwbModelWire[],
  extras?: {
    permissionModes?: AwbNamedDescriptor[];
    effortLevels?: AwbNamedDescriptor[];
  },
): AwbAgentCapabilities {
  return {
    availableModels: wireModelsToDescriptors(models),
    hasFastMode: false,
    effortLevels: extras?.effortLevels?.length ? extras.effortLevels : DEFAULT_EFFORTS,
    permissionModes: extras?.permissionModes?.length
      ? extras.permissionModes
      : DEFAULT_PERMISSION_MODES,
    supportsSessionAgentSwitch: false,
    supportsSessionAgentSwitchCas: false,
    planMode: { supported: false, reason: 'not-implemented' },
    fork: { supported: false, reason: 'not-implemented' },
    rewind: { supported: false, reason: 'not-implemented' },
    // Server session_compact + durable desktop→AWB→Claude resume chain.
    manualCompact: { supported: true },
  };
}

/**
 * Accept either model_list wire shape or agent_capabilities (camelCase models).
 */
export function parseAwbRemoteCatalog(raw: unknown): AwbRemoteCatalog {
  if (!raw || typeof raw !== 'object') {
    throw new Error('invalid AWB catalog payload');
  }
  const o = raw as Record<string, unknown>;

  // Prefer agent_capabilities shape when availableModels present.
  if (Array.isArray(o.availableModels) && o.availableModels.length > 0) {
    const caps = o as unknown as AwbAgentCapabilities & {
      defaultModel?: string;
      source?: string;
      error?: string | null;
    };
    const models: AwbModelWire[] = caps.availableModels.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      contextWindow: m.contextWindow,
      mode: m.mode,
    }));
    const defaultModel =
      (typeof caps.defaultModel === 'string' && caps.defaultModel) ||
      caps.availableModels[0]?.id ||
      'deepseek-v4-flash';
    return {
      providers: [buildAwbProviderView(models)],
      capabilities: {
        availableModels: caps.availableModels,
        hasFastMode: !!caps.hasFastMode,
        effortLevels: caps.effortLevels?.length ? caps.effortLevels : DEFAULT_EFFORTS,
        permissionModes: caps.permissionModes?.length
          ? caps.permissionModes
          : DEFAULT_PERMISSION_MODES,
        supportsSessionAgentSwitch: false,
        supportsSessionAgentSwitchCas: false,
        planMode: caps.planMode ?? { supported: false, reason: 'not-implemented' },
        fork: caps.fork ?? { supported: false, reason: 'not-implemented' },
        rewind: caps.rewind ?? { supported: false, reason: 'not-implemented' },
        manualCompact: caps.manualCompact ?? { supported: false, reason: 'not-implemented' },
      },
      defaultModel,
      source: typeof caps.source === 'string' ? caps.source : 'server',
      error: typeof caps.error === 'string' ? caps.error : null,
    };
  }

  const list = o as unknown as AwbModelListResult;
  const models = Array.isArray(list.models) ? list.models : [];
  if (models.length === 0) {
    throw new Error('AWB catalog has no models');
  }
  const permissionModes: AwbNamedDescriptor[] = (list.permission_modes ?? []).map((p) => ({
    id: p.id,
    displayName: p.display_name || p.displayName || p.id,
    description: p.description,
  }));
  const effortLevels: AwbNamedDescriptor[] = (list.effort_levels ?? []).map((e) => ({
    id: e.id,
    displayName: e.display_name || e.displayName || e.id,
  }));
  const defaultModel = String(list.default_model || models[0]?.id || 'deepseek-v4-flash');
  return {
    providers: [buildAwbProviderView(models)],
    capabilities: buildAwbCapabilitiesFromModels(models, {
      permissionModes: permissionModes.length ? permissionModes : undefined,
      effortLevels: effortLevels.length ? effortLevels : undefined,
    }),
    defaultModel,
    source: String(list.source || 'server'),
    error: typeof list.error === 'string' ? list.error : null,
  };
}

/** Static offline fallback when server unreachable but session is AWB-bound. */
export function fallbackAwbRemoteCatalog(defaultModel = 'deepseek-v4-flash'): AwbRemoteCatalog {
  // Offline fallback must match Server KNOWN_CONTEXT_WINDOWS for the lab default
  // model. 128K here made the context ring show 200K (SDK unknown default wins
  // over a smaller configured window, and 128K never overrides 200K).
  const knownWindows: Record<string, number> = {
    'deepseek-v4-flash': 1_000_000,
  };
  const models: AwbModelWire[] = [
    {
      id: defaultModel,
      name: defaultModel,
      display_name: defaultModel,
      context_window: knownWindows[defaultModel] ?? 1_000_000,
      mode: 'chat',
    },
  ];
  return {
    providers: [buildAwbProviderView(models)],
    capabilities: buildAwbCapabilitiesFromModels(models),
    defaultModel,
    source: 'local-fallback',
    error: 'using local fallback catalog',
  };
}
