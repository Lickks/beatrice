/**
 * remotefs — remote file operations, shaped to keep round trips down.
 *
 * Every operation here costs at least one network round trip, so the shape of
 * the API matters more than usual. Two rules drive the design:
 *
 *   1. Listing one directory is ONE `readdir`. SFTP already returns each
 *      entry's attributes, so there is no per-entry `stat` — that would turn
 *      one round trip into one-per-file, which is exactly what makes a naive
 *      remote file tree unusable.
 *   2. Walking a subtree is ONE `exec` of `find`, not a recursive `readdir`.
 *      Recursing over SFTP costs a round trip per directory; `find` walks the
 *      whole tree on the remote side and streams back a single answer.
 *
 * Mirrors the AWB workspace fs surface (fs_list / fs_tree / fs_read /
 * fs_write / fs_stat) so the desktop can reuse its existing shape.
 */

import type { SFTPWrapper, Stats } from 'ssh2';

import { SshDiagError, runExec } from './connect.js';
import { shellQuote } from '../target.js';
import type { SshPool } from './pool.js';
import type { HostEntry } from '../hoststore.js';

/** Same ignore set as the AWB workspace scanner, so both trees look alike. */
export const TREE_IGNORE_DIRS = [
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'target',
  'build',
  'dist',
  'out',
  '.next',
  '.turbo',
  '.vite',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.cache',
  'coverage',
] as const;

export const TREE_MAX_ITEMS = 2000;
export const TREE_MAX_DEPTH = 12;
/** Refuse to read a file larger than this into a tool result. */
export const READ_MAX_BYTES = 2 * 1024 * 1024;
/** Per-chunk cap for binary reads; base64 inflates ~1.37×, still one NDJSON line. */
export const CHUNK_MAX_BYTES = 1024 * 1024;

export type RemoteEntryType = 'file' | 'dir' | 'link';

export interface RemoteEntry {
  name: string;
  type: RemoteEntryType;
  size: number;
  mtime: number;
}

export interface RemoteTreeItem {
  name: string;
  type: 'file' | 'dir';
  relPath: string;
}

/** POSIX mode bits — ssh2 exposes the raw mode, not helper predicates. */
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

function typeFromMode(mode: number | undefined): RemoteEntryType {
  const fmt = (mode ?? 0) & S_IFMT;
  if (fmt === S_IFDIR) return 'dir';
  if (fmt === S_IFLNK) return 'link';
  return 'file';
}

function sftpCall<T>(fn: (cb: (err: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    fn((err, value) => (err ? reject(new SshDiagError('SSH_CONNECT_FAILED', String(err.message ?? err))) : resolve(value)));
  });
}

/** Reject paths that are not absolute — a relative remote path is ambiguous. */
export function requireAbsolute(path: string): string {
  const trimmed = String(path ?? '').trim();
  if (!trimmed.startsWith('/')) {
    throw new SshDiagError('INTERNAL', `remote path must be absolute: ${trimmed || '(empty)'}`);
  }
  return trimmed;
}

/**
 * Expand ``~`` to the remote ``$HOME`` so a directory browser can start there.
 * ``~user`` is left alone — that is a different home.
 */
export function needsRemoteHome(path: string): boolean {
  const trimmed = String(path ?? '').trim();
  return trimmed === '~' || trimmed === '~/' || trimmed.startsWith('~/');
}

export function joinRemoteHome(home: string, path: string): string {
  const raw = String(path ?? '').trim();
  const root = requireAbsolute(home).replace(/\/+$/, '') || '/';
  if (raw === '' || raw === '~' || raw === '~/') return root;
  if (raw.startsWith('~/')) {
    const rest = raw.slice(2).replace(/^\/+/, '');
    return rest ? `${root}/${rest}` : root;
  }
  return requireAbsolute(raw);
}

