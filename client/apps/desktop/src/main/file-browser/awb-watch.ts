/**
 * Polling watcher for AWB workspaces.
 *
 * AWB exposes fs_list but no push watcher. This registry recursively snapshots
 * the visible tree, then diffs snapshots on a fixed-delay loop. A delay is
 * scheduled only after the previous scan settles, so polls never overlap.
 */

import { BrowserWindow } from 'electron';

import { XDT_TMP_SUFFIX } from '@cindy/file-browser-core';

import type { AwbDirEntry } from '../awb/fsBridge.js';
import { awbListDir, awbWorkdirScope } from '../awb/fsBridge.js';
import { refreshAwbSession } from '../awb/controlPlane.js';
import { readAwbSessionCredentials, onAwbSessionCredentialsChanged } from '../awb/store.js';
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



interface AwbWebSocketWatchSubscriber {
  windowId: number;
  hideMetaFiles: boolean;
  onEvent: (event: FileTreeEvent) => void;
}

interface AwbWatchSocket {
  close: () => void;
  terminate: () => void;
  on(event: 'message', listener: (raw: unknown) => void): AwbWatchSocket;
  on(event: 'close', listener: (code: number) => void): AwbWatchSocket;
  on(event: 'open', listener: () => void): AwbWatchSocket;
  on(
    event: 'unexpected-response',
    listener: (request: unknown, response: { statusCode?: number }) => void,
  ): AwbWatchSocket;
  on(event: 'error', listener: (error: Error) => void): AwbWatchSocket;
}

type AwbWatchSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => Promise<AwbWatchSocket>;

async function defaultSocketFactory(
  url: string,
  headers: Record<string, string>,
): Promise<AwbWatchSocket> {
  const { WebSocket } = await import('ws');
  return new WebSocket(url, { headers }) as unknown as AwbWatchSocket;
}

interface AwbWebSocketWatchEntry {
  workdir: string;
  callbacks: Map<string, AwbWebSocketWatchSubscriber>;
  legacyWindowIds: Set<number>;
  ws: AwbWatchSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectDelayMs: number;
  stopped: boolean;
  legacy: boolean;
  refreshingAuth: boolean;
}

/**
 * Push-based AWB watcher. One Server subscription is shared by every window
 * watching the same logical workdir; old nodes fall back to the polling registry.
 */
export class AwbWebSocketWatchRegistry {
  private readonly entries = new Map<string, AwbWebSocketWatchEntry>();
  private readonly legacy = new Map<string, AwbPollingWatchRegistry>();

  private readonly socketFactory: AwbWatchSocketFactory;

  constructor(socketFactory: AwbWatchSocketFactory = defaultSocketFactory) {
    this.socketFactory = socketFactory;
    onAwbSessionCredentialsChanged(() => this.reconnectAll());
  }

  async start(
    window: BrowserWindow,
    workdir: string,
    opts: { hideMetaFiles?: boolean; subscriptionId?: string },
    onEvent: (event: FileTreeEvent) => void,
  ): Promise<void> {
    const key = workdir.trim();
    const callbackKey = `${window.id}::${opts.subscriptionId ?? 'default'}`;
    let entry = this.entries.get(key);
    if (entry) {
      entry.callbacks.set(callbackKey, {
        windowId: window.id,
        hideMetaFiles: opts.hideMetaFiles ?? true,
        onEvent,
      });
      window.once('closed', () => this.stopAllForWindow(window.id));
      if (entry.legacy) await this.ensureLegacyWindow(entry, window);
      return;
    }
    entry = {
      workdir: key,
      callbacks: new Map([
        [
          callbackKey,
          { windowId: window.id, hideMetaFiles: opts.hideMetaFiles ?? true, onEvent },
        ],
      ]),
      legacyWindowIds: new Set(),
      ws: null,
      reconnectTimer: null,
      reconnectDelayMs: 500,
      stopped: false,
      legacy: false,
      refreshingAuth: false,
    };
    this.entries.set(key, entry);
    window.once('closed', () => this.stopAllForWindow(window.id));
    try {
      await this.connect(entry);
    } catch (error) {
      log.warn('AWB fs watch initial connect failed; retrying in background', {
        workdir: entry.workdir,
        error: String(error),
      });
      this.scheduleReconnect(entry, false);
    }
  }

