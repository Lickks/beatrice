/**
 * connect — one-shot ssh2 connection for the current operator's host entry.
 *
 * Auth is key-based or password (both read from $HOME/.ssh/keys/<id>); no
 * agent forwarding, no bare system `ssh` exec.
 *
 * Two lifetimes live here: the one-shot helpers (`execOnRemote`,
 * `downloadOnRemote`, `uploadOnRemote`) open and close a connection per call,
 * while `openClient` + `runExec` let the pool (`pool.ts`) keep a connection
 * alive across many operations. Anything that issues more than one round trip
 * per user action must go through the pool — a file tree that reconnects per
 * directory is unusable.
 */

import { createHash } from 'node:crypto';
import { Client } from 'ssh2';

import type { HostEntry } from '../hoststore.js';
import { readSecret, readKnownHosts, writeKnownHost } from '../hoststore.js';

export type SshDiagErrorCode =
  | 'SSH_AUTH_FAILED'
  | 'SSH_CONNECT_FAILED'
  | 'SSH_SECRET_NOT_FOUND'
  | 'EXEC_TIMEOUT'
  | 'HOST_KEY_UNVERIFIED'
  | 'INTERNAL';

export class SshDiagError extends Error {
  readonly code: SshDiagErrorCode;
  constructor(code: SshDiagErrorCode, message: string) {
    super(message);
    this.name = 'SshDiagError';
    this.code = code;
  }
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** true when the output byte cap was hit and the stream was truncated. */
  truncated: boolean;
}

export interface ConnectOptions {
  host: HostEntry;
  home: string;
  /** Inline secret for unsaved probe; when omitted, read from keys/<id>. */
  secret?: string;
  /** Connection timeout ms (default 20s). */
  connectTimeoutMs?: number;
  /** Per-stream output byte cap; default 512KB. */
  maxOutputBytes?: number;
}

/** sha256 fingerprint of the SSH host key, matching ssh2's hostVerifier input. */
function hostKeyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('base64');
}

/**
 * Resolve the remote host key (TOFU): accept + persist an unknown key, and
 * reject a changed key. Mirrors the desktop FileHostKeyStore intent but kept
 * minimal and self-contained for the node bundle.
 */
function makeHostVerifier(home: string, host: string) {
  return (key: Buffer): boolean => {
    const fp = hostKeyFingerprint(key);
    const known = readKnownHosts(home);
    const existing = known[`${host}:22`] ?? known[host];
    if (existing !== undefined && existing !== fp) {
      throw new SshDiagError(
        'HOST_KEY_UNVERIFIED',
        `host key for ${host} changed; refusing to connect (potential MITM)`,
      );
    }
    writeKnownHost(home, host, fp);
    writeKnownHost(home, `${host}:22`, fp);
    return true;
  };
}

/**
 * Open an ssh2 Client with this host's auth; resolves once authenticated.
 * The caller owns close (client.end()).
 */
export function openClient(
  opts: ConnectOptions,
): Promise<Client> {
  const { host, home } = opts;
  const secret = opts.secret?.trim() ? opts.secret : readSecret(host, home);
  if (secret === null || !secret.trim()) {
    return Promise.reject(
      new SshDiagError(
        'SSH_SECRET_NOT_FOUND',
        `secret for host "${host.id}" (${host.auth}) not found at $HOME/.ssh/keys/${host.id}`,
      ),
    );
  }
  const client = new Client();
  const connectTimeoutMs = opts.connectTimeoutMs ?? 20_000;
  const authConfig =
    host.auth === 'password'
      ? { password: secret }
      : { privateKey: secret };
  return new Promise<Client>((resolve, reject) => {
    client
      .on('ready', () => resolve(client))
      .on('error', (err: Error) => {
        const msg = String(err?.message ?? err);
        if (/all configured authentication methods failed|Publickey/i.test(msg)) {
          reject(new SshDiagError('SSH_AUTH_FAILED', msg));
        } else {
          reject(new SshDiagError('SSH_CONNECT_FAILED', msg));
        }
      })
      .connect({
        host: host.host,
        port: host.port || 22,
        username: host.user,
        ...authConfig,
        readyTimeout: connectTimeoutMs,
        hostVerifier: makeHostVerifier(home, host.host),
      });
  });
}

