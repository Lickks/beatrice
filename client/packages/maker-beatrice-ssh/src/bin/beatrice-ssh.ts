#!/usr/bin/env node
/**
 * bin/beatrice-ssh.ts — stdio MCP entry for the AWB execution node.
 *
 * The process runs as the operator child under the bwrap sandbox; HOME points
 * at that operator's home, so the MCP reads only that operator's $HOME/.ssh.
 *
 * Usage:
 *   beatrice-ssh.mjs                          # stdio MCP server (default)
 *   beatrice-ssh.mjs --version                # print bundle version
 */

import os from 'node:os';
import path from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createBeatriceSshMcpServer, SSH_BUNDLE_VERSION } from '../mcp.js';

export async function createBeatriceSshMcpServerStdio(opts?: { home?: string }): Promise<void> {
  const home = opts?.home ?? os.homedir();
  // Resolve HOME to an absolute path; os.homedir can return relative on some
  // Linux usernames, which would break path joins into $HOME/.ssh.
  const homeAbs = path.resolve(home);
  const server = createBeatriceSshMcpServer({ home: homeAbs });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function printVersion(): void {
  console.log(JSON.stringify({ name: 'beatrice_ssh', version: SSH_BUNDLE_VERSION }));
}

function main(): void {
  if (process.argv.includes('--version')) {
    printVersion();
    return;
  }
  // Example: BEATRICE_SSH_HOME=/data/operators/x/home override (used by
  // tests / debugging). In production, HOME is already the operator home.
  const overrideHome = process.env.BEATRICE_SSH_HOME;
  void createBeatriceSshMcpServerStdio({ home: overrideHome }).catch((err) => {
    console.error(`[beatrice_ssh] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