  stop(windowId: number, workdir: string, subscriptionId = 'default'): void {
    const key = workdir.trim();
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.callbacks.delete(`${windowId}::${subscriptionId}`);
    if (![...entry.callbacks.values()].some((item) => item.windowId === windowId)) {
      if (entry.legacyWindowIds.delete(windowId)) {
        this.legacy.get(key)?.stop(windowId, key);
      }
    }
    if (entry.callbacks.size > 0) return;
    entry.stopped = true;
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
    entry.ws?.close();
    entry.ws?.terminate();
    entry.ws = null;
    this.entries.delete(key);
    if (entry.legacy) {
      for (const legacyWindowId of entry.legacyWindowIds) {
        this.legacy.get(key)?.stop(legacyWindowId, key);
      }
      entry.legacyWindowIds.clear();
    }
  }

  stopAll(): void {
    for (const entry of [...this.entries.values()]) {
      entry.stopped = true;
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
      entry.ws?.terminate();
      entry.ws = null;
    }
    this.entries.clear();
    for (const registry of this.legacy.values()) registry.stopAll();
    this.legacy.clear();
  }

  stopAllForWindow(windowId: number): void {
    for (const entry of [...this.entries.values()]) {
      const prefix = `${windowId}::`;
      for (const callbackKey of [...entry.callbacks.keys()]) {
        if (callbackKey.startsWith(prefix)) entry.callbacks.delete(callbackKey);
      }
      if (entry.legacyWindowIds.delete(windowId)) {
        this.legacy.get(entry.workdir)?.stop(windowId, entry.workdir);
      }
      if (entry.callbacks.size === 0) this.stop(windowId, entry.workdir);
    }
  }

  private async ensureLegacyWindow(
    entry: AwbWebSocketWatchEntry,
    window: BrowserWindow,
  ): Promise<void> {
    if (entry.legacyWindowIds.has(window.id)) return;
    const registry = this.legacy.get(entry.workdir) ?? new AwbPollingWatchRegistry();
    this.legacy.set(entry.workdir, registry);
    entry.legacyWindowIds.add(window.id);
    await registry.start(
      window,
      entry.workdir,
      { hideMetaFiles: false },
      (event) => {
        const subscriber = [...entry.callbacks.values()].find(
          (item) => item.windowId === window.id,
        );
        if (!subscriber) return;
        if (subscriber.hideMetaFiles && event.relPath.endsWith('.meta')) return;
        subscriber.onEvent(event);
      },
    );
  }

