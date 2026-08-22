/**
 * index.ts — public surface of maker-beatrice-browser.
 */

export { createBeatriceBrowserMcpServer, BROWSER_BUNDLE_VERSION } from './mcp.js';
export type { BeatriceBrowserMcpDeps } from './mcp.js';
export { forwardMcpRequest } from './forward.js';
export type { ForwardDeps } from './forward.js';
export { createBeatriceBrowserMcpServerStdio } from './bin/beatrice-browser.js';
