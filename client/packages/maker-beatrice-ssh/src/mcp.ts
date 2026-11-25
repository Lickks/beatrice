/**
 * mcp.ts — build the beatrice_ssh MCP server. Every ssh tool is exposed
 * directly, with its own schema. `home` is the operator's HOME (the process
 * already runs as that operator).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { readHosts, sessionHosts } from './hoststore.js';
import { SshPool } from './ssh2/pool.js';
import { readSessionTarget } from './target.js';
import type { ToolContext, ToolResult } from './tools/_shared.js';
import { ToolRegistry } from './tools/registry.js';
import { registerListHostsTool } from './tools/list_hosts.js';
import { registerHostStatusTool } from './tools/host_status.js';
import { registerExecTool } from './tools/exec.js';
import { registerFileTools } from './tools/files.js';
import { registerDownloadTool } from './tools/download.js';
import { registerUploadTool } from './tools/upload.js';

export const SSH_BUNDLE_VERSION = '0.0.1';

export interface BeatriceSshMcpDeps {
  home: string;
  /**
   * Claude session this MCP instance serves. Used to look up the session's
   * bound SSH target so tools can default their `host` / `cwd`.
   */
  sessionId?: string | null;
  proxy?: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
}

export function createBeatriceSshMcpServer(deps: BeatriceSshMcpDeps): McpServer {
  const { home } = deps;
  const sessionId = deps.sessionId ?? null;
  const ctx: ToolContext = {
    home,
    sessionId,
    // Re-read per call: the user can retarget mid-session from the UI.
    target: () => readSessionTarget(home, sessionId),
    hosts: () => sessionHosts(readHosts(home), readSessionTarget(home, sessionId)?.hosts),
    pool: new SshPool({ home }),
  };
  const registry = createSshToolRegistry(ctx);

  const server = new McpServer({
    name: 'beatrice_ssh',
    version: SSH_BUNDLE_VERSION,
  });

  // Each tool is exposed directly rather than behind a list_tools / call_tool
  // pair. The indirection saved startup context but charged a round trip
  // before the first command of every session, and it hid each tool's schema
  // behind an opaque `args` blob — so a wrong argument cost another round trip
  // to discover. Eleven small tools are worth their description text.
  for (const def of registry.entries()) {
    const description = deps.proxy
      ? def.description.replace('绝对路径不限工作区，你账号能写的位置都行；相对路径按当前工作区解析。', '本地路径必须在本次任务工作目录内。')
      : def.description;
    server.tool(def.name, description, def.inputShape, (args) =>
      deps.proxy ? deps.proxy(def.name, args as Record<string, unknown>) : def.handler(args as Record<string, unknown>),
    );
  }

  return server;
}

export function createSshToolRegistry(ctx: ToolContext): ToolRegistry {
  const registry = new ToolRegistry();
  registerListHostsTool(registry, ctx);
  registerHostStatusTool(registry, ctx);
  registerExecTool(registry, ctx);
  registerFileTools(registry, ctx);
  registerDownloadTool(registry, ctx);
  registerUploadTool(registry, ctx);

  return registry;
}
