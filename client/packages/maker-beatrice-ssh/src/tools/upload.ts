/**
 * tools/upload.ts — ssh_upload tool: copy a workspace file to a configured
 * SSH host over SFTP. Streamed binary-safe; no shell/base64.
 */

import path from 'node:path';
import fs from 'node:fs';
import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { resolveHostOrTarget } from './resolve.js';
import { mapSshError, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { sftpPut, sftpStat } from '../ssh2/connect.js';
import { SFTP_TRANSFER_TIMEOUT_MS } from '../ssh2/pool.js';

function assertWithinWorkspace(rel: string): string {
  const target = path.resolve(rel);
  const cwd = process.cwd();
  const inside = target === cwd || target.startsWith(cwd + path.sep);
  if (!inside) {
    throw new Error(`local path must stay inside the workspace (${cwd})`);
  }
  if (fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`local path is a directory; only regular files can be uploaded`);
  }
  return target;
}

export function registerUploadTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home, pool } = ctx;
  registry.register({
    name: 'ssh_upload',
    category: 'ssh',
    description:
      '把当前工作区的一个文件用 SFTP 上传到已配置 SSH 主机（二进制安全，逐块传输）。' +
      '参数：host=已配置主机（id 或 hostname），localPath=工作区内的相对路径，' +
      'remotePath=远端目标绝对路径（含文件名）。' +
      '不要在 Bash 里手拼 scp/base64。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
      localPath: z.string().min(1).describe('当前工作区内的相对路径（如 config/app.yaml）'),
      remotePath: z.string().min(1).describe('远端目标绝对路径，含文件名（如 /opt/app/app.yaml）'),
    },
    handler: async ({ host, localPath, remotePath }) => {
      const hosts = readHosts(home);
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, ctx.target());
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      try {
        const local = assertWithinWorkspace(String(localPath));
        const remote = String(remotePath);
        const bytes = await pool.withSftp(entry, async (sftp) => {
          await sftpPut(sftp, local, remote);
          return (await sftpStat(sftp, remote)).size;
        }, undefined, { timeoutMs: SFTP_TRANSFER_TIMEOUT_MS });
        return okPayload({
          host: entry.id,
          localPath: local,
          remotePath: remote,
          bytes,
        });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });
}