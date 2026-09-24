/**
 * sshFsBridge — file-browser operations against an SSH host, via the Server's
 * `ssh_fs_*` RPCs.
 *
 * Same shape as `fsBridge.ts` (AWB workspaces) so the file-browser panel can
 * dispatch on the workdir scheme and otherwise stay unchanged. The difference
 * is only where the bytes live:
 *
 *   awb://<workspace>/<rel>   → the operator's workspace on the Server
 *   ssh://<hostId>/<abs>      → a directory on a configured SSH host
 *
 * The Server hands these to the per-operator SSH helper, which pools the
 * connection — so expanding a folder costs one round trip, not one handshake.
 */

import { promises as fsPromises } from 'node:fs';

import {
  reconstructSshProjectWorkingDir,
  SSH_WORKDIR_SCHEME,
} from '../../shared/awbProfile.js';
import {
  getAwbClientOrThrow,
  scanResourcesWithCache,
  type AwbDirEntry,
  type AwbFileReadResult,
  type AwbWorkspaceScanResult,
  type WorkspaceGrepMatch,
  type WorkspaceGrepResult,
} from './fsBridge.js';

export interface SshWorkdirScope {
  /** Configured host id. */
  host: string;
  /** Absolute directory on that host that the tree is rooted at. */
  root: string;
}

const SSH_SCHEME = 'ssh://';

/**
 * 重活 RPC 的桌面侧预算。节点侧 `fs_tree` / `fs_grep` 的单次预算固定为 300s,
 * 桌面必须严格大于它,否则会先于节点放弃、把仍在跑的搜索误报成超时。
 */
export const SSH_HEAVY_RPC_TIMEOUT_MS = 330_000;

export function isSshWorkdir(workdir: string | null | undefined): boolean {
  return typeof workdir === 'string' && workdir.startsWith(SSH_WORKDIR_SCHEME);
}

/** Rebuild `ssh://host/abs` from a leftover bare path + host id. */
export function resolveSshWorkdir(
  workdir: string | null | undefined,
  remoteHostId?: string | null,
): string | null {
  return reconstructSshProjectWorkingDir(workdir, remoteHostId);
}

/** `ssh://web-1/srv/app` → `{ host: 'web-1', root: '/srv/app' }`. */
export function parseSshWorkdir(workdir: string): SshWorkdirScope {
  if (!isSshWorkdir(workdir)) throw new Error(`not an ssh workdir: ${workdir}`);
  const rest = workdir.slice(SSH_SCHEME.length);
  const slash = rest.indexOf('/');
  const host = (slash < 0 ? rest : rest.slice(0, slash)).trim();
  if (!host) throw new Error(`ssh workdir has no host: ${workdir}`);
  const root = slash < 0 ? '/' : rest.slice(slash).replace(/\/+$/, '') || '/';
  return { host, root };
}

export function buildSshWorkdir(host: string, root: string): string {
  const abs = root.startsWith('/') ? root.replace(/\/+$/, '') : `/${root}`;
  return `${SSH_SCHEME}${host}${abs || '/'}`;
}

/** Absolute remote path for a tree-relative path. */
function absPath(scope: SshWorkdirScope, relPath: string): string {
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel) return scope.root;
  return scope.root === '/' ? `/${rel}` : `${scope.root}/${rel}`;
}

function joinRel(parent: string, name: string): string {
  const p = parent.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return p ? `${p}/${name}` : name;
}

/** SFTP reports mtime in seconds; the panel wants milliseconds. */
function toMtimeMs(mtime: unknown): number {
  const value = Number(mtime) || 0;
  return value > 1e12 ? value : value * 1000;
}

