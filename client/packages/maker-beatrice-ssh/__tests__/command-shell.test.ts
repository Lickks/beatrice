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
 * `open()` execs `echo "$SHELL"` first to decide which login command to
 * start the real shell with (see `resolveLoginCommand`). Answering it here
 * with a plain bash path keeps every existing test on the bash branch,
 * exactly like before that probe existed.
 */
function fakeShellProbe(shellPath = '/bin/bash'): EventEmitter & { stderr: EventEmitter } {
  const probe = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
  probe.stderr = new EventEmitter();
  queueMicrotask(() => {
    probe.emit('data', Buffer.from(`${shellPath}\n`));
    probe.emit('close');
  });
  return probe;
}

/**
 * Each `exec()` hands back the next queued channel, so a reopen after the
 * shell dies gets a fresh one — reusing a channel would stack event handlers
 * and duplicate every chunk, which a real connection never does. The
 * `echo "$SHELL"` probe is answered out of band, not from this queue.
 */
function shellFor(...streams: FakeShellStream[]): CommandShell {
  return shellForShell('/bin/bash', streams).shell;
}

/** Like `shellFor`, but lets a test control what `echo "$SHELL"` reports and inspect which login command got exec'd. */
function shellForShell(
  shellPath: string,
  streams: FakeShellStream[],
): { shell: CommandShell; loginCommands: string[] } {
  const queue = [...streams];
  const loginCommands: string[] = [];
  const client = {
    exec: (
      command: string,
      _opts: unknown,
      cb: (err: Error | null, s: unknown) => void,
    ) => {
      if (command === 'echo "$SHELL"') {
        cb(null, fakeShellProbe(shellPath));
        return;
      }
      loginCommands.push(command);
      cb(null, queue.shift() ?? new FakeShellStream());
    },
  };
  return { shell: new CommandShell(client as unknown as Client), loginCommands };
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

  it('sources the account login files itself before handing off to bash, for a tcsh account', async () => {
    const stream = new FakeShellStream();
    const { shell, loginCommands } = shellForShell('/bin/tcsh', [stream]);

    const res = await shell.run('echo hi');

    expect(res.exitCode).toBe(0);
    expect(loginCommands).toHaveLength(1);
    // tcsh can't combine `-l` (source login files) with `-c` (run one command,
    // non-interactively) — `-l` alone goes interactive, and interactive tcsh
    // with no pty hangs. So this sources them itself instead of asking tcsh to.
    expect(loginCommands[0]).toMatch(/^tcsh -f -c '/);
    expect(loginCommands[0]).toContain('source /etc/csh.login');
    expect(loginCommands[0]).toContain('exec bash --login');
    shell.close();
  });

  it('keeps using bash --login directly for a bash account', async () => {
    const stream = new FakeShellStream();
    const { shell, loginCommands } = shellForShell('/bin/bash', [stream]);

    await shell.run('echo hi');

    expect(loginCommands).toEqual(['bash --login']);
    shell.close();
  });

  it('only probes the shell once per connection, even across reopens', async () => {
    const dying = new FakeShellStream();
    dying.script = [{ rc: 0 }, { kill: true }];
    const reopened = new FakeShellStream();
    let probes = 0;
    const queue = [dying, reopened];
    const client = {
      exec: (
        command: string,
        _opts: unknown,
        cb: (err: Error | null, s: unknown) => void,
      ) => {
        if (command === 'echo "$SHELL"') {
          probes += 1;
          cb(null, fakeShellProbe('/bin/bash'));
          return;
        }
        cb(null, queue.shift() ?? new FakeShellStream());
      },
    };
    const shell = new CommandShell(client as unknown as Client);

    await expect(shell.run('exit 3')).rejects.toThrow(/remote shell exited/);
    await shell.run('echo alive');

    expect(probes).toBe(1);
    shell.close();
  });
});