/**
 * Run one command on an already-open client. Does NOT close the client —
 * the caller owns its lifetime (one-shot callers close, the pool reuses).
 */
export function runExec(
  client: Client,
  command: string,
  opts: { input?: string; maxOutputBytes?: number } = {},
): Promise<SshExecResult> {
  const { input } = opts;
  const maxOutputBytes = opts.maxOutputBytes ?? 512 * 1024;

  {
    return new Promise<SshExecResult>((resolve, reject) => {
      client.exec(command, { pty: false }, (err, stream) => {
        if (err) {
          reject(new SshDiagError('SSH_CONNECT_FAILED', String(err?.message ?? err)));
          return;
        }
        let stdout = '';
        let stderr = '';
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let done = false;

        const append = (buf: Buffer, acc: string, truncated: boolean): [string, boolean] => {
          if (truncated || acc.length >= maxOutputBytes) return [acc, acc.length >= maxOutputBytes];
          const remaining = maxOutputBytes - acc.length;
          if (remaining <= 0) return [acc, true];
          const take = buf.subarray(0, Math.min(remaining, buf.length));
          return [acc + take.toString('utf8'), buf.length > remaining];
        };

        stream.on('data', (d: Buffer) => {
          [stdout, stdoutTruncated] = append(d, stdout, stdoutTruncated);
        });
        stream.stderr.on('data', (d: Buffer) => {
          [stderr, stderrTruncated] = append(d, stderr, stderrTruncated);
        });
        stream.on('close', (code: number | null) => {
          if (done) return;
          done = true;
          resolve({
            stdout,
            stderr,
            exitCode: code,
            truncated: stdoutTruncated || stderrTruncated,
          });
        });
        stream.on('error', (e: Error) => {
          if (done) return;
          done = true;
          reject(new SshDiagError('SSH_CONNECT_FAILED', String(e?.message ?? e)));
        });
        if (input) stream.write(input);
        stream.end();
      });
    });
  }
}

/** Open an ssh2 Client and run one command; always closes the connection. */
export async function execOnRemote(
  opts: ConnectOptions & { command: string; input?: string; label?: string },
): Promise<SshExecResult> {
  const client = await openClient(opts);
  try {
    return await runExec(client, opts.command, {
      input: opts.input,
      maxOutputBytes: opts.maxOutputBytes,
    });
  } finally {
    client.end();
  }
}

export interface TransferResult {
  bytes: number;
}

function toTransferDiag(err: unknown): SshDiagError {
  const msg = err instanceof Error ? err.message : String(err);
  // SFTP 常见错误是可读文本；统一归为连接/传输失败。
  return new SshDiagError('SSH_CONNECT_FAILED', msg);
}

/** Download a remote file to a local path via SFTP (streamed, binary-safe). */
export async function downloadOnRemote(
  opts: ConnectOptions & { remotePath: string; localPath: string },
): Promise<TransferResult> {
  const client = await openClient(opts);
  try {
    const sftp = await new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftp) => (err ? reject(toTransferDiag(err)) : resolve(sftp)));
    });
    await new Promise<void>((resolve, reject) => {
      sftp.fastGet(opts.remotePath, opts.localPath, (err) =>
        err ? reject(toTransferDiag(err)) : resolve(),
      );
    });
    const stat = await new Promise<import('ssh2').Stats>((resolve, reject) => {
      sftp.stat(opts.localPath, (err, st) => (err ? reject(toTransferDiag(err)) : resolve(st)));
    });
    return { bytes: stat.size };
  } finally {
    client.end();
  }
}

/** Upload a local file to a remote path via SFTP (streamed, binary-safe). */
export async function uploadOnRemote(
  opts: ConnectOptions & { localPath: string; remotePath: string },
): Promise<TransferResult> {
  const client = await openClient(opts);
  try {
    const sftp = await new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftp) => (err ? reject(toTransferDiag(err)) : resolve(sftp)));
    });
    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(opts.localPath, opts.remotePath, (err) =>
        err ? reject(toTransferDiag(err)) : resolve(),
      );
    });
    const stat = await new Promise<import('ssh2').Stats>((resolve, reject) => {
      sftp.stat(opts.remotePath, (err, st) => (err ? reject(toTransferDiag(err)) : resolve(st)));
    });
    return { bytes: stat.size };
  } finally {
    client.end();
  }
}