export async function sshListDir(workdir: string, relPath = ''): Promise<AwbDirEntry[]> {
  const scope = parseSshWorkdir(workdir);
  const res = await getAwbClientOrThrow().rpc<{
    entries?: Array<{ name: string; type: string; size: number; mtime: number }>;
  } | null>('ssh_fs_list', { host: scope.host, path: absPath(scope, relPath) });
  const entries = Array.isArray(res?.entries) ? res!.entries! : [];
  return entries
    .filter((e) => e && e.name)
    .map<AwbDirEntry>((e) => ({
      name: e.name,
      relPath: joinRel(relPath, e.name),
      // The helper resolves a symlink to its target type, so a linked directory
      // arrives as `dir` and browses / downloads like one. Only unresolved
      // links (escapes, broken) still land in the file branch.
      type: e.type === 'dir' ? 'directory' : 'file',
      size: Number(e.size) || 0,
      mtimeMs: toMtimeMs(e.mtime),
    }))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
}

export async function sshReadFile(workdir: string, relPath: string): Promise<AwbFileReadResult> {
  const scope = parseSshWorkdir(workdir);
  const res = await getAwbClientOrThrow().rpc<{
    content?: string;
    size?: number;
    truncated?: boolean;
  }>('ssh_fs_read', { host: scope.host, path: absPath(scope, relPath) });
  const content = res.content ?? '';
  return {
    relPath,
    content,
    size: Number(res.size) || content.length,
    mtimeMs: Date.now(),
    truncated: !!res.truncated,
  };
}

/** 单片字节数,与 helper 侧 `CHUNK_MAX_BYTES` 同值(base64 后仍是一行 NDJSON)。 */
const SSH_DOWNLOAD_CHUNK_BYTES = 1024 * 1024;

/**
 * 分片拉回一个远端文件(二进制安全)。
 *
 * `sshReadFile` 是给编辑器用的文本读:拒绝二进制、2MiB 截断。下载要的是原始字节,
 * 所以走 `ssh_fs_read_chunk` 按 offset 循环,直到 daemon 报 eof。
 */
export async function sshDownloadFile(
  workdir: string,
  relPath: string,
  onChunk: (chunk: Buffer) => Promise<void> | void,
): Promise<number> {
  const scope = parseSshWorkdir(workdir);
  return downloadRemotePath(scope.host, absPath(scope, relPath), onChunk);
}

/**
 * 同上,但目标在项目目录之外——聊天里点 Claude 刚改过的远程文件用它。
 *
 * 服务端的 `ssh_fs_*` 收的本来就是那台机器上的绝对路径、不做目录限制;能读到什么
 * 由这台机器上的 SSH 凭证决定,和 Claude 在会话里读写它们是同一份权限。
 */
export async function sshDownloadFileAbs(
  workdir: string,
  remotePath: string,
  onChunk: (chunk: Buffer) => Promise<void> | void,
): Promise<number> {
  return downloadRemotePath(parseSshWorkdir(workdir).host, remotePath, onChunk);
}

async function downloadRemotePath(
  host: string,
  path: string,
  onChunk: (chunk: Buffer) => Promise<void> | void,
): Promise<number> {
  const client = getAwbClientOrThrow();
  let offset = 0;
  for (;;) {
    const res = await client.rpc<{ data_b64?: string; eof?: boolean; size?: number }>(
      'ssh_fs_read_chunk',
      { host, path, offset, length: SSH_DOWNLOAD_CHUNK_BYTES },
    );
    const chunk = Buffer.from(String(res?.data_b64 ?? ''), 'base64');
    if (chunk.length > 0) {
      await onChunk(chunk);
      offset += chunk.length;
    }
    // 空片同样收尾:daemon 漏报 eof 时不至于原地打转。
    if (res?.eof || chunk.length === 0) return offset;
  }
}

/**
 * 上传本机文件到远端。按块读本地文件、base64 走 `ssh_fs_write_chunk`,远端先写
 * `.beatrice-upload` 临时文件,最后一块才 rename 到位——传一半断线不会留下半个
 * 文件冒充成品。父目录由远端 `mkdir -p` 补。
 *
 * 管理端关掉「允许上传到 SSH 项目」时,Server 直接以 `ssh_upload_disabled` 拒绝。
 */
