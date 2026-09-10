/**
 * command-shell — one long-lived shell per host, so a command costs a write
 * instead of a channel.
 *
 * Why this exists: sshd charges real money for every exec channel. Measured
 * against a host 0.4ms away, `client.exec` takes ~128ms per command and 83ms
 * of that is just being granted the channel (PAM, fork, session setup). The
 * network is not the bottleneck — the session is. Writing the same command
 * into a shell that is already open costs ~14ms, a 9x difference that does not
 * depend on how far away the host is.
 *
 * The second win is state. Claude Code's native Bash tool keeps one shell
 * across calls, so `cd`, `export` and `source venv/bin/activate` mean what a
 * developer expects them to mean. A fresh exec channel per command throws all
 * of that away, which is why the old tool description had to teach `login=true`
 * workarounds for nvm and conda. The channel execs `bash --login` explicitly
 * (see `open()`) rather than requesting a bare `shell`, so the profile is
 * loaded once — in bash, regardless of what the account's own login shell is
 * set to — and every later command sees it.
 *
 * Framing: each command is followed by markers carrying a per-command random
 * id, written to stdout (with the exit code) and stderr. Waiting for both ends
 * removes the race between the two streams — output is complete when both
 * markers have landed, not when we guess the command is done.
 *
 * Interruption: without a pty there is no ^C to send, so a command that blows
 * its timeout takes the shell down with it and the next call opens a fresh one.
 * Losing shell state on timeout is the right trade — the alternative is
 * spawning a subshell per command, which would lose that state every time.
 */

import type { Client, ClientChannel } from 'ssh2';

import { SshDiagError, type SshExecResult } from './connect.js';
import { shellQuote } from '../target.js';

/** Close a shell nobody has used for this long; the pool can then reap too. */
export const SHELL_IDLE_MS = 5 * 60_000;

/** Priming timeout when the caller gave none — kept only as a fallback. */
const DEFAULT_OPEN_TIMEOUT_MS = 20_000;

const MAX_OUTPUT_BYTES = 512 * 1024;

function marker(): string {
  return `__beatrice_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}__`;
}

