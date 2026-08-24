/**
 * server-arg.ts — `--server <name>` 解析。
 *
 * 单独成模块而不是塞在 bin 里:bin 在 import 期就会 main() 起 stdio server,
 * 测试不能碰它。
 */

import { CALLBACK_MCP_SERVERS } from '@cindy/maker-cc-manager';

/** 名字必须在协议的回连名单内,否则 daemon 也不会认 —— 早失败好过起一个死壳。 */
export function parseServerArg(argv: readonly string[]): string | null {
  const idx = argv.indexOf('--server');
  const value = idx >= 0 ? (argv[idx + 1] ?? '').trim() : '';
  if (!value) return null;
  return CALLBACK_MCP_SERVERS.includes(value) ? value : null;
}
