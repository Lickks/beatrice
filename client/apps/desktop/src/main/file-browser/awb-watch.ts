/**
 * Polling watcher for AWB workspaces.
 *
 * AWB exposes fs_list but no push watcher. This registry recursively snapshots
 * the visible tree, then diffs snapshots on a fixed-delay loop. A delay is
 * scheduled only after the previous scan settles, so polls never overlap.
 */

import type { BrowserWindow } from 'electron';

import { XDT_TMP_SUFFIX } from '@cindy/file-browser-core';

import type { AwbDirEntry } from '../awb/fsBridge.js';
import { awbListDir } from '../awb/fsBridge.js';
import { readAwbCredentialsGeneration } from '../awb/store.js';
import { createLogger } from '../logger.js';
import type { FileTreeEvent } from './watcher.js';

const log = createLogger('file-browser/awb-watch');
export const AWB_WATCH_POLL_MS = 2_000;

const IGNORED_DIR_NAMES = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '__pycache__',
  'vendor',
  '.venv',
  '.cache',
  '.vs',
  '.idea',
  '.vscode-test',
  'dist',
  'build',
  'out',
  '.next',
  'target',
  'bin',
  'obj',
  'Library',
  'Temp',
  'Logs',
  'UserSettings',
  'AssetDepotOutput',
  'ChuangXiangEditorCache',
]);

interface SnapshotEntry {
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
}

type Snapshot = Map<string, SnapshotEntry>;

type TimerHandle = ReturnType<typeof setTimeout>;

export interface AwbPollingWatchDeps {
  listDir: (workdir: string, relPath?: string) => Promise<AwbDirEntry[]>;
  setTimer: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer: (timer: TimerHandle) => void;
  pollMs: number;
  getCredentialsGeneration: () => number;
}

interface RegistryEntry {
  window: BrowserWindow;
  workdir: string;
  hideMetaFiles: boolean;
  onEvent: (event: FileTreeEvent) => void;
  baseline: Snapshot | null;
  timer: TimerHandle | null;
  stopped: boolean;
  credentialsGeneration: number;
}

const defaultDeps: AwbPollingWatchDeps = {
  listDir: awbListDir,
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (timer) => clearTimeout(timer),
  pollMs: AWB_WATCH_POLL_MS,
  getCredentialsGeneration: readAwbCredentialsGeneration,
};

function pathDepth(relPath: string): number {
  return relPath.split('/').length;
}

function comparePath(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base' }) || a.localeCompare(b);
}

function shouldIgnore(entry: AwbDirEntry, hideMetaFiles: boolean): boolean {
  if (entry.relPath.endsWith(XDT_TMP_SUFFIX)) return true;
  if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') return true;
  if (hideMetaFiles && entry.name.endsWith('.meta')) return true;
  return entry.type === 'directory' && IGNORED_DIR_NAMES.has(entry.name);
}

async function scanSnapshot(
  workdir: string,
  hideMetaFiles: boolean,
  listDir: AwbPollingWatchDeps['listDir'],
): Promise<Snapshot> {
  const snapshot: Snapshot = new Map();
  const queue = [''];

  while (queue.length > 0) {
    const parent = queue.shift()!;
    const entries = [...await listDir(workdir, parent)].sort((a, b) => comparePath(a.relPath, b.relPath));
    for (const entry of entries) {
      const relPath = entry.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!relPath || shouldIgnore({ ...entry, relPath }, hideMetaFiles)) continue;
      snapshot.set(relPath, {
        type: entry.type,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
      });
      if (entry.type === 'directory') queue.push(relPath);
    }
  }

  return snapshot;
}

function diffSnapshots(workdir: string, before: Snapshot, after: Snapshot): FileTreeEvent[] {
  const removed = [...before.keys()]
    .filter((relPath) => {
      const current = after.get(relPath);
      return !current || current.type !== before.get(relPath)!.type;
    })
    .sort((a, b) => pathDepth(b) - pathDepth(a) || comparePath(a, b))
    .map<FileTreeEvent>((relPath) => ({
      workdir,
      type: before.get(relPath)!.type === 'directory' ? 'unlinkDir' : 'unlink',
      relPath,
    }));

  const added = [...after.keys()]
    .filter((relPath) => {
      const previous = before.get(relPath);
      return !previous || previous.type !== after.get(relPath)!.type;
    })
    .sort((a, b) => pathDepth(a) - pathDepth(b) || comparePath(a, b))
    .map<FileTreeEvent>((relPath) => ({
      workdir,
      type: after.get(relPath)!.type === 'directory' ? 'addDir' : 'add',
      relPath,
    }));

  const changed = [...after.keys()]
    .filter((relPath) => {
      const previous = before.get(relPath);
      const current = after.get(relPath)!;
      return previous?.type === 'file' && current.type === 'file' &&
        (previous.size !== current.size || previous.mtimeMs !== current.mtimeMs);
    })
    .sort(comparePath)
    .map<FileTreeEvent>((relPath) => ({ workdir, type: 'change', relPath }));

  return [...removed, ...added, ...changed];
}