interface Pending {
  id: string;
  stdout: string;
  stderr: string;
  stdoutDone: boolean;
  stderrDone: boolean;
  exitCode: number | null;
  truncated: boolean;
  /** Priming swallows the login banner instead of returning it as output. */
  discard: boolean;
  resolve(result: SshExecResult): void;
  reject(err: unknown): void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class CommandShell {
  private stream: ClientChannel | null = null;
  private opening: Promise<ClientChannel> | null = null;
  private pending: Pending | null = null;
  /** Directory this shell was last told to sit in, so `cd` is not re-sent. */
  private baseCwd: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Set whenever opening (or re-opening) the shell itself failed. */
  private openFailed = false;

  constructor(private readonly client: Client) {}

  /** True while a command is in flight; callers use another channel instead. */
  get busy(): boolean {
    return this.pending !== null;
  }

  /**
   * True once the handshake itself has failed — as opposed to a command that
   * merely ran long on an otherwise-healthy shell. The pool uses this to tell
   * "this one command timed out" (shell state resets, connection is fine)
   * apart from "this connection can no longer open a session channel at all"
   * (the whole connection is worth replacing, not just the shell).
   */
  get brokenOpen(): boolean {
    return this.openFailed;
  }

  private open(timeoutMs?: number): Promise<ClientChannel> {
    if (this.stream) return Promise.resolve(this.stream);
    if (this.opening) return this.opening;
    this.opening = new Promise<ClientChannel>((resolve, reject) => {
      // Exec `bash --login` instead of requesting a bare `shell` channel.
      // A `shell` channel runs whatever the account's login shell is
      // configured to be (tcsh, zsh, …) — and some of those (tcsh confirmed)
      // hang forever finishing their job-control setup when there is no real
      // pty, which is what we want (see the no-pty note below). Naming the
      // interpreter ourselves sidesteps that entirely: the account's real
      // shell only runs non-interactively as `<shell> -c "bash --login"` to
      // launch it, which is fast, and bash itself is the process that stays
      // up and reads our commands — bash does not have tcsh's hang.
      //
      // `pty: false` is on purpose: a pty echoes every command back and
      // wraps output in prompts and control sequences we would have to strip.
      this.client.exec('bash --login', { pty: false }, (err, stream) => {
        if (err) {
          this.openFailed = true;
          reject(new SshDiagError('SSH_CONNECT_FAILED', String(err?.message ?? err)));
          return;
        }
        stream.on('data', (d: Buffer) => this.absorb(d, 'stdout'));
        stream.stderr.on('data', (d: Buffer) => this.absorb(d, 'stderr'));
        const dropped = (): void => {
          this.stream = null;
          this.baseCwd = null;
          // Usually self-inflicted: `exit` in a command ends this shell rather
          // than a subshell, because the command runs here so that `cd` and
          // `export` persist. Say so — a bare "connection failed" would send
          // the caller looking for a network problem that isn't there.
          this.failPending(
            new SshDiagError(
              'INTERNAL',
              'the remote shell exited before the command finished (a bare `exit` in the command will do this — run it in a subshell as `( … )` instead). A fresh shell opens on the next call; its working directory and exported variables are gone.',
            ),
          );
        };
        stream.on('close', dropped);
        stream.on('error', dropped);
        this.stream = stream;
        // `bash --login` runs the profile and prints its MOTD / banner
        // before we ask for anything. Burn it here, or it
        // would be handed back as the first command's stdout. Bounded by the
        // caller's own timeout, not a fixed guess: a slow-loading rc (module
        // loads, a heavy profile script) is a real scenario, not just a hung
        // connection, and the caller is who knows how long that host needs.
        this.dispatch(stream, ':', {
          discard: true,
          timeoutMs: timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS,
        }).then(
          () => {
            this.openFailed = false;
            resolve(stream);
          },
          (e: unknown) => {
            this.openFailed = true;
            reject(e);
          },
        );
      });
    }).finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  /**
   * Run one command. `cwd` is the directory the caller wants as a starting
   * point: it is only sent when it changes, so a `cd` the command itself does
   * survives into the next call, exactly like a real terminal.
   */
  async run(
    command: string,
    opts: { cwd?: string; input?: string; timeoutMs?: number } = {},
  ): Promise<SshExecResult> {
    if (this.closed) throw new SshDiagError('SSH_CONNECT_FAILED', 'shell is closed');
    if (this.pending) {
      throw new SshDiagError('INTERNAL', 'shell is busy; the pool serializes calls');
    }
    const stream = await this.open(opts.timeoutMs);
    return this.dispatch(stream, command, opts);
  }

  private dispatch(
    stream: ClientChannel,
    command: string,
    opts: { cwd?: string; input?: string; timeoutMs?: number; discard?: boolean },
  ): Promise<SshExecResult> {
    const id = marker();
    return new Promise<SshExecResult>((resolve, reject) => {
      const pending: Pending = {
        id,
        stdout: '',
        stderr: '',
        stdoutDone: false,
        stderrDone: false,
        exitCode: null,
        truncated: false,
        discard: opts.discard === true,
        resolve,
        reject,
        timer: null,
      };
      this.pending = pending;

      if (opts.timeoutMs && opts.timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          // No pty means no ^C. Tear the shell down; the next call reopens it.
          this.dropShell();
          this.failPending(
            opts.discard
              ? new SshDiagError(
                  'SSH_HANDSHAKE_TIMEOUT',
                  `remote login shell did not finish starting within ${opts.timeoutMs}ms (profile/rc still running) — this is a handshake timeout, no command of yours ran yet`,
                )
              : new SshDiagError(
                  'EXEC_TIMEOUT',
                  `command exceeded ${opts.timeoutMs}ms on the remote host (the shell was reset, so its working directory and exported variables are gone)`,
                ),
          );
        }, opts.timeoutMs);
        pending.timer.unref?.();
      }

      const lines: string[] = [];
      if (opts.cwd && opts.cwd !== this.baseCwd) {
        lines.push(`cd ${shellQuote(opts.cwd)}`);
        this.baseCwd = opts.cwd;
      }
      // `{ …\n}` groups without a subshell, so `cd` and `export` inside the
      // command still land in THIS shell. The redirect stops a command that
      // reads stdin from swallowing the marker lines queued behind it: a
      // heredoc when the caller supplied input, /dev/null otherwise.
      lines.push('{');
      lines.push(command);
      if (opts.input === undefined) {
        lines.push('} < /dev/null');
      } else {
        const eof = `${id}_stdin`;
        lines.push(`} <<'${eof}'`);
        lines.push(opts.input.endsWith('\n') ? opts.input.slice(0, -1) : opts.input);
        lines.push(eof);
      }
      lines.push('__beatrice_rc=$?');
      lines.push(`printf '\\n%s%s\\n' ${shellQuote(id)} "$__beatrice_rc"`);
      lines.push(`printf '\\n%s\\n' ${shellQuote(id)} >&2`);
      stream.write(`${lines.join('\n')}\n`);
    });
  }

