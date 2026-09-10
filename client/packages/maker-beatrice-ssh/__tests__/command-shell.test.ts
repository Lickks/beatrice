/**
 * The framing contract of the long-lived shell: what comes back must be the
 * command's own output, never the login banner, never the marker lines, and
 * never the previous command's tail.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { Client } from 'ssh2';

import { CommandShell } from '../src/ssh2/command-shell.js';

/** Marker the shell appends: `\n<id><rc>\n` on stdout, `\n<id>\n` on stderr. */
const MARKER = /__beatrice_[a-z0-9]+__/;

/**
 * A fake remote shell: collects what we write, and answers each command with
 * scripted output followed by the markers a real shell would print.
 */
class FakeShellStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  destroyed = false;
  /** Answer for each command in order. `kill` = the shell dies instead. */
  script: Array<{ stdout?: string; stderr?: string; rc?: number; kill?: boolean }> = [];
  /** Emitted before anything else, like a login MOTD. */
  banner: string | null = null;

  write(data: string): void {
    this.writes.push(data);
    const id = MARKER.exec(data)?.[0];
    if (!id) return;
    const step = this.script.length ? this.script.shift() : { rc: 0 };
    if (step?.kill) {
      queueMicrotask(() => this.emit('close'));
      return;
    }
    if (this.banner !== null) {
      const banner = this.banner;
      this.banner = null;
      queueMicrotask(() => this.emit('data', Buffer.from(banner)));
    }
    queueMicrotask(() => {
      if (step?.stdout) this.emit('data', Buffer.from(step.stdout));
      if (step?.stderr) this.stderr.emit('data', Buffer.from(step.stderr));
      this.emit('data', Buffer.from(`\n${id}${step?.rc ?? 0}\n`));
      this.stderr.emit('data', Buffer.from(`\n${id}\n`));
    });
  }
  end(): void {}
  destroy(): void {
    this.destroyed = true;
    // Real ssh2 I/O is async; a synchronous emit here would race the timeout
    // handler's own rejection instead of losing to it, like the real thing does.
    queueMicrotask(() => this.emit('close'));
  }
}

/**
 * Each `shell()` hands back the next queued channel, so a reopen after the
 * shell dies gets a fresh one — reusing a channel would stack event handlers
 * and duplicate every chunk, which a real connection never does.
 */
function shellFor(...streams: FakeShellStream[]): CommandShell {
  const queue = [...streams];
  const client = {
    exec: (
      _command: string,
      _opts: unknown,
      cb: (err: Error | null, s: unknown) => void,
    ) => cb(null, queue.shift() ?? new FakeShellStream()),
  };
  return new CommandShell(client as unknown as Client);
}

describe('CommandShell', () => {
  it('swallows the login banner instead of returning it as output', async () => {
    const stream = new FakeShellStream();
    stream.banner = 'Welcome to Ubuntu 22.04\nLast login: Tue\n';
    const shell = shellFor(stream);

    const res = await shell.run('echo hi');

    // The banner arrives during priming, so the first real command is clean.
    expect(res.stdout).toBe('');
    shell.close();
  });

  it('returns the command output and exit code without the marker lines', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    stream.script = [{ rc: 0 }, { stdout: 'out\n', stderr: 'err\n', rc: 3 }];

    const res = await shell.run('build');

    expect(res.stdout).toBe('out\n');
    expect(res.stderr).toBe('err\n');
    expect(res.exitCode).toBe(3);
    shell.close();
  });

  it('only re-sends cd when the requested base directory changes', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);

    await shell.run('pwd', { cwd: '/srv/app' });
    await shell.run('pwd', { cwd: '/srv/app' });
    await shell.run('pwd', { cwd: '/other' });

    // Writes: prime, then the three commands.
    const cds = stream.writes.filter((w) => /^cd /m.test(w));
    expect(cds).toHaveLength(2);
    expect(cds[0]).toContain("cd '/srv/app'");
    expect(cds[1]).toContain("cd '/other'");
    shell.close();
  });

  it('feeds stdin through a heredoc so the markers are not swallowed', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);

    await shell.run('cat', { input: 'line-1\nline-2\n' });

    const cmd = stream.writes[stream.writes.length - 1];
    expect(cmd).toMatch(/\} <<'__beatrice_[a-z0-9]+___stdin'/);
    expect(cmd).toContain('line-1\nline-2\n');
    // The redirect must not also be /dev/null, or stdin would be empty.
    expect(cmd).not.toContain('} < /dev/null');
    shell.close();
  });

  it('reports a shell that exits mid-command, and reopens for the next one', async () => {
    const dying = new FakeShellStream();
    dying.script = [{ rc: 0 }, { kill: true }]; // prime, then `exit` ends it
    const reopened = new FakeShellStream();
    reopened.script = [{ rc: 0 }, { stdout: 'alive\n', rc: 0 }];
    const shell = shellFor(dying, reopened);

    await expect(shell.run('exit 3')).rejects.toThrow(/remote shell exited/);

    // A later call must open a fresh shell rather than stay broken.
    const res = await shell.run('echo alive');
    expect(res.stdout).toBe('alive\n');
    shell.close();
  });

  it('bounds the priming handshake by the caller timeoutMs, not a hardcoded 20s', async () => {
    const stream = new FakeShellStream();
    stream.write = () => {}; // never answers — priming hangs until the timeout fires
    const shell = shellFor(stream);

    await expect(shell.run('echo hi', { timeoutMs: 20 })).rejects.toMatchObject({
      code: 'SSH_HANDSHAKE_TIMEOUT',
      message: expect.stringContaining('20ms'),
    });
    shell.close();
  });

  it('reports a handshake timeout distinctly from a command timeout', async () => {
    const stream = new FakeShellStream();
    stream.write = () => {};
    const shell = shellFor(stream);

    await expect(shell.run('echo hi', { timeoutMs: 20 })).rejects.toThrow(
      /handshake timeout, no command of yours ran yet/,
    );
    shell.close();
  });

  it('flags brokenOpen after a failed handshake, and clears it on the next successful open', async () => {
    const failing = new FakeShellStream();
    failing.write = () => {};
    const recovering = new FakeShellStream();
    const shell = shellFor(failing, recovering);

    await expect(shell.run('echo hi', { timeoutMs: 10 })).rejects.toThrow();
    expect(shell.brokenOpen).toBe(true);

    const res = await shell.run('echo hi');
    expect(res.exitCode).toBe(0);
    expect(shell.brokenOpen).toBe(false);
    shell.close();
  });
});
