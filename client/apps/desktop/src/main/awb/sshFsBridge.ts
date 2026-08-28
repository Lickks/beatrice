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
} from './fsBridge.js';

export interface SshWorkdirScope {
  /** Configured host id. */
  host: string;
  /** Absolute directory on that host that the tree is rooted at. */
  root: string;
}

const SSH_SCHEME = 'ssh://';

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
      // A symlink is browsable like whatever it points at; the panel only has
      // file/directory, so treat links as files rather than hiding them.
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
  const path = absPath(scope, relPath);
  const client = getAwbClientOrThrow();
  let offset = 0;
  for (;;) {
    const res = await client.rpc<{ data_b64?: string; eof?: boolean; size?: number }>(
      'ssh_fs_read_chunk',
      { host: scope.host, path, offset, length: SSH_DOWNLOAD_CHUNK_BYTES },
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
  const res = await getAwbClientOrThrow().rpc<{ type?: string; size?: number; mtime?: number }>(
    'ssh_fs_stat',
    { host: scope.host, path: absPath(scope, relPath) },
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
  }>('ssh_fs_tree', { host: scope.host, path: scope.root, cap });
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
