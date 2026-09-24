/**
 * tools/download.ts — ssh_download tool: copy a remote file into the AWB
 * workspace over SFTP. Streamed binary-safe; no shell/base64.
 */

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { resolveHostOrTarget } from './resolve.js';
import { mapSshError, okPayload, resolveInsideWorkspace, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { sftpGet } from '../ssh2/connect.js';
import { SFTP_TRANSFER_TIMEOUT_MS } from '../ssh2/pool.js';

export function registerDownloadTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home, pool } = ctx;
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
      let tmp: string | undefined;
      try {
        const local = resolveInsideWorkspace(String(localPath), { forWrite: true });
        const remote = String(remotePath);
        // `logs/access.log` should not fail because `logs/` isn't there yet.
        fs.mkdirSync(path.dirname(local), { recursive: true });
        // Download into a same-directory temp file first, then rename over
        // the target. Renaming (rather than sftpGet writing the target
        // directly) means a symlink planted at `local` between the
        // boundary check above and the write below just gets atomically
        // replaced, never followed (TOCTOU guard).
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
          localPath: local,
          bytes,
        });
      } catch (err) {
        if (tmp) fs.rmSync(tmp, { force: true });
        return mapSshError(err);
      }
    },
  });
}