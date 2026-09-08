#!/usr/bin/env node
/**
 * bin/beatrice-mcp-proxy.ts — AWB 执行节点上的 stdio MCP 入口。
 *
 * Usage:
 *   beatrice-mcp-proxy.cjs --server beatrice_browser    # 内置能力,语义转发
 *   beatrice-mcp-proxy.cjs --server my-custom-tool      # 用户自定义本机 MCP,原样字节隧道
 *   beatrice-mcp-proxy.cjs --version                 # print bundle version
 *
 * 回连坐标由 cc-mgr daemon 在 spawn 时经 env 注入(见 session-registry
 * withHelperCallbackEnv):只有 daemon 同时知道 socket 路径与 sessionId。
 * 代理哪个 server 由 desktop 在 stdio args 里指定 —— 只有它知道用户开了哪几项
 * 能力、配了哪些本机 MCP。三者缺一就直接退出:起一个必然失败的工具面, 不如
 * 让它整个消失。
 *
 * 走哪条路完全按 --server 是不是内置的 8 个能力名之一决定(CALLBACK_MCP_SERVERS,
 * 与 daemon 的 withHelperCallbackEnv 同一份判据来源)——不需要额外参数或者
 * 数据库查询,壳自己就能判断该扮演哪种身份。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import {
  BEATRICE_HELPER_SESSION_ENV,
  BEATRICE_HELPER_SOCK_ENV,
  CALLBACK_MCP_SERVERS,
} from '@cindy/maker-cc-manager';

import { createBeatriceMcpProxyServer, PROXY_BUNDLE_VERSION } from '../mcp.js';
import { runRawStdioRelay } from '../rawRelay.js';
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
  if (!CALLBACK_MCP_SERVERS.includes(server)) {
    // 用户自定义本机 MCP:不是 Beatrice 自己写的固定能力,原样字节隧道。
    void runRawStdioRelay({ sockPath, sessionId, server })
      .then((code) => process.exit(code))
      .catch((err) => {
        console.error(`[beatrice_mcp_proxy] fatal: ${String(err?.message ?? err)}`);
        process.exit(1);
      });
    return;
  }
  void createBeatriceMcpProxyServerStdio({ sockPath, sessionId, server }).catch((err) => {
    console.error(`[beatrice_mcp_proxy] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
