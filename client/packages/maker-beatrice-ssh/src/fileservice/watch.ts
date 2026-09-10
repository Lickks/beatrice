/**
 * watch — remote-directory watcher for the file-service daemon.
 *
 * Node's built-in `fs.watch(dir, { recursive: true })`, not a native module:
 * the daemon is a single-file esbuild bundle on the remote host, so prebuilt
 * `.node` addons (e.g. `@parcel/watcher`) cannot ride along. Linux/macOS
 * support recursive watches natively; Windows does too.
 *
 * `fs.watch` reports only `'rename' | 'change'` plus a path relative to the
 * watched root. `'rename'` does not say add vs unlink, so one `lstat` decides.
 *
 * Filtering (same semantics as the desktop's local watcher):
 *   - the shared ignore matcher drops built-in/VCS-excluded paths, queried as
 *     both file and directory since we don't know which one changed;
 *   - in-progress atomic-write temp files (`.xdt-tmp`) are dropped so the tree
 *     never flashes a ghost row;
 *   - events coalesce over a 50ms window keyed by (type, relPath), absorbing
 *     the burst an agent/editor writes at once. Consumers refetch a whole
 *     parent directory, so duplicate events would only waste IPC.
 *
 * Lifecycle: one watcher per absolute root (repeated `watchStart` is
 * idempotent); closed on `watchStop` or when the daemon's stdin ends.
 */

import { watch as fsWatch, promises as fs, type FSWatcher } from 'node:fs';
import path from 'node:path';

import { XDT_TMP_SUFFIX, loadIgnoreMatcher, type Matcher } from '@cindy/file-browser-core';

import type { RemoteFileTreeEvent } from './protocol.js';

const COALESCE_MS = 50;

export interface WatchLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

interface WatchEntry {
  watcher: FSWatcher;
  matcher: Matcher;
  /** Coalesce buffer, keyed by `${type}::${relPath}`. */
  pending: Map<string, RemoteFileTreeEvent>;
  flushTimer: NodeJS.Timeout | null;
}

export class AbsolutePathWatchManager {
  private readonly entries = new Map<string, WatchEntry>();
  /**
   * Roots mid-startup. Between the `has` check and `entries.set` sits the
   * `await loadIgnoreMatcher`, so concurrent starts (two windows, a reconnect
   * replay) would each build a native watcher. Piggyback one startup promise.
   */
  private readonly starting = new Map<string, Promise<void>>();
  /**
   * Roots stopped while still starting: `startInner` tears its watcher down on
   * completion instead of leaving an orphan nothing will ever stop.
   */
  private readonly stopDuringStart = new Set<string>();

  constructor(
    private readonly emit: (event: RemoteFileTreeEvent) => void,
    private readonly logger: WatchLogger,
  ) {}

  /** Idempotent. A matcher/watch failure propagates as the RPC error. */
  async start(root: string, opts: { hideMetaFiles?: boolean } = {}): Promise<void> {
    if (this.entries.has(root)) return;
    const inflight = this.starting.get(root);
    if (inflight) return inflight;
    const run = this.startInner(root, opts);
    this.starting.set(root, run);
    try {
      await run;
    } finally {
      this.starting.delete(root);
      this.stopDuringStart.delete(root);
    }
  }

  private async startInner(root: string, opts: { hideMetaFiles?: boolean }): Promise<void> {
    // VCS ignore is deliberately off: the tree is a superset of git-visible
    // files, same as the desktop's remote watcher.
    const matcher = await loadIgnoreMatcher(root, {
      hideMetaFiles: opts.hideMetaFiles ?? true,
      honorVcsIgnore: false,
    });

    const entry: WatchEntry = {
      watcher: null as unknown as FSWatcher,
      matcher,
      pending: new Map(),
      flushTimer: null,
    };
    const watcher = fsWatch(root, { recursive: true }, (eventType, filename) => {
      // `filename` is occasionally null on platform edges; without a path there
      // is nothing to report — the consumer's focus refresh covers it.
      if (!filename) return;
      void this.handleRaw(root, entry, eventType, filename.toString());
    });
    watcher.on('error', (err) => {
      // Permission change / root deleted: drop this watcher; the consumer
      // falls back to manual/focus refresh.
      this.logger.warn('fs.watch error, dropping watcher', root, String(err));
      this.stop(root);
    });
    entry.watcher = watcher;

    if (this.stopDuringStart.delete(root)) {
      try {
        watcher.close();
      } catch {
        // already closed
      }
      this.logger.info('watch start cancelled by stop during startup', root);
      return;
    }
    this.entries.set(root, entry);
    this.logger.info('watch started', root);
  }

  stop(root: string): void {
    if (this.starting.has(root)) this.stopDuringStart.add(root);
    const entry = this.entries.get(root);
    if (!entry) return;
    this.entries.delete(root);
    if (entry.flushTimer) clearTimeout(entry.flushTimer);
    try {
      entry.watcher.close();
    } catch {
      // already closed
    }
    this.logger.info('watch stopped', root);
  }

  stopAll(): void {
    for (const root of [...this.starting.keys()]) this.stopDuringStart.add(root);
    for (const root of [...this.entries.keys()]) this.stop(root);
  }

  private async handleRaw(
    root: string,
    entry: WatchEntry,
    eventType: string,
    rawFilename: string,
  ): Promise<void> {
    const relPath = rawFilename.split(path.sep).join('/');
    if (relPath === '' || relPath.startsWith('..')) return;
    if (relPath.endsWith(XDT_TMP_SUFFIX)) return;
    // The matcher cannot tell file from directory, so either hit drops it.
    if (entry.matcher.ignores(relPath, false) && entry.matcher.ignores(relPath, true)) return;

    let type: RemoteFileTreeEvent['type'];
    if (eventType === 'change') {
      type = 'change';
    } else {
      try {
        await fs.lstat(path.join(root, relPath));
        type = 'add';
      } catch {
        type = 'unlink';
      }
    }
    this.enqueue(entry, { path: root, type, relPath });
  }

  private enqueue(entry: WatchEntry, event: RemoteFileTreeEvent): void {
    entry.pending.set(`${event.type}::${event.relPath}`, event);
    if (entry.flushTimer) return;
    entry.flushTimer = setTimeout(() => {
      entry.flushTimer = null;
      const batch = [...entry.pending.values()];
      entry.pending.clear();
      for (const evt of batch) this.emit(evt);
    }, COALESCE_MS);
    entry.flushTimer.unref?.();
  }
}
