/**
 * pool — keep one live SSH connection per host, shared by every consumer in
 * this process (the daemon's UI-facing ops and the MCP tools alike).
 *
 * Why this exists: a file tree issues one round trip per directory, and a
 * `connect → auth → run → close` cycle per directory means a TCP handshake
 * plus a key exchange for every folder the user clicks. The pool collapses
 * that to one handshake per host, so only the round-trip latency remains.
 *
 * Shape:
 *   - one ssh2 `Client` per host id, opened lazily, reused until idle
 *   - one SFTP session per client, also lazy and reused (opening an SFTP
 *     channel is itself a round trip; several concurrent SFTP requests
 *     multiplex over the same channel just fine)
 *   - concurrent `acquire` for the same host dedupes onto one connect
 *   - a dead connection is evicted and the operation retried once, so a
 *     silently-dropped socket surfaces as a slow success, not an error
 *   - idle connections are reaped so we don't hold sockets on hosts nobody
 *     is using
 *
 * Single writer: routing every consumer through one pool in one process also
 * means one writer for `$HOME/.ssh/known_hosts.json`.
 */

import type { Client, SFTPWrapper } from 'ssh2';

import type { HostEntry } from '../hoststore.js';
import { SshDiagError, openClient, runExec, type SshExecResult } from './connect.js';

/** Close a connection after this long with no in-flight operations. */
export const DEFAULT_IDLE_MS = 5 * 60_000;
/** How often the reaper looks for idle connections. */
const REAP_INTERVAL_MS = 30_000;

interface PoolEntry {
  client: Client;
  sftp: SFTPWrapper | null;
  sftpPending: Promise<SFTPWrapper> | null;
  /** Operations currently running on this connection. */
  inFlight: number;
  lastUsed: number;
  /** Set once the connection is known dead; never handed out again. */
  dead: boolean;
}

export interface SshPoolOptions {
  /** Operator home whose `.ssh/` holds hosts, keys and known_hosts. */
  home: string;
  idleMs?: number;
  connectTimeoutMs?: number;
  /** Injectable clock so tests don't sleep. */
  now?: () => number;
  /** Injectable connect, so tests can run the pool without a real host. */
  connect?: (host: HostEntry, secret?: string) => Promise<Client>;
}

