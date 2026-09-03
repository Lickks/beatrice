/**
 * The resident host shell, exercised against the real `/bin/sh` on this
 * platform. The framing contract is what matters: what comes back must be the
 * command's own output, never the marker lines, never the previous command's
 * tail — and the state a command leaves behind must still be there next time.
 *
 * The PowerShell branch cannot run here (no Windows), so `payload` shape for it
 * is covered by the planner test plus manual verification on a Windows host.
 */

import { describe, expect, it } from 'vitest';

import { HostCommandShell, planResidentShell } from '../host-shell.js';

const OUTPUT_CAP = 32_000;

function shellFor(): HostCommandShell {
  const plan = planResidentShell();
  if (!plan) throw new Error('no resident shell plan on this platform');
  return new HostCommandShell(plan, process.env, OUTPUT_CAP);
}

const run = (
  shell: HostCommandShell,
  command: string,
  opts: { cwd?: string; input?: string; timeoutMs?: number } = {},
) => shell.run(command, { timeoutMs: 10_000, ...opts });

describe('planResidentShell', () => {
  it('plans a shell that reads its commands from stdin', () => {
    const plan = planResidentShell();
    expect(plan).not.toBeNull();
    if (process.platform === 'win32') {
      // `-Command -` is the mode that reads stdin; without it there is nothing
      // to keep alive between calls.
      expect(plan?.args).toContain('-');
      expect(plan?.family).toBe('powershell');
    } else {
      expect(plan?.family).toBe('posix');
      expect(plan?.args).toEqual([]);
    }
  });
});

describe.skipIf(process.platform === 'win32')('HostCommandShell (posix)', () => {
  it('returns only the command output, with no marker lines', async () => {
    const shell = shellFor();
    const r = await run(shell, 'echo hello');
    expect(r.stdout).toBe('hello\n');
    expect(r.stdout).not.toMatch(/__beatrice_/);
    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    shell.close();
  });

  it('keeps stdout and stderr apart and reports the exit code', async () => {
    const shell = shellFor();
    const r = await run(shell, 'echo out; echo err >&2; false');
    expect(r.stdout).toBe('out\n');
    expect(r.stderr).toBe('err\n');
    expect(r.exitCode).toBe(1);
    shell.close();
  });

  it('explains a bare `exit`, which ends the shell rather than the command', async () => {
    const shell = shellFor();
    // The command runs in this shell — that is what makes `cd` and `export`
    // stick — so `exit` takes the shell with it. Say so plainly instead of
    // surfacing a bare pipe error.
    await expect(run(shell, 'exit 3')).rejects.toThrow(/host shell exited/);
    expect((await run(shell, 'echo alive')).stdout.trim()).toBe('alive');
    shell.close();
  });

  it('carries cd and exported variables into the next command', async () => {
    const shell = shellFor();
    await run(shell, 'cd /tmp');
    expect((await run(shell, 'pwd')).stdout.trim()).toBe('/tmp');
    await run(shell, 'export BEA_TEST=persisted');
    expect((await run(shell, 'echo "$BEA_TEST"')).stdout.trim()).toBe('persisted');
    shell.close();
  });

  it('treats cwd as a starting point, not a per-command prefix', async () => {
    const shell = shellFor();
    expect((await run(shell, 'pwd', { cwd: '/tmp' })).stdout.trim()).toBe('/tmp');
    await run(shell, 'cd /');
    // Same cwd requested again, so no cd is re-sent and the command's own move
    // survives — the behaviour a terminal has.
    expect((await run(shell, 'pwd', { cwd: '/tmp' })).stdout.trim()).toBe('/');
    shell.close();
  });

  it('feeds stdin without the command swallowing the marker', async () => {
    const shell = shellFor();
    const r = await run(shell, 'cat', { input: 'piped\n' });
    expect(r.stdout).toBe('piped\n');
    expect(r.exitCode).toBe(0);
    // The shell is still usable, which it would not be if `cat` had eaten the
    // marker lines queued behind it.
    expect((await run(shell, 'echo after')).stdout.trim()).toBe('after');
    shell.close();
  });

  it('shields a command that reads stdin when no input was given', async () => {
    const shell = shellFor();
    const r = await run(shell, 'cat');
    expect(r.stdout).toBe('');
    expect((await run(shell, 'echo alive')).stdout.trim()).toBe('alive');
    shell.close();
  });

  it('runs commands in order rather than interleaving their output', async () => {
    const shell = shellFor();
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => run(shell, `echo n=${n}`)),
    );
    expect(results.map((r) => r.stdout.trim())).toEqual(['n=1', 'n=2', 'n=3', 'n=4', 'n=5']);
    shell.close();
  });

  it('times out a command that never finishes, then reopens for the next one', async () => {
    const shell = shellFor();
    await expect(run(shell, 'sleep 30', { timeoutMs: 300 })).rejects.toThrow(/exceeded 300ms/);
    expect((await run(shell, 'echo alive')).stdout.trim()).toBe('alive');
    shell.close();
  });

  it('does not leak the login banner into the first command', async () => {
    const shell = shellFor();
    // Priming runs before any real command, so whatever the shell prints on
    // startup is already consumed.
    const r = await run(shell, 'printf ok');
    expect(r.stdout).toBe('ok');
    shell.close();
  });
});
