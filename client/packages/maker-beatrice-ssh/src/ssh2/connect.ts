/**
 * connect — one-shot ssh2 connection for the current operator's host entry.
 *
 * Auth is key-based or password (both read from $HOME/.ssh/keys/<id>); no
 * agent forwarding, no bare system `ssh` exec. Connection is per-call:
 * list/exec open the connection, run, and close — no persistent pool in v1.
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

/** Open an ssh2 Client and run one command; always closes the connection. */
export async function execOnRemote(
  opts: ConnectOptions & { command: string; input?: string; label?: string },
): Promise<SshExecResult> {
  const { host, home, command, input } = opts;
  const secret = opts.secret?.trim() ? opts.secret : readSecret(host, home);
  if (secret === null || !secret.trim()) {
    throw new SshDiagError(
      'SSH_SECRET_NOT_FOUND',
      `secret for host "${host.id}" (${host.auth}) not found at $HOME/.ssh/keys/${host.id}`,
    );
  }

  const client = new Client();
  const connectTimeoutMs = opts.connectTimeoutMs ?? 20_000;
  const maxOutputBytes = opts.maxOutputBytes ?? 512 * 1024;

  // Auth: key → privateKey; password → password. Only one is set.
  const authConfig =
    host.auth === 'password'
      ? { password: secret }
      : { privateKey: secret };

  try {
    await new Promise<void>((resolve, reject) => {
      client
        .on('ready', () => resolve())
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

    return await new Promise<SshExecResult>((resolve, reject) => {
      client.exec(command, { pty: false }, (err, stream) => {
        if (err) {
          client.end();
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
          client.end();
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
          client.end();
          reject(new SshDiagError('SSH_CONNECT_FAILED', String(e?.message ?? e)));
        });
        if (input) stream.write(input);
        stream.end();
      });
    });
  } finally {
    client.end();
  }
}
