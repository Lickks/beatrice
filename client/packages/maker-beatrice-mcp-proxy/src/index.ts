/**
 * index.ts — public surface of maker-beatrice-mcp-proxy.
 */

export { createBeatriceMcpProxyServer, PROXY_BUNDLE_VERSION } from './mcp.js';
export type { BeatriceMcpProxyDeps } from './mcp.js';
export { forwardMcpRequest } from './forward.js';
export type { ForwardDeps } from './forward.js';
export { parseServerArg } from './server-arg.js';
export { createBeatriceMcpProxyServerStdio } from './bin/beatrice-mcp-proxy.js';