async function resolveRemotePath(pool: SshPool, host: HostEntry, path: string): Promise<string> {
  if (!needsRemoteHome(path)) return requireAbsolute(path);
  const run = await pool.exec(host, 'printf %s "$HOME"');
  const home = String(run.stdout ?? '').trim();
  if (!home.startsWith('/') || home.includes('\n') || home.includes('\0')) {
    throw new SshDiagError('INTERNAL', 'could not resolve remote home');
  }
  return joinRemoteHome(home, path);
}

/** One `readdir`; entry attributes come along for free, so no per-entry stat. */
export async function listDir(
  pool: SshPool,
  host: HostEntry,
  path: string,
): Promise<{ path: string; entries: RemoteEntry[] }> {
  const dir = await resolveRemotePath(pool, host, path);
  const entries = await pool.withSftp(host, async (sftp: SFTPWrapper) => {
    const raw = await sftpCall<Array<{ filename: string; attrs: Stats }>>((cb) =>
      sftp.readdir(dir, cb as never),
    );
    return raw.map((item) => ({
      name: item.filename,
      type: typeFromMode(item.attrs?.mode),
      size: Number(item.attrs?.size ?? 0),
      mtime: Math.floor(Number(item.attrs?.mtime ?? 0)),
    }));
  });
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { path: dir, entries };
}

/** Marks the boundary between the directory and file sections of the walk. */
const TREE_SENTINEL = '---beatrice-ssh-files---';

/**
 * Build a single `find` command that lists directories then files.
 *
 * Two `find` passes rather than one with `-printf`: `-printf` is GNU-only and
 * busybox hosts are common, while `-type` and `-prune` are portable. Both
 * passes still travel in one command, so this stays one round trip.
 */
