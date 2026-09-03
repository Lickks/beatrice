/**
 * host-search —— beatrice_host 的「按名字找文件」与「按内容搜」。
 *
 * 为什么用 node:fs 走而不是让外壳跑 `Get-ChildItem -Recurse` / `findstr`:
 * 同一段逻辑要在 Windows 和 POSIX 上给一样的结果,交给外壳就得维护两套方言、
 * 两套引号转义,还得赌目标机上装没装 rg。这里的遍历是纯 Node,行为可预期,
 * 也不受用户外壳当前状态(cd 到哪、改过什么变量)的影响。
 *
 * 形态刻意与 beatrice_ssh 的 ssh_tree(glob) / ssh_grep 一致 —— 模型已经会用。
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { DEFAULT_IGNORE_DIRS } from '../pathResolver.js';
import { decodeOutputBuffer } from '../commands/decodeOutput.js';

/** 遍历上限,防止在 C:\ 这种地方把自己走死。 */
const MAX_VISITED_FILES = 20_000;
const MAX_DEPTH = 12;
/** 单个文件超过这个大小就不搜内容了 —— 多半是构建产物或日志。 */
const MAX_GREP_FILE_BYTES = 4 * 1024 * 1024;

export type GrepOutputMode = 'content' | 'files_with_matches' | 'count';

/**
 * glob → RegExp。只认 `*`(不跨目录)、`**`(跨目录)、`?`,够覆盖 `*.ts` /
 * `src/**\/*.py` 这类用法,不引依赖。
 *
 * 不含 `/` 的模式只匹配文件名,与本机 Glob 工具以及 ssh_tree 的口径一致 ——
 * `*.ts` 应该在任意深度都命中。
 */
export function globToRegExp(pattern: string): RegExp {
  const nameOnly = !pattern.includes('/');
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` 表示「任意层目录,含零层」,所以把紧跟的斜杠一并吃掉。
        i += 1;
        if (pattern[i + 1] === '/') i += 1;
        out += '(?:.*/)?';
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(nameOnly ? `(?:^|/)${out}$` : `^${out}$`, 'i');
}

interface WalkOptions {
  /** 只回相对路径匹配这个 glob 的文件。 */
  glob?: string;
  maxDepth?: number;
  cap: number;
}

/** 从 root 往下走,回相对 root 的文件路径(用 `/` 分隔,两个平台一致)。 */
async function walkFiles(
  root: string,
  opts: WalkOptions,
): Promise<{ files: string[]; truncated: boolean }> {
  const match = opts.glob ? globToRegExp(opts.glob) : null;
  const maxDepth = Math.min(opts.maxDepth ?? MAX_DEPTH, MAX_DEPTH);
  const files: string[] = [];
  let visited = 0;
  let truncated = false;

  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (truncated || depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 权限不足或路径消失:跳过,不让整次搜索失败
    }
    for (const entry of entries) {
      if (truncated) return;
      // 点目录与重目录一律跳过,和工作区扫描同口径。
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      if (visited > MAX_VISITED_FILES) {
        truncated = true;
        return;
      }
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (match && !match.test(relPath)) continue;
      files.push(relPath);
      if (files.length >= opts.cap) {
        truncated = true;
        return;
      }
    }
  };

  await walk(root, '', 1);
  return { files, truncated };
}

export interface GlobResult {
  root: string;
  files: string[];
  truncated: boolean;
}

export async function globHostFiles(
  root: string,
  pattern: string,
  opts: { cap?: number; maxDepth?: number } = {},
): Promise<GlobResult> {
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error(`not a directory: ${root}`);
  const cap = Math.max(1, Math.min(Number(opts.cap) || 500, 2000));
  const { files, truncated } = await walkFiles(root, { glob: pattern, cap, maxDepth: opts.maxDepth });
  files.sort();
  return { root, files, truncated };
}

export interface GrepOptions {
  maxMatches?: number;
  outputMode?: GrepOutputMode;
  before?: number;
  after?: number;
  caseInsensitive?: boolean;
  /** 把 pattern 当字面量而不是正则。 */
  fixedStrings?: boolean;
  /** 只搜路径匹配这个 glob 的文件。 */
  glob?: string;
  maxDepth?: number;
}

export interface GrepResult {
  root: string;
  matches: string[];
  truncated: boolean;
  outputMode: GrepOutputMode;
}

const CONTEXT_MAX = 20;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 搜文件内容,输出形态与 ssh_grep 一致:content 回 `路径:行号:内容`,
 * files_with_matches 只回路径,count 回 `路径:命中数`。
 */
export async function grepHostFiles(
  root: string,
  pattern: string,
  opts: GrepOptions = {},
): Promise<GrepResult> {
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error(`not a directory: ${root}`);

  const mode: GrepOutputMode = opts.outputMode ?? 'content';
  const max = Math.max(1, Math.min(Number(opts.maxMatches) || 200, 2000));
  const clamp = (n: number | undefined): number =>
    Math.max(0, Math.min(Math.floor(Number(n) || 0), CONTEXT_MAX));
  const before = mode === 'content' ? clamp(opts.before) : 0;
  const after = mode === 'content' ? clamp(opts.after) : 0;

  let re: RegExp;
  try {
    re = new RegExp(
      opts.fixedStrings ? escapeRegExp(pattern) : pattern,
      opts.caseInsensitive ? 'i' : '',
    );
  } catch (err) {
    throw new Error(`invalid regular expression: ${err instanceof Error ? err.message : err}`);
  }

  // 文件数上限给得比 max 宽:max 限的是命中条数,不是扫过的文件数。
  const { files, truncated: walkTruncated } = await walkFiles(root, {
    glob: opts.glob,
    cap: MAX_VISITED_FILES,
    maxDepth: opts.maxDepth,
  });
  files.sort();

  const matches: string[] = [];
  let truncated = walkTruncated;

  for (const rel of files) {
    if (matches.length >= max) {
      truncated = true;
      break;
    }
    const abs = path.join(root, rel);
    let buf: Buffer;
    try {
      const st = await stat(abs);
      if (st.size > MAX_GREP_FILE_BYTES) continue;
      buf = await readFile(abs);
    } catch {
      continue;
    }
    // 二进制跳过而不是吐乱码,与 host_read 同口径。
    if (buf.includes(0)) continue;
    const lines = decodeOutputBuffer(buf).split(/\r?\n/);

    if (mode === 'files_with_matches') {
      if (lines.some((l) => re.test(l))) matches.push(rel);
      continue;
    }
    if (mode === 'count') {
      const n = lines.reduce((acc, l) => acc + (re.test(l) ? 1 : 0), 0);
      if (n > 0) matches.push(`${rel}:${n}`);
      continue;
    }
    for (let i = 0; i < lines.length; i += 1) {
      if (!re.test(lines[i])) continue;
      if (matches.length >= max) {
        truncated = true;
        break;
      }
      for (let c = Math.max(0, i - before); c < i; c += 1) {
        matches.push(`${rel}-${c + 1}-${lines[c]}`);
      }
      matches.push(`${rel}:${i + 1}:${lines[i]}`);
      for (let c = i + 1; c <= Math.min(lines.length - 1, i + after); c += 1) {
        matches.push(`${rel}-${c + 1}-${lines[c]}`);
      }
    }
  }

  return { root, matches, truncated, outputMode: mode };
}