export async function sshUploadFile(
  workdir: string,
  relPath: string,
  localPath: string,
  onBytes?: (bytes: number) => void,
): Promise<{ relPath: string; size: number }> {
  const scope = parseSshWorkdir(workdir);
  const path = absPath(scope, relPath);
  const client = getAwbClientOrThrow();
  const handle = await fsPromises.open(localPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(SSH_DOWNLOAD_CHUNK_BYTES);
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      // 读到尾:最后一片(可能是空的)要带 last,远端才会 rename 到位。
      const last = bytesRead < buf.length;
      await client.rpc('ssh_fs_write_chunk', {
        host: scope.host,
        path,
        data_b64: buf.subarray(0, bytesRead).toString('base64'),
        offset,
        last,
      });
      offset += bytesRead;
      onBytes?.(bytesRead);
      if (last) return { relPath, size: offset };
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 远端 `mkdir -p`(上传空文件夹用;有文件的目录由 write_chunk 顺手建)。 */
export async function sshCreateFolder(workdir: string, relPath: string): Promise<void> {
  const scope = parseSshWorkdir(workdir);
  await getAwbClientOrThrow().rpc('ssh_fs_mkdir', {
    host: scope.host,
    path: absPath(scope, relPath),
  });
}

/**
 * 右键「新建文件 / 新建文件夹」的前置检查:目标已存在就报错,不动它。
 *
 * `sshWriteFile` 写空串会直接截断同名文件,`ssh_fs_mkdir` 是 `mkdir -p`、撞名
 * 静默成功——两个都不会告诉用户名字被占了。本地工作区不是这样:`createFile`
 * 用 `fs.open(abs, 'wx')`(存在即失败,见 file-browser-core 的 scanner.ts),
 * 所以这里跟本地对齐。远端是用户自己的机器,宁可回一句「已存在」,也不要无声
 * 毁掉一个文件。
 *
 * 判据取父目录的一次 listing,而不是 stat 目标再猜错误码:目标不存在时 daemon
 * 回的错误与连不上同码,靠它分辨会把「连不上」误判成「不存在」而放行。
 */
export async function sshAssertEntryFree(workdir: string, relPath: string): Promise<void> {
  const norm = String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!norm.trim()) throw new Error('a name is required');
  const cut = norm.lastIndexOf('/');
  const parent = cut < 0 ? '' : norm.slice(0, cut);
  const name = cut < 0 ? norm : norm.slice(cut + 1);
  const entries = await sshListDir(workdir, parent);
  if (entries.some((entry) => entry.name === name)) {
    throw new Error(`"${name}" already exists`);
  }
}

/** 远端改名/移动。远端拒绝覆盖已存在的目标(与 AWB 的 `fs_rename` 同语义)。 */
export async function sshRenameEntry(
  workdir: string,
  fromRel: string,
  toRel: string,
): Promise<{ relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  const scope = parseSshWorkdir(workdir);
  const res = await getAwbClientOrThrow().rpc<{ path?: string; type?: string; size?: number; mtime?: number }>(
    'ssh_fs_rename',
    { host: scope.host, path: absPath(scope, fromRel), to: absPath(scope, toRel) },
  );
  const type = res.type === 'dir' ? 'directory' : 'file';
  return {
    relPath: toRel,
    type,
    size: type === 'directory' ? 0 : Number(res.size) || 0,
    mtimeMs: toMtimeMs(res.mtime),
  };
}

/**
 * 远端删除。只删文件、符号链接和空目录——远端是用户自己的机器,没有回收站,
 * 递归删除不默认给。目录非空时 Server 会以「目录非空」拒绝,不会删一半。
 */
export async function sshDeleteEntry(workdir: string, relPath: string): Promise<void> {
  const scope = parseSshWorkdir(workdir);
  await getAwbClientOrThrow().rpc('ssh_fs_delete', {
    host: scope.host,
    path: absPath(scope, relPath),
  });
}

export async function sshWriteFile(
  workdir: string,
  relPath: string,
  content: string,
): Promise<void> {
  const scope = parseSshWorkdir(workdir);
  await getAwbClientOrThrow().rpc('ssh_fs_write', {
    host: scope.host,
    path: absPath(scope, relPath),
    content,
  });
}

export async function sshStat(
  workdir: string,
  relPath: string,
): Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  const scope = parseSshWorkdir(workdir);
  return statRemotePath(scope.host, absPath(scope, relPath));
}

