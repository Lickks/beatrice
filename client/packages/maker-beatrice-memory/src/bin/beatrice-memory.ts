/**
 * bin/beatrice-memory.ts — AWB 执行节点上的记忆入口,以 operator 身份运行。
 *
 * Usage:
 *   beatrice-memory.cjs --scope <key>   # beatrice_memory stdio MCP(桌面按会话注入)
 *   beatrice-memory.cjs --cli           # stdin 一个 JSON 请求 → stdout 一个 JSON 结果
 *   beatrice-memory.cjs --version
 *
 * --scope 是桌面按 resolveMemoryScopeKey 算好的分区键,和拼进系统提示词的
 * MEMORY.md 索引同源同值。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createBeatriceMemoryMcpServer } from '@cindy/mcps/memory-server';

import { runCli } from '../cli.js';
import { createNodeMemoryManager, createStderrLogger, operatorStateDir } from '../manager.js';

export const MEMORY_BUNDLE_VERSION = '1';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--version')) {
    console.log(JSON.stringify({ name: 'beatrice_memory', version: MEMORY_BUNDLE_VERSION }));
    return;
  }
  const logger = createStderrLogger();
  const stateDir = operatorStateDir();
  const manager = createNodeMemoryManager(stateDir, logger.child('manager'));

  if (argv.includes('--cli')) {
    let request: unknown;
    try {
      request = JSON.parse(await readStdin());
    } catch {
      request = null;
    }
    const result = await runCli(request, manager, stateDir);
    manager.dispose();
    process.stdout.write(JSON.stringify(result));
    return;
  }

  const scopeAt = argv.indexOf('--scope');
  const scope = scopeAt >= 0 ? (argv[scopeAt + 1] ?? '').trim() : '';
  if (!scope) {
    console.error('[beatrice_memory] fatal: --scope <key> required');
    process.exit(1);
  }
  const server = createBeatriceMemoryMcpServer({ getManager: () => manager, workdir: scope });
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(`[beatrice_memory] fatal: ${String(err?.message ?? err)}`);
  process.exit(1);
});
