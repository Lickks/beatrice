/**
 * tools/download.ts — ssh_download tool: copy a remote file into the AWB
 * workspace over SFTP. Streamed binary-safe; no shell/base64.
 */

import path from 'node:path';
import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { resolveHostOrTarget } from './resolve.js';
import { mapSshError, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { downloadOnRemote } from '../ssh2/connect.js';

function assertWithinWorkspace(rel: string): string {
  const target = path.resolve(rel);
  const cwd = process.cwd();
  const inside = target === cwd || target.startsWith(cwd + path.sep);
  if (!inside) {
    throw new Error(`local path must stay inside the workspace (${cwd})`);
  }
  return target;
}

export function registerDownloadTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home } = ctx;
  registry.register({
    name: 'ssh_download',
    category: 'ssh',
    description:
      '把已配置 SSH 主机上的一个文件用 SFTP 下载到当前工作区（二进制安全，逐块传输）。' +
      '参数：host=已配置主机（id 或 hostname），remotePath=远端绝对路径，' +
      'localPath=工作区内的相对路径（不允许 .. 或越出工作区）。' +
      '不要在 Bash 里手拼 scp/base64。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
      remotePath: z.string().min(1).describe('远端文件的绝对路径（如 /var/log/nginx/access.log）'),
      localPath: z.string().min(1).describe('保存到当前工作区的相对路径（如 logs/access.log）'),
    },
    handler: async ({ host, remotePath, localPath }) => {
      const hosts = readHosts(home);
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, ctx.target());
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      try {
        const local = assertWithinWorkspace(String(localPath));
        const run = await downloadOnRemote({
          host: entry,
          home,
          remotePath: String(remotePath),
          localPath: local,
        });
        return okPayload({
          host: entry.id,
          remotePath: String(remotePath),
          localPath: local,
          bytes: run.bytes,
        });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });
}