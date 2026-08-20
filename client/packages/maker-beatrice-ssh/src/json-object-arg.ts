/**
 * json-object-arg.ts — mirrors lizi-mcps/json-object-arg.ts: string →
 * JSON.parse 还原成 object，避免个别 MCP caller 把嵌套 payload 先 stringify
 * 成字符串导致 entry schema 层 -32602。
 */

import { z } from 'zod';

const OBJECT_HINT = '（传 JSON 对象本身，不要序列化成字符串）';

function coerceStringifiedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function jsonObjectArg(description: string) {
  return z.preprocess(
    coerceStringifiedJson,
    z.record(z.string(), z.unknown()).describe(`${description}${OBJECT_HINT}`),
  );
}
