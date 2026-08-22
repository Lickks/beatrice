/**
 * tools/files.ts — remote file tools that give Claude something close to its
 * local Read / Write / Edit / LS / Grep on an SSH host.
 *
 * Without these, changing one line of a remote config means `cat`-ing the file
 * out, hand-assembling a `sed`, and hoping the escaping holds — or downloading,
 * editing and re-uploading. Both are error-prone on a live machine.
 *
 * Paths are absolute, or relative to the session's bound working directory.
 */

import path from 'node:path';
import { z } from 'zod';

import { readHosts } from '../hoststore.js';
import * as remotefs from '../ssh2/remotefs.js';
import { resolveHostOrTarget } from './resolve.js';
import { mapSshError, okPayload, errorPayload, type ToolContext } from './_shared.js';
import type { ToolResult } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import type { HostEntry } from '../hoststore.js';

const HOST_ARG = z
  .string()
  .min(1)
  .optional()
  .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。');

const PATH_ARG = (what: string) =>
  z.string().min(1).describe(`${what}。绝对路径；相对路径按会话绑定的工作目录解析。`);

interface Resolved {
  entry: HostEntry;
  /** Resolve a user-supplied path against the session's working directory. */
  abs(p: string): string;
}

/**
 * Resolve host + path base for one call, or return the tool error explaining
 * what the caller needs to supply.
 */
function resolveCall(ctx: ToolContext, host: unknown): Resolved | ToolResult {
  const target = ctx.target();
  const resolved = resolveHostOrTarget(readHosts(ctx.home), host as string | undefined, target);
  if (!resolved.ok) return resolved.result;
  const explicitHost = String(host ?? '').trim();
  // Another machine's directory is meaningless, so only inherit the session
  // cwd when we are talking to the session's own host.
  const base = !explicitHost || explicitHost === target?.host ? target?.cwd : undefined;
  return {
    entry: resolved.entry,
    abs: (p: string) => {
      const value = String(p ?? '').trim();
      if (value.startsWith('/')) return value;
      if (!base) {
        throw new Error(
          `相对路径 "${value}" 需要工作目录，但这个会话没有绑定。请传绝对路径，或先绑定 SSH 目标。`,
        );
      }
      return path.posix.resolve(base, value);
    },
  };
}

function isToolResult(value: Resolved | ToolResult): value is ToolResult {
  return 'content' in value;
}