export function buildTreeCommand(
  dir: string,
  maxDepth: number,
  cap: number,
  glob?: string,
): string {
  const prune = TREE_IGNORE_DIRS.map((name) => `-name ${shellQuote(name)}`).join(' -o ');
  // Skip dot entries too, matching the AWB scanner, but keep the engine project
  // dirs a user would actually want to browse into: `.claude` (Claude Code),
  // `.codex` (Codex), and `.agents` (`.agents/skills` is a skill directory
  // shared by the Codex and Pi engines at the project level — see
  // maker-core/src/agents/codex/customization-scanner.ts and
  // maker-core/src/agents/pi/customization-scanner.ts).
  const skip = `\\( \\( ${prune} -o \\( -name '.*' ! -name '.claude' ! -name '.codex' ! -name '.agents' ! -name '.' \\) \\) -prune \\) -o`;
  const depth = `-maxdepth ${Math.max(1, Math.floor(maxDepth))}`;
  const limit = `head -n ${Math.max(1, Math.floor(cap))}`;
  // Translate a Glob-tool pattern into what find understands. `-path` matches
  // with fnmatch, where `*` already crosses `/`, so `**/` (Glob's "any number
  // of directories, including none") is simply dropped — leaving it in would
  // force at least one directory level and silently miss `src/a.ts` for
  // `src/**/*.ts`. A pattern with no `/` left is a plain name match, which
  // find applies at every depth on its own.
  const pattern = glob?.trim().replace(/\*\*\//g, '');
  const nameTest = !pattern
    ? ''
    : pattern.includes('/')
      ? `-path ${shellQuote(pattern.startsWith('./') ? pattern : `./${pattern}`)} `
      : `-name ${shellQuote(pattern)} `;
  return (
    `cd ${shellQuote(dir)} 2>/dev/null || exit 66; ` +
    // Directories are listed unfiltered: a glob selects files, and dropping
    // their parent directories would make the result unreadable.
    `{ find . ${depth} ${skip} -type d -print | ${limit}; ` +
    `echo ${shellQuote(TREE_SENTINEL)}; ` +
    `find . ${depth} ${skip} -type f ${nameTest}-print | ${limit}; }`
  );
}

/** Normalize `find`'s `./a/b` output to the `a/b` relPath the desktop uses. */
function toRelPath(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed === '.') return null;
  return trimmed.replace(/^\.\//, '');
}

/**
 * Walk a subtree in one round trip. Used for the `@` palette and search, the
 * same way AWB uses `fs_tree`.
 */
export async function tree(
  pool: SshPool,
  host: HostEntry,
  path: string,
  opts: { cap?: number; maxDepth?: number; glob?: string } = {},
): Promise<{ path: string; items: RemoteTreeItem[]; truncated: boolean }> {
  const dir = requireAbsolute(path);
  const cap = Math.min(Math.max(1, opts.cap ?? TREE_MAX_ITEMS), TREE_MAX_ITEMS);
  const maxDepth = Math.min(Math.max(1, opts.maxDepth ?? TREE_MAX_DEPTH), TREE_MAX_DEPTH);

  const run = await pool.exec(host, buildTreeCommand(dir, maxDepth, cap, opts.glob), {
    maxOutputBytes: 4 * 1024 * 1024,
  });
  if (run.exitCode === 66) {
    throw new SshDiagError('INTERNAL', `remote directory not found: ${dir}`);
  }

  const [dirsRaw = '', filesRaw = ''] = run.stdout.split(`${TREE_SENTINEL}\n`);
  const items: RemoteTreeItem[] = [];
  const push = (raw: string, type: 'dir' | 'file') => {
    for (const line of raw.split('\n')) {
      const relPath = toRelPath(line);
      if (!relPath || items.length >= cap) continue;
      const name = relPath.slice(relPath.lastIndexOf('/') + 1);
      items.push({ name, type, relPath });
    }
  };
  push(dirsRaw, 'dir');
  push(filesRaw, 'file');
  items.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { path: dir, items, truncated: items.length >= cap || run.truncated };
}

export async function stat(
  pool: SshPool,
  host: HostEntry,
  path: string,
): Promise<{ path: string; type: RemoteEntryType; size: number; mtime: number }> {
  const target = await resolveRemotePath(pool, host, path);
  return pool.withSftp(host, async (sftp) => {
    const st = await sftpCall<Stats>((cb) => sftp.lstat(target, cb as never));
    return {
      path: target,
      type: typeFromMode(st.mode),
      size: Number(st.size ?? 0),
      mtime: Math.floor(Number(st.mtime ?? 0)),
    };
  });
}

/**
 * Read a text file. Binary content is refused rather than mangled.
 *
 * `offset` / `limit` slice by line, like the local Read tool: a 4000-line file
 * that only needs one function around line 3000 should not cross the wire
 * whole, and "read the next hundred lines" should not mean guessing byte
 * offsets. The byte cap still applies first — it is what keeps a runaway file
 * from being pulled in before there is anything to slice.
 */
export async function readFile(
  pool: SshPool,
  host: HostEntry,
  path: string,
  opts: { maxBytes?: number; offset?: number; limit?: number } = {},
): Promise<{
  path: string;
  content: string;
  size: number;
  mtime: number;
  truncated: boolean;
  /** 1-based line the returned content starts at, when sliced. */
  startLine?: number;
  totalLines?: number;
}> {
  const target = requireAbsolute(path);
  const maxBytes = Math.min(Math.max(1, opts.maxBytes ?? READ_MAX_BYTES), READ_MAX_BYTES);
  const sliced = opts.offset !== undefined || opts.limit !== undefined;
  const whole = await pool.withSftp(host, async (sftp) => {
    const st = await sftpCall<Stats>((cb) => sftp.stat(target, cb as never));
    if (typeFromMode(st.mode) === 'dir') {
      throw new SshDiagError('INTERNAL', `path is a directory: ${target}`);
    }
    const size = Number(st.size ?? 0);
    const take = Math.min(size, maxBytes);
    const buf = Buffer.alloc(take);
    const handle = await sftpCall<Buffer>((cb) => sftp.open(target, 'r', cb as never));
    try {
      if (take > 0) {
        await sftpCall<number>((cb) => sftp.read(handle, buf, 0, take, 0, cb as never));
      }
    } finally {
      await sftpCall<void>((cb) => sftp.close(handle, cb as never)).catch(() => {});
    }
    if (buf.includes(0)) {
      throw new SshDiagError('INTERNAL', `BINARY_FILE: ${target}`);
    }
    return {
      path: target,
      content: buf.toString('utf8'),
      size,
      mtime: Math.floor(Number(st.mtime ?? 0)),
      truncated: size > take,
    };
  });

  if (!sliced) return whole;

  const lines = whole.content.split('\n');
  // A trailing newline yields a final empty element that is not a real line.
  const totalLines = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  const startLine = Math.max(1, Math.floor(Number(opts.offset) || 1));
  const limit = opts.limit === undefined ? totalLines : Math.max(0, Math.floor(Number(opts.limit)));
  const slice = lines.slice(startLine - 1, startLine - 1 + limit);
  return {
    ...whole,
    content: slice.join('\n'),
    startLine,
    totalLines,
    truncated: whole.truncated || startLine - 1 + limit < totalLines,
  };
}

/**
 * Read `[offset, offset+length)` as raw bytes.
 *
 * Binary-safe on purpose: unlike `readFile` this never decodes utf8 and never
 * refuses NUL bytes, so it is the transport a file download rides on. SFTP is
 * free to return a short read, so fill the buffer in a loop — one short read
 * silently truncating a chunk would corrupt the file being downloaded.
 */
export async function readFileChunk(
  pool: SshPool,
  host: HostEntry,
  path: string,
  offset: number,
  length: number,
): Promise<{ path: string; data: Buffer; eof: boolean; size: number; mtime: number }> {
  const target = await resolveRemotePath(pool, host, path);
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const want = Math.min(Math.max(0, Math.floor(Number(length) || 0)), CHUNK_MAX_BYTES);
  return pool.withSftp(host, async (sftp) => {
    const st = await sftpCall<Stats>((cb) => sftp.stat(target, cb as never));
    if (typeFromMode(st.mode) === 'dir') {
      throw new SshDiagError('INTERNAL', `path is a directory: ${target}`);
    }
    const size = Number(st.size ?? 0);
    const mtime = Math.floor(Number(st.mtime ?? 0));
    const take = Math.max(0, Math.min(want, size - start));
    const buf = Buffer.alloc(take);
    let filled = 0;
    if (take > 0) {
      const handle = await sftpCall<Buffer>((cb) => sftp.open(target, 'r', cb as never));
      try {
        while (filled < take) {
          const read = await sftpCall<number>((cb) =>
            sftp.read(handle, buf, filled, take - filled, start + filled, cb as never),
          );
          if (!read) break;
          filled += read;
        }
      } finally {
        await sftpCall<void>((cb) => sftp.close(handle, cb as never)).catch(() => {});
      }
    }
    return {
      path: target,
      data: filled === take ? buf : buf.subarray(0, filled),
      eof: start + filled >= size,
      size,
      mtime,
    };
  });
}

/** SFTP's way of saying a path component does not exist. */
function isMissingPath(err: unknown): boolean {
  const e = err as { code?: number; message?: string };
  // 2 = SSH_FX_NO_SUCH_FILE.
  return e?.code === 2 || /no such file/i.test(String(e?.message ?? ''));
}

/**
 * Write a file atomically: content lands in a sibling temp file that is then
 * renamed over the target, so a dropped connection cannot leave a half-written
 * config behind on a live machine.
 *
 * A missing parent directory is created and the write retried, matching
 * `writeFileChunk` below. Done on failure rather than up front: `mkdir -p`
 * costs a round trip, and the directory almost always already exists.
 */
export async function writeFile(
  pool: SshPool,
  host: HostEntry,
  path: string,
  content: string,
): Promise<{ path: string; bytes: number }> {
  const target = requireAbsolute(path);
  const data = Buffer.from(content, 'utf8');
  const tmp = `${target}.beatrice-tmp`;
  const attempt = (): Promise<{ path: string; bytes: number }> =>
    pool.withSftp(host, async (sftp) => {
      const handle = await sftpCall<Buffer>((cb) => sftp.open(tmp, 'w', cb as never));
      try {
        if (data.length > 0) {
          await sftpCall<number>((cb) => sftp.write(handle, data, 0, data.length, 0, cb as never));
        }
      } finally {
        await sftpCall<void>((cb) => sftp.close(handle, cb as never)).catch(() => {});
      }
      // SFTP rename fails when the target exists on many servers; remove first.
      await sftpCall<void>((cb) => sftp.unlink(target, cb as never)).catch(() => {});
      await sftpCall<void>((cb) => sftp.rename(tmp, target, cb as never));
      return { path: target, bytes: data.length };
    });

  try {
    return await attempt();
  } catch (err) {
    if (!isMissingPath(err)) throw err;
    await mkdirp(pool, host, parentDir(target));
    return attempt();
  }
}

/** Staging suffix for uploads; a dropped link leaves this, never a half target. */
const UPLOAD_TMP_SUFFIX = '.beatrice-upload';

/** Parent directory of an absolute POSIX path (`/a/b/c.txt` → `/a/b`). */
function parentDir(abs: string): string {
  const cut = abs.lastIndexOf('/');
  return cut > 0 ? abs.slice(0, cut) : '/';
}

/** `mkdir -p` in one round trip — recursing over SFTP costs one per level. */
export async function mkdirp(
  pool: SshPool,
  host: HostEntry,
  path: string,
): Promise<{ path: string }> {
  const dir = requireAbsolute(path);
  const run = await pool.exec(host, `mkdir -p -- ${shellQuote(dir)}`);
  if (run.exitCode !== 0) {
    throw new SshDiagError(
      'INTERNAL',
      `remote mkdir failed: ${run.stderr.trim() || `exit ${run.exitCode}`}`,
    );
  }
  return { path: dir };
}

/**
 * Write one byte range of an upload into a staging file, renaming it over the
 * target on the last chunk. Binary-safe (bytes, not utf8) and size-unbounded,
 * which is what `writeFile` above is not — that one is the text editor's save.
 *
 * Stateless on purpose: each call opens the staging file itself, so a dropped
 * connection mid-upload leaves a `.beatrice-upload` sibling and nothing else,
 * and the retry starts from offset 0 with a fresh `w` open.
 *
 * ponytail: opens/closes the staging handle per chunk (3 extra round trips per
 * chunk). Cache the handle keyed by staging path if upload speed matters.
 */
export async function writeFileChunk(
  pool: SshPool,
  host: HostEntry,
  path: string,
  data: Buffer,
  offset: number,
  last: boolean,
): Promise<{ path: string; bytes: number; done: boolean }> {
  const target = requireAbsolute(path);
  const tmp = `${target}${UPLOAD_TMP_SUFFIX}`;
  if (offset === 0) await mkdirp(pool, host, parentDir(target));
  return pool.withSftp(host, async (sftp) => {
    const handle = await sftpCall<Buffer>((cb) =>
      sftp.open(tmp, offset === 0 ? 'w' : 'r+', cb as never),
    );
    try {
      if (data.length > 0) {
        await sftpCall<number>((cb) =>
          sftp.write(handle, data, 0, data.length, offset, cb as never),
        );
      }
    } finally {
      await sftpCall<void>((cb) => sftp.close(handle, cb as never)).catch(() => {});
    }
    if (!last) return { path: target, bytes: data.length, done: false };
    // SFTP rename fails when the target exists on many servers; remove first.
    await sftpCall<void>((cb) => sftp.unlink(target, cb as never)).catch(() => {});
    await sftpCall<void>((cb) => sftp.rename(tmp, target, cb as never));
    return { path: target, bytes: data.length, done: true };
  });
}

/** What the caller wants back, mirroring the local Grep tool's output_mode. */
export type GrepOutputMode = 'content' | 'files_with_matches' | 'count';

export interface GrepOptions {
  maxMatches?: number;
  outputMode?: GrepOutputMode;
  /** Lines of context around each match; `content` mode only. */
  before?: number;
  after?: number;
  caseInsensitive?: boolean;
  /** Treat the pattern as a literal string rather than a regex. */
  fixedStrings?: boolean;
  /** Only search paths matching this shell glob, e.g. `*.ts`. */
  glob?: string;
}

const CONTEXT_MAX = 20;

/**
 * Search file contents, preferring the remote's ripgrep when it has one.
 *
 * The shape follows the local Grep tool deliberately: without context lines and
 * the files-only / count modes, finding one thing costs a search plus a read
 * plus often a second search — three round trips where one would do.
 */
export async function grep(
  pool: SshPool,
  host: HostEntry,
  dir: string,
  pattern: string,
  opts: GrepOptions = {},
): Promise<{
  matches: string[];
  truncated: boolean;
  tool: 'rg' | 'grep';
  outputMode: GrepOutputMode;
}> {
  const root = requireAbsolute(dir);
  const max = Math.max(1, Math.min(opts.maxMatches ?? 200, 2000));
  const mode: GrepOutputMode = opts.outputMode ?? 'content';
  const quoted = shellQuote(pattern);
  const excludes = TREE_IGNORE_DIRS.map((d) => `--exclude-dir=${shellQuote(d)}`).join(' ');

  const clampContext = (n: number | undefined): number =>
    Math.max(0, Math.min(Math.floor(Number(n) || 0), CONTEXT_MAX));
  const before = mode === 'content' ? clampContext(opts.before) : 0;
  const after = mode === 'content' ? clampContext(opts.after) : 0;

  // Flags both tools spell the same way.
  const shared = [
    opts.caseInsensitive ? '-i' : '',
    opts.fixedStrings ? '-F' : '',
    before ? `-B ${before}` : '',
    after ? `-A ${after}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const modeFlag = mode === 'files_with_matches' ? '-l' : mode === 'count' ? '-c' : '';

  const rgGlob = opts.glob ? `--glob ${shellQuote(opts.glob)}` : '';
  // grep has no --glob; `--include` is the same idea and is widely supported.
  const grepGlob = opts.glob ? `--include=${shellQuote(opts.glob)}` : '';

  // `grep -c` prints a line for every file it looked at, zero matches included;
  // rg omits those. Drop them so the two tools return the same thing.
  const dropZeroCounts = mode === 'count' ? " | grep -v ':0$'" : '';

  const command =
    `cd ${shellQuote(root)} 2>/dev/null || exit 66; ` +
    `if command -v rg >/dev/null 2>&1; then ` +
    `echo RG; rg --no-heading --line-number --color never ${shared} ${modeFlag} ${rgGlob} ` +
    `-e ${quoted} . | head -n ${max}; ` +
    `else echo GREP; grep -rnI ${excludes} ${shared} ${modeFlag} ${grepGlob} ` +
    `-e ${quoted} .${dropZeroCounts} | head -n ${max}; fi`;

  const run = await pool.exec(host, command, { maxOutputBytes: 1024 * 1024 });
  if (run.exitCode === 66) {
    throw new SshDiagError('INTERNAL', `remote directory not found: ${root}`);
  }
  const lines = run.stdout.split('\n');
  const tool = lines[0]?.trim() === 'RG' ? 'rg' : 'grep';
  const matches = lines.slice(1).filter((l) => l.trim().length > 0);
  return { matches, truncated: matches.length >= max || run.truncated, tool, outputMode: mode };
}