/** Thrown operations get one retry; this marks the ones worth retrying. */
function isConnectionLost(err: unknown): boolean {
  if (err instanceof SshDiagError) {
    // Auth and host-key failures are terminal — retrying just fails slower.
    return err.code === 'SSH_CONNECT_FAILED';
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /not connected|closed|ECONNRESET|EPIPE|channel open failure/i.test(msg);
}

export class SshPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly pending = new Map<string, Promise<PoolEntry>>();
  private readonly opts: Required<SshPoolOptions>;
  private reaper: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(opts: SshPoolOptions) {
    this.opts = {
      home: opts.home,
      idleMs: opts.idleMs ?? DEFAULT_IDLE_MS,
      connectTimeoutMs: opts.connectTimeoutMs ?? 20_000,
      now: opts.now ?? (() => Date.now()),
      connect:
        opts.connect ??
        ((host, secret) =>
          openClient({
            host,
            home: opts.home,
            secret,
            connectTimeoutMs: opts.connectTimeoutMs ?? 20_000,
          })),
    };
  }

  /** Live connection count — for tests and status reporting. */
  size(): number {
    return this.entries.size;
  }

  private startReaper(): void {
    if (this.reaper || this.closed) return;
    this.reaper = setInterval(() => this.reapIdle(), REAP_INTERVAL_MS);
    // Never hold the process open just to reap.
    this.reaper.unref?.();
  }

  private reapIdle(): void {
    const now = this.opts.now();
    for (const [key, entry] of [...this.entries]) {
      if (entry.inFlight > 0) continue;
      if (now - entry.lastUsed < this.opts.idleMs) continue;
      this.evict(key, entry);
    }
    if (this.entries.size === 0 && this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
  }

  private evict(key: string, entry: PoolEntry): void {
    entry.dead = true;
    this.entries.delete(key);
    try {
      entry.client.end();
    } catch {
      // Already gone; nothing to unwind.
    }
  }

  private async connect(host: HostEntry, secret?: string): Promise<PoolEntry> {
    const client = await this.opts.connect(host, secret);
    const entry: PoolEntry = {
      client,
      sftp: null,
      sftpPending: null,
      inFlight: 0,
      lastUsed: this.opts.now(),
      dead: false,
    };
    const drop = () => {
      entry.dead = true;
      entry.sftp = null;
      entry.sftpPending = null;
      if (this.entries.get(host.id) === entry) this.entries.delete(host.id);
    };
    client.on('close', drop);
    client.on('end', drop);
    client.on('error', drop);
    return entry;
  }

  private async acquire(host: HostEntry, secret?: string): Promise<PoolEntry> {
    if (this.closed) throw new SshDiagError('INTERNAL', 'ssh pool is closed');
    const existing = this.entries.get(host.id);
    if (existing && !existing.dead) return existing;

    const inflight = this.pending.get(host.id);
    if (inflight) return inflight;

    const attempt = this.connect(host, secret)
      .then((entry) => {
        if (this.closed) {
          entry.client.end();
          throw new SshDiagError('INTERNAL', 'ssh pool is closed');
        }
        this.entries.set(host.id, entry);
        this.startReaper();
        return entry;
      })
      .finally(() => {
        this.pending.delete(host.id);
      });
    this.pending.set(host.id, attempt);
    return attempt;
  }

  /**
   * Run `fn` against a pooled connection. A connection that turns out to be
   * dead is evicted and the whole operation retried once on a fresh one.
   */
  async withClient<T>(
    host: HostEntry,
    fn: (client: Client, entry: { sftp(): Promise<SFTPWrapper> }) => Promise<T>,
    secret?: string,
    opts: { retryOnConnectionLost?: boolean } = {},
  ): Promise<T> {
    // A dead connection is still always evicted; `retryOnConnectionLost: false`
    // only stops us from re-running `fn` on the fresh one (see `exec`).
    const maxAttempts = opts.retryOnConnectionLost === false ? 1 : 2;
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const entry = await this.acquire(host, secret);
      entry.inFlight += 1;
      try {
        return await fn(entry.client, { sftp: () => this.sftpFor(entry) });
      } catch (err) {
        lastErr = err;
        if (entry.dead || isConnectionLost(err)) {
          this.evict(host.id, entry);
          continue;
        }
        throw err;
      } finally {
        entry.inFlight -= 1;
        entry.lastUsed = this.opts.now();
      }
    }
    throw lastErr;
  }

  /** Lazily open (and then reuse) this connection's SFTP session. */
  private sftpFor(entry: PoolEntry): Promise<SFTPWrapper> {
    if (entry.sftp) return Promise.resolve(entry.sftp);
    if (entry.sftpPending) return entry.sftpPending;
    const pending = new Promise<SFTPWrapper>((resolve, reject) => {
      entry.client.sftp((err, sftp) => {
        if (err) {
          reject(new SshDiagError('SSH_CONNECT_FAILED', String(err?.message ?? err)));
          return;
        }
        entry.sftp = sftp;
        sftp.on('close', () => {
          entry.sftp = null;
          entry.sftpPending = null;
        });
        resolve(sftp);
      });
    }).finally(() => {
      entry.sftpPending = null;
    });
    entry.sftpPending = pending;
    return pending;
  }

  /**
   * Convenience: run one command on the pooled connection.
   *
   * Deliberately never retried. When a connection drops mid-command we cannot
   * tell whether the remote already ran it, so a transparent retry could
   * execute `git push` or `npm install` twice and report one success. Reading a
   * directory is safe to repeat; running a command is not. The caller gets the
   * connection error and decides.
   */
  exec(
    host: HostEntry,
    command: string,
    opts: { input?: string; maxOutputBytes?: number; timeoutMs?: number; secret?: string } = {},
  ): Promise<SshExecResult> {
    return this.withClient(
      host,
      (client) =>
        runExec(client, command, {
          input: opts.input,
          maxOutputBytes: opts.maxOutputBytes,
          timeoutMs: opts.timeoutMs,
        }),
      opts.secret,
      { retryOnConnectionLost: false },
    );
  }

  /** Convenience: run `fn` against the pooled connection's SFTP session. */
  withSftp<T>(
    host: HostEntry,
    fn: (sftp: SFTPWrapper) => Promise<T>,
    secret?: string,
  ): Promise<T> {
    return this.withClient(host, (_client, entry) => entry.sftp().then(fn), secret);
  }

  /** Drop one host's connection (e.g. after its credentials changed). */
  release(hostId: string): void {
    const entry = this.entries.get(hostId);
    if (entry) this.evict(hostId, entry);
  }

  /** Close every connection; the pool refuses further work afterwards. */
  closeAll(): void {
    this.closed = true;
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
    for (const [key, entry] of [...this.entries]) this.evict(key, entry);
  }
}