export function registerFileTools(registry: ToolRegistry, ctx: ToolContext): void {
  const { pool } = ctx;

  registry.register({
    name: 'ssh_list',
    category: 'ssh',
    description:
      '列出远端目录内容，返回 {entries:[{name,type,size,mtime}]}（一次往返，不逐个 stat）。' +
      'type 为 file/dir/link。要一次拿到整棵子树用 ssh_tree。',
    inputShape: { host: HOST_ARG, path: PATH_ARG('要列出的远端目录') },
    handler: async ({ host, path: p }) => {
      const call = resolveCall(ctx, host);
      if (isToolResult(call)) return call;
      try {
        const res = await remotefs.listDir(pool, call.entry, call.abs(String(p)));
        return okPayload({ host: call.entry.id, ...res });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });

  registry.register({
    name: 'ssh_tree',
    category: 'ssh',
    description:
      '一次往返列出远端子树（远端跑 find，不是逐层展开）。' +
      '默认跳过 .git/node_modules 等重目录与点文件，返回扁平 items:[{name,type,relPath}]。' +
      `默认上限 ${remotefs.TREE_MAX_ITEMS} 项、深度 ${remotefs.TREE_MAX_DEPTH}；truncated=true 表示被截断。`,
    inputShape: {
      host: HOST_ARG,
      path: PATH_ARG('子树根目录'),
      cap: z.number().int().positive().max(remotefs.TREE_MAX_ITEMS).optional().describe('最多返回多少项'),
      maxDepth: z.number().int().positive().max(remotefs.TREE_MAX_DEPTH).optional().describe('最大深度'),
    },
    handler: async ({ host, path: p, cap, maxDepth }) => {
      const call = resolveCall(ctx, host);
      if (isToolResult(call)) return call;
      try {
        const res = await remotefs.tree(pool, call.entry, call.abs(String(p)), {
          cap: cap === undefined ? undefined : Number(cap),
          maxDepth: maxDepth === undefined ? undefined : Number(maxDepth),
        });
        return okPayload({ host: call.entry.id, ...res });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });

  registry.register({
    name: 'ssh_read',
    category: 'ssh',
    description:
      '读远端文本文件，返回 {content,size,truncated}。' +
      '二进制文件会报错而不是返回乱码；超大文件按 maxBytes 截断（truncated=true）。' +
      '要下载二进制或整文件到工作区用 ssh_download。',
    inputShape: {
      host: HOST_ARG,
      path: PATH_ARG('要读的远端文件'),
      maxBytes: z.number().int().positive().max(remotefs.READ_MAX_BYTES).optional().describe('最多读取字节数'),
    },
    handler: async ({ host, path: p, maxBytes }) => {
      const call = resolveCall(ctx, host);
      if (isToolResult(call)) return call;
      try {
        const res = await remotefs.readFile(pool, call.entry, call.abs(String(p)), {
          maxBytes: maxBytes === undefined ? undefined : Number(maxBytes),
        });
        return okPayload({ host: call.entry.id, ...res });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });

  registry.register({
    name: 'ssh_write',
    category: 'ssh',
    description:
      '把内容整体写入远端文件（先写临时文件再 rename，断线不会留下半截文件）。' +
      '会覆盖原有内容；只改其中一段用 ssh_edit。',
    inputShape: {
      host: HOST_ARG,
      path: PATH_ARG('要写入的远端文件'),
      content: z.string().describe('文件的完整新内容'),
    },
    handler: async ({ host, path: p, content }) => {
      const call = resolveCall(ctx, host);
      if (isToolResult(call)) return call;
      try {
        const res = await remotefs.writeFile(pool, call.entry, call.abs(String(p)), String(content));
        return okPayload({ host: call.entry.id, ...res });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });

  registry.register({
    name: 'ssh_edit',
    category: 'ssh',
    description:
      '把远端文件里的 oldString 精确替换成 newString（读-替换-写，不经过 sed，无需处理转义）。' +
      'oldString 必须在文件中唯一出现，否则报错并告知实际出现次数 —— ' +
      '不唯一时请带上更多上下文，不要退回手拼 sed。',
    inputShape: {
      host: HOST_ARG,
      path: PATH_ARG('要修改的远端文件'),
      oldString: z.string().min(1).describe('要被替换的原文（须唯一出现）'),
      newString: z.string().describe('替换后的内容'),
    },
    handler: async ({ host, path: p, oldString, newString }) => {
      const call = resolveCall(ctx, host);
      if (isToolResult(call)) return call;
      try {
        const abs = call.abs(String(p));
        const current = await remotefs.readFile(pool, call.entry, abs);
        if (current.truncated) {
          return errorPayload(
            'INTERNAL',
            `文件超过读取上限，ssh_edit 无法安全改写（会截断剩余内容）：${abs}`,
          );
        }
        const needle = String(oldString);
        const occurrences = current.content.split(needle).length - 1;
        if (occurrences === 0) {
          return errorPayload('INTERNAL', `oldString 在 ${abs} 中不存在，请先用 ssh_read 确认原文。`);
        }
        if (occurrences > 1) {
          return errorPayload(
            'INTERNAL',
            `oldString 在 ${abs} 中出现 ${occurrences} 次，不唯一。请带上更多上下文使其唯一。`,
          );
        }
        const next = current.content.replace(needle, String(newString));
        const res = await remotefs.writeFile(pool, call.entry, abs, next);
        return okPayload({ host: call.entry.id, ...res, replaced: 1 });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });

  registry.register({
    name: 'ssh_grep',
    category: 'ssh',
    description:
      '在远端目录里搜索文件内容，返回 "路径:行号:内容" 的匹配行。' +
      '远端有 ripgrep 就用 rg，否则退回 grep；跳过 .git/node_modules 等重目录。' +
      '结果按 maxMatches 截断（truncated=true）。',
    inputShape: {
      host: HOST_ARG,
      path: PATH_ARG('搜索起始目录'),
      pattern: z.string().min(1).describe('要搜索的模式（作为参数传给 rg/grep，不经过 shell 解析）'),
      maxMatches: z.number().int().positive().max(2000).optional().describe('最多返回多少条匹配'),
    },
    handler: async ({ host, path: p, pattern, maxMatches }) => {
      const call = resolveCall(ctx, host);
      if (isToolResult(call)) return call;
      try {
        const res = await remotefs.grep(pool, call.entry, call.abs(String(p)), String(pattern), {
          maxMatches: maxMatches === undefined ? undefined : Number(maxMatches),
        });
        return okPayload({ host: call.entry.id, ...res });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });
}
