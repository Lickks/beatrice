import { createTwoFilesPatch } from 'diff';

import type { TurnChangeIncompleteReason } from '../../shared/turnChangeSet.js';
import { TURN_CHANGE_SET_MAX_DIFF_BYTES } from '../../shared/turnChangeSet.js';
import { detectSensitivePath } from '../security/sensitivePath.js';
import {
  awbEnsureWorkspaceNamed,
  awbListDir,
  awbReadFile,
  parseAwbWorkdir,
  type AwbDirEntry,
} from './fsBridge.js';

const MAX_FILES = 200;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_DEPTH = 12;
const IGNORE_DIRS = new Set([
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
]);

interface AwbSnapshotFile {
  text: string;
}

export interface AwbWorkspaceSnapshot {
  files: Map<string, AwbSnapshotFile>;
  /** Successful, complete directory listings keyed by directory-relative path. */
  completeDirectoryEntries: Map<string, Set<string>>;
  incompleteReasons: Set<TurnChangeIncompleteReason>;
  capturedBytes: number;
}

export interface AwbSnapshotDeps {
  ensureWorkspaceNamed: (name: string) => Promise<void>;
  listDir: (workdir: string, relPath?: string) => Promise<AwbDirEntry[]>;
  readFile: (workdir: string, relPath: string) => Promise<{ content: string; size: number }>;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function normalizeRelativePath(value: string): string | null {
  const normalized = value.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

export async function captureAwbWorkspaceSnapshotWithDeps(
  workdir: string,
  deps: AwbSnapshotDeps,
): Promise<AwbWorkspaceSnapshot> {
  await deps.ensureWorkspaceNamed(parseAwbWorkdir(workdir));
  const snapshot: AwbWorkspaceSnapshot = {
    files: new Map(),
    completeDirectoryEntries: new Map(),
    incompleteReasons: new Set(),
    capturedBytes: 0,
  };
  const queue: Array<{ relPath: string; depth: number }> = [{ relPath: '', depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries: AwbDirEntry[];
    try {
      entries = await deps.listDir(workdir, current.relPath);
    } catch {
      snapshot.incompleteReasons.add('read-failed');
      continue;
    }
    const listedPaths = new Set<string>();
    snapshot.completeDirectoryEntries.set(current.relPath, listedPaths);
    for (const entry of entries) {
      const relPath = normalizeRelativePath(entry.relPath);
      if (!relPath) {
        snapshot.incompleteReasons.add('outside-workspace');
        continue;
      }
      listedPaths.add(relPath);
      if (entry.type === 'directory') {
        if (IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        if (current.depth >= MAX_DEPTH) {
          snapshot.incompleteReasons.add('diff-too-large');
          continue;
        }
        queue.push({ relPath, depth: current.depth + 1 });
        continue;
      }
      if (detectSensitivePath(relPath, { allowEnvTemplates: true })) {
        snapshot.incompleteReasons.add('sensitive-file');
        continue;
      }
      if (snapshot.files.size >= MAX_FILES) {
        snapshot.incompleteReasons.add('diff-too-large');
        return snapshot;
      }
      if (entry.size > MAX_FILE_BYTES) {
        snapshot.incompleteReasons.add('file-too-large');
        continue;
      }
      if (snapshot.capturedBytes + Math.max(0, entry.size) > MAX_TOTAL_BYTES) {
        snapshot.incompleteReasons.add('diff-too-large');
        return snapshot;
      }
      try {
        const file = await deps.readFile(workdir, relPath);
        const bytes = byteLength(file.content);
        if (bytes > MAX_FILE_BYTES) {
          snapshot.incompleteReasons.add('file-too-large');
          continue;
        }
        if (snapshot.capturedBytes + bytes > MAX_TOTAL_BYTES) {
          snapshot.incompleteReasons.add('diff-too-large');
          return snapshot;
        }
        snapshot.files.set(relPath, { text: file.content });
        snapshot.capturedBytes += bytes;
      } catch {
        snapshot.incompleteReasons.add('read-failed');
      }
    }
  }
  return snapshot;
}

function parentRelativePath(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash < 0 ? '' : relPath.slice(0, slash);
}

/**
 * Absence is known only when a successful listing omitted the path. An omitted
 * ancestor also proves every descendant absent; caps and read failures do not.
 */
export function isAwbSnapshotPathKnownAbsent(
  snapshot: AwbWorkspaceSnapshot,
  relPath: string,
): boolean {
  let candidate = relPath;
  for (;;) {
    const parent = parentRelativePath(candidate);
    const entries = snapshot.completeDirectoryEntries.get(parent);
    if (entries && !entries.has(candidate)) return true;
    if (!parent) return false;
    candidate = parent;
  }
}

export function buildAwbWorkspaceUnifiedDiff(
  before: AwbWorkspaceSnapshot,
  after: AwbWorkspaceSnapshot,
): { unifiedDiff: string; incompleteReasons: TurnChangeIncompleteReason[] } {
  const incompleteReasons = new Set([...before.incompleteReasons, ...after.incompleteReasons]);
  let unifiedDiff = '';
  const paths = [...new Set([...before.files.keys(), ...after.files.keys()])].sort();
  for (const relPath of paths) {
    const oldFile = before.files.get(relPath);
    const newFile = after.files.get(relPath);
    if (oldFile?.text === newFile?.text && Boolean(oldFile) === Boolean(newFile)) continue;
    if (!oldFile && !isAwbSnapshotPathKnownAbsent(before, relPath)) {
      incompleteReasons.add('read-failed');
      continue;
    }
    if (!newFile && !isAwbSnapshotPathKnownAbsent(after, relPath)) {
      incompleteReasons.add('read-failed');
      continue;
    }
    const oldName = oldFile ? `a/${relPath}` : '/dev/null';
    const newName = newFile ? `b/${relPath}` : '/dev/null';
    const mode = !oldFile && newFile
      ? 'new file mode 100644\n'
      : oldFile && !newFile
        ? 'deleted file mode 100644\n'
        : '';
    const patch = [
      `diff --git a/${relPath} b/${relPath}\n`,
      mode,
      createTwoFilesPatch(oldName, newName, oldFile?.text ?? '', newFile?.text ?? '', '', '', { context: 3 }),
    ].join('');
    if (byteLength(unifiedDiff) + byteLength(patch) > TURN_CHANGE_SET_MAX_DIFF_BYTES) {
      incompleteReasons.add('diff-too-large');
      break;
    }
    unifiedDiff += patch;
  }
  return { unifiedDiff, incompleteReasons: [...incompleteReasons] };
}

export async function captureAwbWorkspaceSnapshot(
  workdir: string,
): Promise<AwbWorkspaceSnapshot> {
  return captureAwbWorkspaceSnapshotWithDeps(workdir, {
    ensureWorkspaceNamed: awbEnsureWorkspaceNamed,
    listDir: awbListDir,
    readFile: awbReadFile,
  });
}
