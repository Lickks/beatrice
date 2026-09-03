/**
 * tools/exec.ts — ssh_exec tool: run a one-shot command on a configured host.
 * Command text is never echoed into logs/approval beyond a label.
 */

import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import { resolveHostOrTarget } from './resolve.js';
import { mapSshError, okPayload, truncateOutput, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { shellQuote, withWorkingDir } from '../target.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_CAP_CHARS = 32_000;

export function registerExecTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home, pool } = ctx;
  registry.register({
    name: 'ssh_exec',
    category: 'ssh',
    description:
      '在已配置的 SSH 主机上执行一条命令并返回 {stdout, stderr, exitCode}。' +
      '自动使用该主机配置的私钥认证，命令按原样在远端 shell 执行。' +
      'exitCode 非 0 会如实返回（不算工具错误），由你判断语义。' +
      `默认超时 ${DEFAULT_TIMEOUT_MS / 1000}s（可调，上限 ${MAX_TIMEOUT_MS / 1000}s）；` +
      '超过上限的任务不要靠调大 timeoutMs 硬等，改后台跑：' +
      '`nohup <cmd> >/tmp/<name>.log 2>&1 & echo $!` 拿到 pid，' +
      '之后用 ssh_read 看日志、`kill -0 <pid>` 判是否还在跑、`kill <pid>` 停。' +
      '注意：只能连已配置的主机（id 或 hostname），不要手拼 ssh 命令行。' +
      '命令默认不经过登录 shell：目标机用 nvm / conda / pyenv 之类管理工具链时，' +
      '`node` / `python` 可能 command not found，这时带上 login=true 重试一次。' +
      '不要默认开 login——登录脚本的 banner、提示符会混进 stdout 污染输出。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
      command: z.string().min(1).describe('要在远端执行的命令（原样传入远端 shell）'),
      cwd: z.string().optional().describe('远端工作目录（绝对路径）。省略则用本会话绑定的目录。'),
      timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS).optional().describe(`超时毫秒数，默认 ${DEFAULT_TIMEOUT_MS}`),
      input: z.string().optional().describe('写入远端命令 stdin 的内容（可选）'),
      login: z
        .boolean()
        .optional()
        .describe(
          '用登录 shell 执行（`bash -lc`），加载目标机用户的 profile / rc。' +
            '默认 false；只在缺 PATH 导致 command not found 时开。',
        ),
    },
    handler: async ({ host, command, cwd, timeoutMs, input, login }) => {
      const hosts = readHosts(home);
      const target = ctx.target();
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, target);
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      // Only inherit the session's directory when the session's host is the
      // one being used — another machine's path would be meaningless.
      const explicitHost = String(host ?? '').trim();
      const inheritCwd = !explicitHost || explicitHost === target?.host ? target?.cwd : undefined;
      const workingDir = cwd === undefined ? inheritCwd : String(cwd);
      const script = withWorkingDir(String(command), workingDir);
      try {
        // Pooled: a coding session runs dozens of commands on the same host,
        // and a connection per command means a TCP handshake plus a key
        // exchange before every single one.
        const run = await pool.exec(entry, login ? `bash -lc ${shellQuote(script)}` : script, {
          input: input !== undefined ? String(input) : undefined,
          timeoutMs: Number(timeoutMs) || DEFAULT_TIMEOUT_MS,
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