  private absorb(chunk: Buffer, which: 'stdout' | 'stderr'): void {
    const pending = this.pending;
    if (!pending) return;
    const text = chunk.toString('utf8');

    if (which === 'stdout') {
      pending.stdout += text;
      // Exit code rides the stdout marker.
      const hit = new RegExp(`\\n?${pending.id}(-?\\d+)\\n`).exec(pending.stdout);
      if (hit) {
        pending.exitCode = Number(hit[1]);
        pending.stdout = pending.stdout.slice(0, hit.index);
        pending.stdoutDone = true;
      }
    } else {
      pending.stderr += text;
      const hit = new RegExp(`\\n?${pending.id}\\n`).exec(pending.stderr);
      if (hit) {
        pending.stderr = pending.stderr.slice(0, hit.index);
        pending.stderrDone = true;
      }
    }

    if (pending.stdout.length > MAX_OUTPUT_BYTES) {
      pending.stdout = pending.stdout.slice(0, MAX_OUTPUT_BYTES);
      pending.truncated = true;
    }
    if (pending.stderr.length > MAX_OUTPUT_BYTES) {
      pending.stderr = pending.stderr.slice(0, MAX_OUTPUT_BYTES);
      pending.truncated = true;
    }

    if (pending.stdoutDone && pending.stderrDone) this.settle(pending);
  }

  private settle(pending: Pending): void {
    if (pending.timer) clearTimeout(pending.timer);
    this.pending = null;
    this.armIdle();
    pending.resolve({
      stdout: pending.discard ? '' : pending.stdout,
      stderr: pending.discard ? '' : pending.stderr,
      exitCode: pending.exitCode,
      truncated: pending.discard ? false : pending.truncated,
    });
  }

  private failPending(err: unknown): void {
    const pending = this.pending;
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pending = null;
    pending.reject(err);
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dropShell(), SHELL_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private dropShell(): void {
    const stream = this.stream;
    this.stream = null;
    this.baseCwd = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!stream) return;
    try {
      // end() only closes stdin, which leaves a blocked command holding the
      // channel; destroy() makes sshd hang up on the shell's process group.
      const doomed = stream as ClientChannel & { destroy?: () => void };
      if (typeof doomed.destroy === 'function') doomed.destroy();
      else stream.end();
    } catch {
      // Already gone.
    }
  }

  close(): void {
    this.closed = true;
    this.dropShell();
    this.failPending(new SshDiagError('SSH_CONNECT_FAILED', 'shell is closed'));
  }
}
