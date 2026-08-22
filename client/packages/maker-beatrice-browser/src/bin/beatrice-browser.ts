#!/usr/bin/env node
/**
 * bin/beatrice-browser.ts — AWB 执行节点上的 stdio MCP 入口。
 *
 * Usage:
 *   beatrice-browser.cjs              # stdio MCP server (default)
 *   beatrice-browser.cjs --version    # print bundle version
 *
 * 回连坐标由 cc-mgr daemon 在 spawn 时经 env 注入(见 session-registry
 * withHelperCallbackEnv):只有 daemon 同时知道 socket 路径与 sessionId。
 * 缺任何一个就直接退出 —— 起一个必然失败的工具面, 不如让它整个消失。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import {
  BEATRICE_HELPER_SESSION_ENV,
  BEATRICE_HELPER_SOCK_ENV,
} from '@cindy/maker-cc-manager';

import { createBeatriceBrowserMcpServer, BROWSER_BUNDLE_VERSION } from '../mcp.js';

export async function createBeatriceBrowserMcpServerStdio(deps: {
  sockPath: string;
  sessionId: string;
}): Promise<void> {
  const server = createBeatriceBrowserMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function printVersion(): void {
  console.log(JSON.stringify({ name: 'cindy_browser', version: BROWSER_BUNDLE_VERSION }));
}

function main(): void {
  if (process.argv.includes('--version')) {
    printVersion();
    return;
  }
  const sockPath = (process.env[BEATRICE_HELPER_SOCK_ENV] ?? '').trim();
  const sessionId = (process.env[BEATRICE_HELPER_SESSION_ENV] ?? '').trim();
  if (!sockPath || !sessionId) {
    console.error(
      `[cindy_browser] fatal: missing ${BEATRICE_HELPER_SOCK_ENV} / ${BEATRICE_HELPER_SESSION_ENV}`,
    );
    process.exit(1);
  }
  void createBeatriceBrowserMcpServerStdio({ sockPath, sessionId }).catch((err) => {
    console.error(`[cindy_browser] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
