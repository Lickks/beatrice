/**
 * tools/resolve.ts — resolve a user's "which host" phrase to a configured
 * HostEntry. Mirrors cindy_ssh: id (alias) exact match first, then unique
 * hostname match; never allow un-configured hosts.
 */

import type { HostEntry } from '../hoststore.js';
import { errorPayload, hostBrief } from './_shared.js';
import type { ToolResult } from './_shared.js';

export type ResolveHostResult =
  | { ok: true; entry: HostEntry }
  | { ok: false; result: ToolResult };

export function resolveHost(hosts: HostEntry[], nameOrIp: string): ResolveHostResult {
  const byId = hosts.find((h) => h.id === nameOrIp);
  if (byId) return { ok: true, entry: byId };

  const byHostname = hosts.filter((h) => h.host === nameOrIp);
  if (byHostname.length === 1) return { ok: true, entry: byHostname[0] };
  if (byHostname.length > 1) {
    return {
      ok: false,
      result: errorPayload(
        'AMBIGUOUS_HOST',
        `host "${nameOrIp}" 命中多台已配置主机，请改用唯一的 id（candidates 里的 id 字段）指定。`,
        { candidates: byHostname.map(hostBrief) },
      ),
    };
  }

  return {
    ok: false,
    result: errorPayload(
      'HOST_NOT_FOUND',
      `"${nameOrIp}" 不在已配置的 SSH 主机里。请告知用户到「设置 → 远程主机」添加该主机，不要退回手拼 ssh 命令。`,
      { configuredHosts: hosts.map(hostBrief) },
    ),
  };
}
