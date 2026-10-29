/**
 * tools/download.ts — ssh_download tool: copy a remote file onto this machine
 * (the Server the session runs on) over SFTP. Streamed binary-safe; no shell/base64.
 */

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { resolveHostOrTarget } from './resolve.js';
import { errorPayload, mapSshError, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { sftpGet } from '../ssh2/connect.js';
import { SFTP_TRANSFER_TIMEOUT_MS } from '../ssh2/pool.js';

export function registerDownloadTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home, pool } = ctx;
  registry.register({
    name: 'ssh_download',
    category: 'ssh',
    description:
      '把已配置 SSH 主机上的一个文件用 SFTP 下载到会话所在的 Server（二进制安全，逐块传输，' +
      '先写临时文件再 rename，断线不会留下半截文件）。' +
      '参数：host=已配置主机（id 或 hostname），remotePath=远端绝对路径，' +
      'serverPath=Server 上的目标路径：绝对路径不限工作区，你账号能写的位置都行；相对路径按当前工作区解析。' +
      'Server 上已有同名文件时默认拒绝，确认要覆盖就传 overwrite:true。' +
      '不要在 Bash 里手拼 scp/base64。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
      remotePath: z.string().min(1).describe('远端文件的绝对路径（如 /var/log/nginx/access.log）'),
      serverPath: z
        .string()
        .min(1)
        .describe('Server 上的保存路径：绝对路径，或相对当前工作区（如 logs/access.log）'),
      overwrite: z.boolean().optional().describe('Server 上目标已存在时是否覆盖，默认 false'),
    },
    handler: async ({ host, remotePath, serverPath, overwrite }) => {
      const hosts = readHosts(home);
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, ctx.target(), ctx.allowedHosts());
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      let tmp: string | undefined;
      try {
        const local = path.resolve(String(serverPath));
        const remote = String(remotePath);
        const existing = fs.lstatSync(local, { throwIfNoEntry: false });
        if (existing?.isDirectory()) throw new Error(`local path is a directory: ${local}`);
        if (existing && overwrite !== true) {
          return errorPayload('INTERNAL', `${local} 已存在。确认要覆盖就传 overwrite: true。`);
        }
        // `logs/access.log` should not fail because `logs/` isn't there yet.
        fs.mkdirSync(path.dirname(local), { recursive: true });
        // Download into a same-directory temp file first, then rename over
        // the target: a transfer cut off halfway leaves the target untouched,
        // and a symlink sitting at `local` gets replaced, never followed.
        tmp = path.join(
          path.dirname(local),
          `.${path.basename(local)}.${crypto.randomBytes(6).toString('hex')}.tmp`,
        );
        await pool.withSftp(entry, (sftp) => sftpGet(sftp, remote, tmp as string), undefined, {
          timeoutMs: SFTP_TRANSFER_TIMEOUT_MS,
        });
        fs.renameSync(tmp, local);
        tmp = undefined;
        // Size comes from the local file we just wrote — the remote SFTP
        // session cannot stat a path on this machine.
        const bytes = fs.statSync(local).size;
        return okPayload({
          host: entry.id,
          remotePath: remote,
          serverPath: local,
          bytes,
        });
      } catch (err) {
        if (tmp) fs.rmSync(tmp, { force: true });
        return mapSshError(err);
      }
    },
  });
}