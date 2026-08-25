/**
 * shell — an interactive pty on a remote host, for the terminal panel.
 *
 * The channel rides the pooled connection: SSH multiplexes channels, so a
 * terminal costs a channel rather than a whole new handshake, and a session
 * that already listed files opens its shell immediately.
 *
 * Lifetime is owned by whoever opened it. The daemon ties each shell to the
 * socket connection that requested it, so closing the terminal tab (which
 * closes the WebSocket, which closes that socket) tears the remote pty down —
 * no orphaned shells accumulating on the customer's machine.
 */

import type { ClientChannel } from 'ssh2';

import { SshDiagError } from './connect.js';
import { shellQuote } from '../target.js';
import type { SshPool } from './pool.js';
import type { HostEntry } from '../hoststore.js';

export interface OpenShellOptions {
  cols?: number;
  rows?: number;
  /** Directory to start in; the shell `cd`s there before handing over. */
  cwd?: string;
  term?: string;
}

export interface RemoteShell {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface ShellHandlers {
  onData(chunk: Buffer): void;
  onExit(code: number | null): void;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/**
 * Open a pty and stream it to `handlers`.
 *
 * Note the connection is held for the shell's whole life: `withClient` only
 * resolves once the shell ends, which is what keeps the pool from reaping the
 * connection under a terminal the user left open.
 */
export function openShell(
  pool: SshPool,
  host: HostEntry,
  opts: OpenShellOptions,
  handlers: ShellHandlers,
): Promise<RemoteShell> {
  const cols = Math.max(1, Math.floor(opts.cols ?? DEFAULT_COLS));
  const rows = Math.max(1, Math.floor(opts.rows ?? DEFAULT_ROWS));
  const term = opts.term || 'xterm-256color';

  return new Promise<RemoteShell>((resolveShell, rejectShell) => {
    let settled = false;
    void pool
      .withClient(host, (client) => {
        return new Promise<void>((done, fail) => {
          client.shell({ term, cols, rows }, (err, stream: ClientChannel) => {
            if (err) {
              const diag = new SshDiagError('SSH_CONNECT_FAILED', String(err.message ?? err));
              if (!settled) {
                settled = true;
                rejectShell(diag);
              }
              fail(diag);
              return;
            }

            stream.on('data', (chunk: Buffer) => handlers.onData(chunk));
            // Remote stderr on a pty is usually already merged, but a server
            // may still deliver some separately; the terminal wants both.
            stream.stderr?.on('data', (chunk: Buffer) => handlers.onData(chunk));
            stream.on('close', (code: number | null) => {
              handlers.onExit(typeof code === 'number' ? code : null);
              done();
            });
            stream.on('error', () => {
              handlers.onExit(null);
              done();
            });

            if (opts.cwd) {
              // Land in the session's directory. Sent as a command rather than
              // an SSH request because `cd` is a shell builtin.
              stream.write(`cd ${shellQuote(opts.cwd)}\n`);
            }

            if (!settled) {
              settled = true;
              resolveShell({
                write: (data: string) => {
                  stream.write(data);
                },
                resize: (nextCols: number, nextRows: number) => {
                  stream.setWindow(
                    Math.max(1, Math.floor(nextRows)),
                    Math.max(1, Math.floor(nextCols)),
                    0,
                    0,
                  );
                },
                close: () => {
                  try {
                    // end() only closes stdin. A remote `sleep` / top then
                    // keeps the pty and its process group. destroy() tears
                    // the channel down so sshd SIGHUPs the login shell.
                    const doomed = stream as ClientChannel & { destroy?: () => void };
                    if (typeof doomed.destroy === 'function') doomed.destroy();
                    else stream.end();
                  } catch {
                    // Already closed; the close handler has run or will.
                  }
                },
              });
            }
          });
        });
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          rejectShell(err);
        }
      });
  });
}
