/**
 * tools/exec.ts — ssh_exec tool: run a one-shot command on a configured host.
 * Command text is never echoed into logs/approval beyond a label.
 */

import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { resolveHost } from './resolve.js';
import { mapSshError, okPayload, truncateOutput } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { execOnRemote } from '../ssh2/connect.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_CAP_CHARS = 32_000;

export function registerExecTool(registry: ToolRegistry, home: string): void {
  registry.register({
    name: 'ssh_exec',
    category: 'ssh',
    description:
      '在已配置的 SSH 主机上执行一条命令并返回 {stdout, stderr, exitCode}。' +
      '自动使用该主机配置的私钥认证，命令按原样在远端 shell 执行。' +
      'exitCode 非 0 会如实返回（不算工具错误），由你判断语义。' +
      `默认超时 ${DEFAULT_TIMEOUT_MS / 1000}s（可调，上限 ${MAX_TIMEOUT_MS / 1000}s）；` +
      '更长的任务请后台跑再用本工具轮询。' +
      '注意：只能连已配置的主机（id 或 hostname），不要手拼 ssh 命令行。',
    inputShape: {
      host: z.string().min(1).describe('主机 id 或 hostname/IP（须已配置，可用 ssh_list_hosts 查看）'),
      command: z.string().min(1).describe('要在远端执行的命令（原样传入远端 shell）'),
      timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS).optional().describe(`超时毫秒数，默认 ${DEFAULT_TIMEOUT_MS}`),
      input: z.string().optional().describe('写入远端命令 stdin 的内容（可选）'),
    },
    handler: async ({ host, command, timeoutMs, input }) => {
      const hosts = readHosts(home);
      const resolved = resolveHost(hosts, String(host));
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      try {
        const run = await execOnRemote({
          host: entry,
          home,
          command: String(command),
          input: input !== undefined ? String(input) : undefined,
          connectTimeoutMs: Number(timeoutMs) || DEFAULT_TIMEOUT_MS,
        });
        const stdout = truncateOutput(run.stdout);
        const stderr = truncateOutput(run.stderr);
        return okPayload({
          host: entry.id,
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: run.exitCode,
          ...((stdout.truncated || stderr.truncated || run.truncated)
            ? { truncated: true }
            : {}),
        });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });
}