/** 同上,但目标在项目目录之外(见 `sshDownloadFileAbs`)。 */
export async function sshStatAbs(
  workdir: string,
  remotePath: string,
): Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  return statRemotePath(parseSshWorkdir(workdir).host, remotePath);
}

async function statRemotePath(
  host: string,
  path: string,
): Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  const res = await getAwbClientOrThrow().rpc<{ type?: string; size?: number; mtime?: number }>(
    'ssh_fs_stat',
    { host, path },
  );
  return {
    type: res.type === 'dir' ? 'directory' : 'file',
    size: Number(res.size) || 0,
    mtimeMs: toMtimeMs(res.mtime),
  };
}

export interface SshScanItem {
  type: 'file' | 'dir';
  name: string;
  relPath: string;
}

/**
 * Whole-subtree listing for the `@` palette and search.
 *
 * One RPC, which the helper turns into one remote `find` — walking this with
 * per-directory listings would cost a round trip per folder.
 */
export async function sshScanTree(
  workdir: string,
  cap: number,
): Promise<{ items: SshScanItem[]; truncated: boolean }> {
  const scope = parseSshWorkdir(workdir);
  const res = await getAwbClientOrThrow().rpc<{
    items?: Array<{ type?: string; name?: string; relPath?: string }>;
    truncated?: boolean;
  }>(
    'ssh_fs_tree',
    { host: scope.host, path: scope.root, cap },
    { timeoutMs: SSH_HEAVY_RPC_TIMEOUT_MS },
  );
  const raw = Array.isArray(res.items) ? res.items : [];
  const items: SshScanItem[] = [];
  for (const row of raw) {
    const name = String(row?.name ?? '').trim();
    const relPath = String(row?.relPath ?? '').replace(/\\/g, '/');
    if (!name || !relPath) continue;
    items.push({ type: row?.type === 'dir' ? 'dir' : 'file', name, relPath });
    if (items.length >= cap) break;
  }
  return { items, truncated: !!res.truncated || items.length >= cap };
}

/**
 * Case-insensitive search without an `-i` flag: the helper's grep command has
 * none, so fold each ASCII letter into a `[aA]` class, which both `rg` and
 * POSIX `grep` read the same way. Everything else goes through untouched —
 * matching semantics stay the remote tool's, like upstream's remote search.
 *
 * ponytail: breaks a user-typed regex whose letters are escapes (`\d` → `\[dD]`)
 * while the Aa toggle is off; add `case_sensitive` to the helper's fs_grep if
 * regex search over SSH ever matters.
 */
