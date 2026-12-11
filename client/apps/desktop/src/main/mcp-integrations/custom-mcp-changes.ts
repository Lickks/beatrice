import type { CustomMcpChangeKind, CustomMcpChangeResult } from '../../shared/customMcp.js';
import { refreshCustomMcpProviders } from './custom-mcp-registry.js';

interface ChangeEffects {
  broadcastChanged(): void;
  invalidateCodex(kind: CustomMcpChangeKind): Promise<CustomMcpChangeResult>;
}
let effects: ChangeEffects | null = null;

export function setCustomMcpChangeEffects(value: ChangeEffects): void {
  effects = value;
}

/** Both Settings and MCP management use the same durable-change boundary. */
export async function applyCustomMcpChanges(kind: CustomMcpChangeKind): Promise<CustomMcpChangeResult> {
  if (!effects) throw new Error('Custom MCP change handlers are not ready');
  await refreshCustomMcpProviders();
  effects.broadcastChanged();
  return effects.invalidateCodex(kind);
}
