/**
 * orca/index.ts
 *
 * Barrel export for the beatrice_orca MCP server —— 多 worker 协同(Orca team)控制
 * 工具集。从 beatrice_helper 拆出独立成 server, 让"协同模式"成为用户可关的插件。
 * 详见 server.ts 顶部说明。
 */
// Modified by the Beatrice project.

export {
  createOrcaMcpServer,
  type OrcaMcpDeps,
  type OrcaMcpSessionCtx,
} from './server.js';
