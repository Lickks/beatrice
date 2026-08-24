import { describe, expect, it } from 'vitest';

import { planShell, runHostCommand } from '../host-exec.js';

describe('planShell', () => {
  it('wraps posix commands in sh -c', () => {
    const plan = planShell('echo hi', 'default');
    if (process.platform === 'win32') {
      expect(plan.args.at(-1)).toContain('chcp 65001');
      expect(plan.args.at(-1)).toContain('echo hi');
    } else {
      expect(plan).toEqual({ file: '/bin/sh', args: ['-c', 'echo hi'] });
    }
  });

  it('routes powershell to a non-interactive profile-less shell', () => {
    const plan = planShell('Get-Location', 'powershell');
    expect(plan.args).toContain('-NonInteractive');
    expect(plan.args.at(-1)).toContain('Get-Location');
  });
});

describe('runHostCommand', () => {
  it('returns stdout and exit code 0', async () => {
    const r = await runHostCommand({ command: 'echo beatrice' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('beatrice');
  });

  it('reports a non-zero exit code as data, not as a thrown error', async () => {
    const r = await runHostCommand({ command: 'exit 3' });
    expect(r.exitCode).toBe(3);
  });

  it('pipes input to stdin', async () => {
    const r = await runHostCommand({ command: 'cat', input: 'from-stdin' });
    expect(r.stdout).toContain('from-stdin');
  });

  it('kills a command that outruns its timeout', async () => {
    const r = await runHostCommand({ command: 'sleep 5', timeoutMs: 300 });
    expect(r.exitCode).not.toBe(0);
  });

  it('detached returns a pid without waiting for the command', async () => {
    const r = await runHostCommand({ command: 'sleep 5', detached: true });
    expect(r.detached).toBe(true);
    expect(typeof r.pid).toBe('number');
    if (r.pid) process.kill(r.pid);
  });
});