export class AwbPollingWatchRegistry {
  private readonly entries = new Map<string, RegistryEntry>();
  private readonly deps: AwbPollingWatchDeps;

  constructor(deps: Partial<AwbPollingWatchDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps };
  }

  private key(windowId: number, workdir: string): string {
    return `${windowId}::${workdir}`;
  }

  async start(
    window: BrowserWindow,
    workdir: string,
    opts: { hideMetaFiles?: boolean },
    onEvent: (event: FileTreeEvent) => void,
  ): Promise<void> {
    const key = this.key(window.id, workdir);
    const existing = this.entries.get(key);
    if (existing) {
      // A stale entry from a previous profile would self-stop at the next poll
      // and leave the new profile without a watcher — replace it instead.
      if (existing.credentialsGeneration !== this.deps.getCredentialsGeneration()) {
        this.stop(window.id, workdir);
      } else {
        existing.onEvent = onEvent;
        return;
      }
    }

    const entry: RegistryEntry = {
      window,
      workdir,
      hideMetaFiles: opts.hideMetaFiles ?? true,
      onEvent,
      baseline: null,
      timer: null,
      stopped: false,
      credentialsGeneration: this.deps.getCredentialsGeneration(),
    };
    this.entries.set(key, entry);
    window.once('closed', () => this.stop(window.id, workdir));

    try {
      entry.baseline = await scanSnapshot(workdir, entry.hideMetaFiles, this.deps.listDir);
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      entry.stopped = true;
      throw error;
    }

    if (
      entry.stopped
      || this.entries.get(key) !== entry
      || window.isDestroyed()
      || entry.credentialsGeneration !== this.deps.getCredentialsGeneration()
    ) {
      this.stop(window.id, workdir);
      return;
    }
    this.schedule(key, entry);
  }

  stop(windowId: number, workdir: string): void {
    const key = this.key(windowId, workdir);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.stopped = true;
    if (entry.timer) {
      this.deps.clearTimer(entry.timer);
      entry.timer = null;
    }
  }

  stopAll(): void {
    for (const [key, entry] of [...this.entries]) {
      this.entries.delete(key);
      entry.stopped = true;
      if (entry.timer) this.deps.clearTimer(entry.timer);
      entry.timer = null;
    }
  }

  stopAllForWindow(windowId: number): void {
    const prefix = `${windowId}::`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.stop(windowId, key.slice(prefix.length));
    }
  }

  private schedule(key: string, entry: RegistryEntry): void {
    if (entry.stopped || this.entries.get(key) !== entry) return;
    entry.timer = this.deps.setTimer(() => {
      entry.timer = null;
      void this.poll(key, entry);
    }, this.deps.pollMs);
    entry.timer.unref?.();
  }

  private async poll(key: string, entry: RegistryEntry): Promise<void> {
    if (
      entry.stopped
      || this.entries.get(key) !== entry
      || entry.credentialsGeneration !== this.deps.getCredentialsGeneration()
    ) {
      this.stop(entry.window.id, entry.workdir);
      return;
    }
    try {
      const next = await scanSnapshot(entry.workdir, entry.hideMetaFiles, this.deps.listDir);
      if (
        entry.stopped
        || this.entries.get(key) !== entry
        || entry.window.isDestroyed()
        || entry.credentialsGeneration !== this.deps.getCredentialsGeneration()
      ) return;
      const baseline = entry.baseline;
      if (baseline) {
        for (const event of diffSnapshots(entry.workdir, baseline, next)) entry.onEvent(event);
      }
      entry.baseline = next;
    } catch (error) {
      // Keep the last successful baseline so recovery emits the complete missed diff.
      log.warn('AWB watch poll failed', { workdir: entry.workdir, error: String(error) });
    } finally {
      this.schedule(key, entry);
    }
  }
}

export const awbPollingWatchRegistry = new AwbPollingWatchRegistry();
