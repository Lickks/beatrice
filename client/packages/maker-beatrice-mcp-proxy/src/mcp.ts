/**
 * mcp.ts — cindy_browser 的节点侧 MCP server(纯透传壳)。
 *
 * 它刻意不知道浏览器有哪些工具:tools/list 和 tools/call 原样转发给桌面,
 * 桌面用同名的进程内 MCP server 回答。工具面因此只有桌面一个事实源 ——
 * 本机会话和 AWB 会话看到的工具、描述、参数校验逐字相同,recipe 目录也
 * 不用往节点上搬。
 *
 * 用低层 Server 而不是 McpServer:McpServer 要求先注册工具才能应答
 * tools/list,而这里恰恰不想有本地工具表。
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';

import type { McpProxyResult } from '@cindy/maker-cc-manager';

import { forwardMcpRequest } from './forward.js';

export const BROWSER_BUNDLE_VERSION = '0.0.1';

export interface BeatriceBrowserMcpDeps {
  /** cc-mgr daemon 的 unix socket 绝对路径(由 daemon 注入 env)。 */
  sockPath: string;
  /** 本会话 id(由 daemon 注入 env),转发时告诉 daemon 该找哪个桌面。 */
  sessionId: string;
}

/**
 * 转发失败 → 模型能看懂的 CallToolResult。errorCode 直接给出去:
 * HOST_NOT_READY(桌面没连上)与 CAPABILITY_DISABLED(用户关了浏览器自动化)
 * 对模型的含义不同 —— 前者可稍后重试, 后者该转告用户去设置里打开。
 */
function failedCall(result: Extract<McpProxyResult, { ok: false }>): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error_code: result.errorCode,
          message: result.message,
        }),
      },
    ],
  };
}

export function createBeatriceBrowserMcpServer(deps: BeatriceBrowserMcpDeps): Server {
  const server = new Server(
    { name: 'cindy_browser', version: BROWSER_BUNDLE_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (): Promise<ListToolsResult> => {
    const result = await forwardMcpRequest(deps, 'listTools');
    if (!result.ok) {
      // 拿不到工具表时报空表, 不抛:抛出去会让整个 MCP server 在 SDK 侧
      // 被标记为坏掉, 桌面一会儿连上了也不会重问。
      return { tools: [] };
    }
    return result.payload as ListToolsResult;
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const result = await forwardMcpRequest(deps, 'callTool', request.params);
    if (!result.ok) return failedCall(result);
    return result.payload as CallToolResult;
  });

  return server;
}
