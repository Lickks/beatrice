#!/usr/bin/env node
/**
 * bin/beatrice-mcp-proxy.ts — AWB 执行节点上的 stdio MCP 入口。
 *
 * Usage:
 *   beatrice-mcp-proxy.cjs --server beatrice_browser    # stdio MCP server
 *   beatrice-mcp-proxy.cjs --version                 # print bundle version
 *
 * 回连坐标由 cc-mgr daemon 在 spawn 时经 env 注入(见 session-registry
 * withHelperCallbackEnv):只有 daemon 同时知道 socket 路径与 sessionId。
 * 代理哪个 server 由 desktop 在 stdio args 里指定 —— 只有它知道用户开了哪几项
 * 能力。三者缺一就直接退出:起一个必然失败的工具面, 不如让它整个消失。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import {
  BEATRICE_HELPER_SESSION_ENV,
  BEATRICE_HELPER_SOCK_ENV,
} from '@cindy/maker-cc-manager';

import { createBeatriceMcpProxyServer, PROXY_BUNDLE_VERSION } from '../mcp.js';
import { parseServerArg } from '../server-arg.js';

export async function createBeatriceMcpProxyServerStdio(deps: {
  sockPath: string;
  sessionId: string;
  server: string;
}): Promise<void> {
  const server = createBeatriceMcpProxyServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function printVersion(): void {
  console.log(JSON.stringify({ name: 'beatrice_mcp_proxy', version: PROXY_BUNDLE_VERSION }));
}

function main(): void {
  if (process.argv.includes('--version')) {
    printVersion();
    return;
  }
  const sockPath = (process.env[BEATRICE_HELPER_SOCK_ENV] ?? '').trim();
  const sessionId = (process.env[BEATRICE_HELPER_SESSION_ENV] ?? '').trim();
  const server = parseServerArg(process.argv);
  if (!sockPath || !sessionId) {
    console.error(
      `[beatrice_mcp_proxy] fatal: missing ${BEATRICE_HELPER_SOCK_ENV} / ${BEATRICE_HELPER_SESSION_ENV}`,
    );
    process.exit(1);
  }
  if (!server) {
    console.error('[beatrice_mcp_proxy] fatal: missing or unknown --server <name>');
    process.exit(1);
  }
  void createBeatriceMcpProxyServerStdio({ sockPath, sessionId, server }).catch((err) => {
    console.error(`[beatrice_mcp_proxy] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
