/**
 * tools/list_hosts.ts — ssh_list_hosts tool.
 */

import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { hostBrief, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';

export function registerListHostsTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home } = ctx;
  registry.register({
    name: 'ssh_list_hosts',
    category: 'ssh',
    description:
      '列出当前用户已配置的所有 SSH 主机（id、名称、host、端口、用户）。' +
      '用户要求 ssh 到某台机器时，先用本工具确认目标主机是否已配置。',
    inputShape: {},
    handler: async () => {
      const allowed = ctx.allowedHosts();
      const hosts = readHosts(home)
        .filter((h) => !allowed || allowed.includes(h.id))
        .map(hostBrief);
      return okPayload({
        hosts,
        ...(hosts.length === 0
          ? { hint: '当前没有配置任何 SSH 主机。请告知用户到「设置 → 远程主机」添加。' }
          : {}),
      });
    },
  });
}
