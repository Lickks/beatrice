/**
 * server — the per-operator SSH helper daemon.
 *
 * One of these runs per operator, as that operator, next to the Server. It
 * owns the connection pool, so every SSH round trip the product makes — the
 * UI's file tree and terminal, and Claude's `ssh_*` tools — shares one live
 * connection per host and one writer for `~/.ssh/known_hosts.json`.
 *
 * Transport is NDJSON over a unix socket (see protocol.ts). The socket is
 * created 0600 under the operator's own state directory, so file permissions
 * are the access control: no port, nothing on the network, nothing another
 * account on the node can reach.
 *
 * Requests run concurrently. The file tree opens several directories at once
 * on first paint, and a daemon that answered them one at a time would turn
 * concurrent listings back into serial round trips.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { readHosts, type HostEntry, type SshAuth } from '../hoststore.js';
import { SshDiagError, execOnRemote } from '../ssh2/connect.js';
import { SshPool } from '../ssh2/pool.js';
import * as remotefs from '../ssh2/remotefs.js';
import { resolveHost } from '../tools/resolve.js';
import {
  encodeResponse,
  takeLines,
  type DaemonRequest,
  type DaemonResponse,
} from './protocol.js';

/** Exit when nothing has asked us to do anything for this long. */
export const DEFAULT_IDLE_EXIT_MS = 30 * 60_000;

export interface DaemonOptions {
  /** Operator home; `.ssh/` under it holds hosts, keys and known_hosts. */
  home: string;
  socketPath: string;
  /** Bundle version, echoed by `ping` so the Server can detect a stale binary. */
  version: string;
  /** Exit after this long with no requests. 0 disables self-exit. */
  idleExitMs?: number;
  log?: (msg: string) => void;
}

export interface RunningDaemon {
  socketPath: string;
  close(): Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** Build a HostEntry from raw args — used by `probe` for unsaved hosts. */
function hostFromArgs(args: Record<string, unknown>): HostEntry {
  return {
    id: String(args.id || 'probe'),
    host: String(args.host || '').trim(),
    port: Number(args.port) || 22,
    user: String(args.user || '').trim(),
    auth: (args.auth === 'password' ? 'password' : 'key') as SshAuth,
  };
}

class Daemon {
  private readonly pool: SshPool;
  private readonly opts: Required<Omit<DaemonOptions, 'log'>> & { log: (msg: string) => void };
  private lastActivity = Date.now();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private server: net.Server | null = null;
  private onIdleExit: (() => void) | null = null;

  constructor(opts: DaemonOptions) {
    this.opts = {
      home: path.resolve(opts.home),
      socketPath: opts.socketPath,
      version: opts.version,
      idleExitMs: opts.idleExitMs ?? DEFAULT_IDLE_EXIT_MS,
      log: opts.log ?? (() => {}),
    };
    this.pool = new SshPool({ home: this.opts.home });
  }

  /** Resolve a host id/hostname against the operator's saved inventory. */
  private requireSavedHost(args: Record<string, unknown>): HostEntry {
    const name = String(args.host || '').trim();
    if (!name) throw new SshDiagError('INTERNAL', 'host required');
    const resolved = resolveHost(readHosts(this.opts.home), name);
    if (!resolved.ok) {
      throw new SshDiagError('SSH_CONNECT_FAILED', `host "${name}" is not configured`);
    }
    return resolved.entry;
  }

