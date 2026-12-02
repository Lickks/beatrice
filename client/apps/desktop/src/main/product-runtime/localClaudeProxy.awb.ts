export { claudeUpstreamEndpoint as getClaudeEndpoint } from '../maker-host/runtime-configs.js';

export function isAnthropicCompatProxyHandleReady(): boolean {
  return false;
}

export async function ensureAnthropicCompatProxyReady(): Promise<void> {}
export async function disposeAnthropicCompatProxy(): Promise<void> {}

export const setClaudeProxyGatewayKeyReader: typeof import('../maker-host/anthropic-compat-proxy-host.js').setClaudeProxyGatewayKeyReader = () => {};
export const setClaudeProxyOAuthSpawnChecker: typeof import('../maker-host/anthropic-compat-proxy-host.js').setClaudeProxyOAuthSpawnChecker = () => {};
export const setClaudeProxySessionIdResolver: typeof import('../maker-host/anthropic-compat-proxy-host.js').setClaudeProxySessionIdResolver = () => {};
