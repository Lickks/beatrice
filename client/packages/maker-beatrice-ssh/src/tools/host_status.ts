/**
 * tools/host_status.ts — ssh_host_status tool: test connectivity to a
 * configured host (open an ssh2 connection and close it).
 */

import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { resolveHost } from './resolve.js';
import { mapSshError, okPayload } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { SshDiagError, execOnRemote } from '../ssh2/connect.js';

export function registerHostStatusTool(registry: ToolRegistry, home: string): void {
  registry.register({
    name: 'ssh_host_status',
    category: 'ssh',
    description:
      '测试到某台已配置主机的 SSH 连通性与认证（连接并立即断开）。返回 ok/失败原因。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .describe('主机 id 或 hostname/IP（须已配置，可用 ssh_list_hosts 查看）'),
    },
    handler: async ({ host }) => {
      const hosts = readHosts(home);
      const resolved = resolveHost(hosts, String(host));
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      try {
        await execOnRemote({ host: entry, home, command: 'true', label: 'host-status' });
        return okPayload({
          host: entry.id,
          ok: true,
          hostname: entry.host,
          port: entry.port,
          user: entry.user,
        });
      } catch (err) {
        if (err instanceof SshDiagError) {
          return mapSshError(err);
        }
        return mapSshError(err);
      }
    },
  });
}
