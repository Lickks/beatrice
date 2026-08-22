/**
 * mcp.ts — build the beatrice_ssh MCP server. Exposes list_tools / call_tool
 * entry tools, with the fine-grained ssh tools on a registry. `home` is the
 * operator's HOME (the process already runs as that operator).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { SshPool } from './ssh2/pool.js';
import { readSessionTarget } from './target.js';
import type { ToolContext } from './tools/_shared.js';
import { ToolRegistry } from './tools/registry.js';
import { registerListHostsTool } from './tools/list_hosts.js';
import { registerHostStatusTool } from './tools/host_status.js';
import { registerExecTool } from './tools/exec.js';
import { registerFileTools } from './tools/files.js';
import { registerDownloadTool } from './tools/download.js';
import { registerUploadTool } from './tools/upload.js';
import { jsonObjectArg } from './json-object-arg.js';

export const SSH_BUNDLE_VERSION = '0.0.1';

/** Coerce stringified JSON args (mirrors lizi-mcps json-object-arg). */
function coerceStringifiedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const D_LIST_TOOLS =
  '探索 beatrice_ssh 可用工具（渐进式发现入口）。不传 category 返回所有类目；' +
  '用户要求 ssh 到某台机器执行命令 / 查看远端状态时，用本工具集（复用已配置主机与私钥），不要用 Bash 手拼 ssh 命令行。';

const D_CALL_TOOL =
  '调用 beatrice_ssh 中的某个具体工具。先用 list_tools 拿工具名+简介，再用本工具执行。' +
  '错误码：HOST_NOT_FOUND（未配置）、AMBIGUOUS_HOST（命中多台，改用 id）、' +
  'SSH_AUTH_FAILED（认证失败，不要重试）、SSH_CONNECT_FAILED / EXEC_TIMEOUT（连接或超时）、' +
  'INVALID_ARGS（参数校验失败）、INTERNAL（内部错误）。';

export interface BeatriceSshMcpDeps {
  home: string;
  /**
   * Claude session this MCP instance serves. Used to look up the session's
   * bound SSH target so tools can default their `host` / `cwd`.
   */
  sessionId?: string | null;
}

export function createBeatriceSshMcpServer(deps: BeatriceSshMcpDeps): McpServer {
  const { home } = deps;
  const sessionId = deps.sessionId ?? null;
  const ctx: ToolContext = {
    home,
    sessionId,
    // Re-read per call: the user can retarget mid-session from the UI.
    target: () => readSessionTarget(home, sessionId),
    pool: new SshPool({ home }),
  };
  const registry = new ToolRegistry();
  registerListHostsTool(registry, ctx);
  registerHostStatusTool(registry, ctx);
  registerExecTool(registry, ctx);
  registerFileTools(registry, ctx);
  registerDownloadTool(registry, ctx);
  registerUploadTool(registry, ctx);

  const server = new McpServer({
    name: 'beatrice_ssh',
    version: SSH_BUNDLE_VERSION,
  });

  server.tool(
    'list_tools',
    D_LIST_TOOLS,
    { category: z.enum(['ssh']).optional().describe('工具类目。不传返回所有类目概览。') },
    async ({ category }) => {
      if (category) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ok: true,
                category,
                tools: registry.list(category).map((t) => ({ name: t.name, description: t.description })),
                hint: '调用具体工具用 call_tool({name, args})。',
              }),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              ok: true,
              categories: registry.listCategories().map((c) => ({
                name: c,
                tool_count: registry.list(c).length,
              })),
              hint: '用 list_tools({category}) 查看某类目下的工具列表',
            }),
          },
        ],
      };
    },
  );

  server.tool(
    'call_tool',
    D_CALL_TOOL,
    {
      name: z.string().describe('工具名，从 list_tools 获取（如 ssh_exec / ssh_list_hosts）'),
      args: jsonObjectArg(
        '工具参数（JSON 对象）。不确定 schema 时可先传 {} 触发错误反馈。',
        coerceStringifiedJson,
      ),
    },
    async ({ name, args }) => {
      return registry.call(String(name), args);
    },
  );

  return server;
}