  private async connect(entry: AwbWebSocketWatchEntry): Promise<void> {
    const credentials = readAwbSessionCredentials();
    if (!credentials) throw new Error('AWB session not configured');
    const scope = awbWorkdirScope(entry.workdir);
    const url = new URL(credentials.nodeUrl.replace(/^http/, 'ws') + '/fs/watch');
    url.searchParams.set('workspace', scope.workspace);
    url.searchParams.set('path', scope.rel);
    url.searchParams.set('hide_meta_files', '0');
    const ws = await this.socketFactory(url.toString(), {
      Authorization: `Bearer ${credentials.nodeAccessToken}`,
    });
    entry.ws = ws;
    ws.on('message', (raw) => this.handleMessage(entry, raw));
    ws.on('close', (code) => {
      if (entry.stopped || entry.ws !== ws) return;
      entry.ws = null;
      if (code === 4401 && !entry.refreshingAuth) {
        entry.refreshingAuth = true;
        void refreshAwbSession()
          .then(() => this.scheduleReconnect(entry, true))
          .catch(() => this.scheduleReconnect(entry, false))
          .finally(() => {
            entry.refreshingAuth = false;
          });
        return;
      }
      this.scheduleReconnect(entry, false);
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.terminate();
          reject(new Error('AWB fs watch open timeout'));
        }
      }, 10_000);
      ws.on('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          entry.reconnectDelayMs = 500;
          resolve();
        }
      });
      ws.on('unexpected-response', (_request, response) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          // 旧节点没有 /fs/watch 路由:Starlette 对不存在的 WebSocket 路由返回
          // 403(区别于 HTTP 路径的 404),Nginx 反代未放行时可能 404/405 —— 三者
          // 都按"旧节点"判定,回退共享轮询。其余码(5xx/网络错误)走重连。
          if (response.statusCode !== undefined && [403, 404, 405].includes(response.statusCode)) {
            entry.legacy = true;
          }
          ws.terminate();
          reject(new Error(`AWB fs watch rejected (${response.statusCode})`));
        }
      });
      ws.on('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
    }).catch(async (error) => {
      if (entry.legacy) {
        const registry = this.legacy.get(entry.workdir) ?? new AwbPollingWatchRegistry();
        this.legacy.set(entry.workdir, registry);
        const windowIds = new Set([...entry.callbacks.values()].map((item) => item.windowId));
        for (const windowId of windowIds) {
          const window = BrowserWindow.fromId(windowId);
          if (window) await this.ensureLegacyWindow(entry, window);
        }
        return;
      }
      throw error;
    });
    if (entry.legacy || entry.stopped || entry.ws !== ws) return;
  }

  private emit(entry: AwbWebSocketWatchEntry, event: FileTreeEvent): void {
    const sentWindows = new Set<number>();
    const subscribers = [...entry.callbacks.values()].sort((a, b) => {
      if (a.windowId !== b.windowId) return a.windowId - b.windowId;
      return Number(a.hideMetaFiles) - Number(b.hideMetaFiles);
    });
    for (const subscriber of subscribers) {
      if (sentWindows.has(subscriber.windowId)) continue;
      if (subscriber.hideMetaFiles && event.relPath.endsWith('.meta')) continue;
      sentWindows.add(subscriber.windowId);
      subscriber.onEvent(event);
    }
  }

  private handleMessage(entry: AwbWebSocketWatchEntry, raw: unknown): void {
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const frame = payload as { type?: string; events?: Array<{ type?: string; relPath?: string }> };
    if (frame.type === 'ready') {
      this.emit(entry, { workdir: entry.workdir, type: 'resync', relPath: '' });
      return;
    }
    if (frame.type === 'events' && Array.isArray(frame.events)) {
      for (const event of frame.events) {
        if (!event.relPath || !['add', 'change', 'unlink'].includes(String(event.type))) continue;
        this.emit(entry, {
          workdir: entry.workdir,
          type: event.type as FileTreeEvent['type'],
          relPath: event.relPath,
        });
      }
    }
  }

  private scheduleReconnect(entry: AwbWebSocketWatchEntry, immediate: boolean): void {
    if (entry.stopped || entry.callbacks.size === 0 || entry.reconnectTimer) return;
    const delay = immediate ? 0 : entry.reconnectDelayMs;
    entry.reconnectDelayMs = Math.min(entry.reconnectDelayMs * 2, 10_000);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      void this.connect(entry).catch(() => this.scheduleReconnect(entry, false));
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  private reconnectAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.stopped) continue;
      if (entry.legacy) {
        const windows = [...entry.legacyWindowIds];
        entry.legacyWindowIds.clear();
        for (const windowId of windows) {
          this.legacy.get(entry.workdir)?.stop(windowId, entry.workdir);
          const window = BrowserWindow.fromId(windowId);
          if (window) void this.ensureLegacyWindow(entry, window);
        }
        continue;
      }
      entry.ws?.terminate();
      entry.ws = null;
      this.scheduleReconnect(entry, true);
    }
  }
}

export const awbPollingWatchRegistry = new AwbPollingWatchRegistry();
export const awbWebSocketWatchRegistry = new AwbWebSocketWatchRegistry();
