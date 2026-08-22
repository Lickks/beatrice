/**
 * index.ts — public surface of maker-beatrice-helper.
 */

export { createBeatriceHelperMcpServer, HELPER_BUNDLE_VERSION } from './mcp.js';
export type { BeatriceHelperMcpDeps } from './mcp.js';
export { forwardSubmitFeedback } from './forward.js';
export type { ForwardDeps } from './forward.js';
export { createBeatriceHelperMcpServerStdio } from './bin/beatrice-helper.js';