  async dispatch(req: DaemonRequest): Promise<unknown> {
    const args = asRecord(req.args);
    switch (req.op) {
      case 'ping':
        return { version: this.opts.version, connections: this.pool.size() };

      case 'probe': {
        // A probe validates credentials for a host that may not be saved yet,
        // so it takes the secret inline and does not touch the pool.
        await execOnRemote({
          host: hostFromArgs(args),
          home: args.home ? path.resolve(String(args.home)) : this.opts.home,
          secret: String(args.secret || ''),
          command: 'true',
          connectTimeoutMs: 12_000,
          label: 'probe',
        });
        return { ok: true };
      }

      case 'exec': {
        const host = this.requireSavedHost(args);
        const command = String(args.command || '');
        if (!command.trim()) throw new SshDiagError('INTERNAL', 'command required');
        return this.pool.exec(host, command, {
          input: args.input === undefined ? undefined : String(args.input),
          maxOutputBytes: args.maxOutputBytes ? Number(args.maxOutputBytes) : undefined,
        });
      }

      case 'fs_list':
        return remotefs.listDir(this.pool, this.requireSavedHost(args), String(args.path || ''));

      case 'fs_tree':
        return remotefs.tree(this.pool, this.requireSavedHost(args), String(args.path || ''), {
          cap: args.cap ? Number(args.cap) : undefined,
          maxDepth: args.max_depth ? Number(args.max_depth) : undefined,
        });

      case 'fs_stat':
        return remotefs.stat(this.pool, this.requireSavedHost(args), String(args.path || ''));

      case 'fs_read':
        return remotefs.readFile(this.pool, this.requireSavedHost(args), String(args.path || ''), {
          maxBytes: args.max_bytes ? Number(args.max_bytes) : undefined,
        });

      case 'fs_write':
        return remotefs.writeFile(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          String(args.content ?? ''),
        );

      case 'fs_grep':
        return remotefs.grep(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          String(args.pattern || ''),
          { maxMatches: args.max_matches ? Number(args.max_matches) : undefined },
        );

      case 'release': {
        this.pool.release(String(args.host || '').trim());
        return { released: true };
      }

      default:
        throw new SshDiagError('INTERNAL', `unknown op: ${String(req.op)}`);
    }
  }

  private async handleLine(socket: net.Socket, line: string): Promise<void> {
    let req: DaemonRequest;
    try {
      req = JSON.parse(line) as DaemonRequest;
    } catch {
      this.write(socket, { id: 0, ok: false, code: 'INVALID_ARGS', message: 'request is not JSON' });
      return;
    }
    this.lastActivity = Date.now();
    try {
      const data = await this.dispatch(req);
      this.write(socket, { id: req.id, ok: true, data });
    } catch (err) {
      const code = err instanceof SshDiagError ? err.code : 'INTERNAL';
      const message = err instanceof Error ? err.message : String(err);
      this.write(socket, { id: req.id, ok: false, code, message });
    } finally {
      this.lastActivity = Date.now();
    }
  }

  private write(socket: net.Socket, res: DaemonResponse): void {
    if (socket.destroyed) return;
    socket.write(encodeResponse(res));
  }

  private onConnection(socket: net.Socket): void {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const { lines, rest } = takeLines(buffer);
      buffer = rest;
      // Deliberately not awaited: concurrent requests must not serialize.
      for (const line of lines) void this.handleLine(socket, line);
    });
    socket.on('error', () => socket.destroy());
  }

  async listen(): Promise<RunningDaemon> {
    const { socketPath } = this.opts;
    await fs.promises.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    await removeStaleSocket(socketPath);

    const server = net.createServer((socket) => this.onConnection(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    // The socket file is the access control; nothing else may reach it.
    await fs.promises.chmod(socketPath, 0o600);
    this.opts.log(`[beatrice_ssh] daemon listening on ${socketPath}`);

    if (this.opts.idleExitMs > 0) {
      this.idleTimer = setInterval(() => {
        if (Date.now() - this.lastActivity < this.opts.idleExitMs) return;
        this.opts.log('[beatrice_ssh] daemon idle, exiting');
        void this.close().then(() => this.onIdleExit?.());
      }, 60_000);
      this.idleTimer.unref?.();
    }

    return {
      socketPath,
      close: () => this.close(),
    };
  }

  /** Called when the idle timer decides to shut the process down. */
  setIdleExitHandler(fn: () => void): void {
    this.onIdleExit = fn;
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    this.pool.closeAll();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await fs.promises.rm(this.opts.socketPath, { force: true }).catch(() => {});
  }
}

/**
 * Remove a socket file left behind by a crashed daemon — but only after
 * proving nobody is listening on it, so we never unlink a live daemon's
 * socket out from under it.
 */
async function removeStaleSocket(socketPath: string): Promise<void> {
  const exists = await fs.promises
    .stat(socketPath)
    .then(() => true)
    .catch(() => false);
  if (!exists) return;

  const live = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socketPath);
    const done = (result: boolean) => {
      probe.destroy();
      resolve(result);
    };
    probe.once('connect', () => done(true));
    probe.once('error', () => done(false));
    probe.setTimeout(1_000, () => done(false));
  });
  if (live) {
    throw new Error(`another beatrice_ssh daemon is already listening on ${socketPath}`);
  }
  await fs.promises.rm(socketPath, { force: true });
}

/** Start the daemon and resolve once it is accepting connections. */
export async function startSshDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const daemon = new Daemon(opts);
  const running = await daemon.listen();
  daemon.setIdleExitHandler(() => process.exit(0));
  return running;
}