function foldCaseForRemoteGrep(query: string, caseSensitive: boolean): string {
  if (caseSensitive) return query;
  return query.replace(/[a-zA-Z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
}

/**
 * `./src/app.ts:12:const x = 1` → its three parts (text may contain colons).
 *
 * The remote `rg`/`grep -n` this reads is plain "path:line:text" text, no
 * structured framing — a path itself may legally contain colons (a
 * timestamp-named log/backup file, say), which can put a colon-digits-colon
 * run in the path before the real line-number delimiter. Trying only the
 * first colon pair would mis-split those on a segment that isn't actually
 * numeric (e.g. a zero-padded `:00:` from "T10:00:00.log") and drop the
 * match outright. So this tries each colon pair left to right and takes the
 * first one whose middle segment is a plausible positive line number,
 * falling through past ones that aren't — for the ordinary case (no colons
 * before the real delimiter) that is still the first pair, unchanged.
 *
 * This is a best-effort heuristic, not a real parse: a path whose embedded
 * colon happens to be followed by digits (e.g. a file literally named
 * `notes:5:draft.txt`) still gets misread as path="notes" line=5, same as
 * before — no purely textual rule can tell those apart from the read
 * "path:line:" without the remote side framing paths unambiguously (e.g.
 * NUL-terminated), which this narrow, rare case doesn't warrant.
 */
export function parseGrepLine(line: string): { relPath: string; lineNumber: number; text: string } | null {
  let first = line.indexOf(':');
  while (first > 0) {
    const second = line.indexOf(':', first + 1);
    if (second < 0) return null;
    const lineNumber = Number(line.slice(first + 1, second));
    if (Number.isInteger(lineNumber) && lineNumber > 0) {
      const relPath = line.slice(0, first).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!relPath) return null;
      return { relPath, lineNumber, text: line.slice(second + 1) };
    }
    first = second;
  }
  return null;
}

/**
 * Highlight spans for a hit line, as UTF-8 byte offsets.
 *
 * The remote tool reports which lines matched, not where in them, so locate the
 * query literally. A regex query finds nothing here and the line simply renders
 * without highlight — the match itself is still real.
 */
function literalSpansUtf8(
  text: string,
  query: string,
  caseSensitive: boolean,
): Array<{ start: number; end: number }> {
  if (!query) return [];
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const encoder = new TextEncoder();
  const spans: Array<{ start: number; end: number }> = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    const start = encoder.encode(text.slice(0, at)).length;
    spans.push({ start, end: start + encoder.encode(text.slice(at, at + needle.length)).length });
    from = at + needle.length;
    if (spans.length >= 100) break;
  }
  return spans;
}

/**
 * Content search across an `ssh://host/dir` project.
 *
 * The Server already has this: `ssh_fs_grep` runs the remote host's `rg`, or
 * `grep -rnI` when it has none. Returns whole lines, so spans are located here.
 */
export async function sshGrep(
  workdir: string,
  query: string,
  opts: { caseSensitive: boolean; maxMatches: number },
): Promise<WorkspaceGrepResult> {
  const scope = parseSshWorkdir(workdir);
  const res = await getAwbClientOrThrow().rpc<{ matches?: string[]; truncated?: boolean }>(
    'ssh_fs_grep',
    {
      host: scope.host,
      path: scope.root,
      pattern: foldCaseForRemoteGrep(query, opts.caseSensitive),
      max_matches: opts.maxMatches,
    },
    { timeoutMs: SSH_HEAVY_RPC_TIMEOUT_MS },
  );
  const matches: WorkspaceGrepMatch[] = [];
  for (const line of Array.isArray(res.matches) ? res.matches : []) {
    const parsed = parseGrepLine(String(line ?? ''));
    if (!parsed) continue;
    matches.push({
      relPath: parsed.relPath,
      lineNumber: parsed.lineNumber,
      lineText: parsed.text,
      submatches: literalSpansUtf8(parsed.text, query, opts.caseSensitive),
    });
    if (matches.length >= opts.maxMatches) break;
  }
  return { matches, truncated: !!res.truncated || matches.length >= opts.maxMatches };
}

/**
 * `@` palette resources for an `ssh://host/dir` project.
 *
 * Same contract as `awbScanWorkspaceResources`: one unscoped remote tree per
 * workdir into the shared 30s cache, then path-aware query filtering
 * (`@src/` lists children of src) on that snapshot.
 */
export async function sshScanWorkspaceResources(
  workdir: string,
  cap?: number,
  opts?: { query?: string },
): Promise<AwbWorkspaceScanResult> {
  return scanResourcesWithCache(workdir, cap, opts, (max) => sshScanTree(workdir, max));
}
