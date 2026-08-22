/**
 * Session target: the binding that lets a user say "run this" without
 * re-stating which machine and which directory every time.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { readSessionTarget, targetFilePath, withWorkingDir } from '../src/target.js';
import { resolveHostOrTarget } from '../src/tools/resolve.js';
import type { HostEntry } from '../src/hoststore.js';

const HOSTS: HostEntry[] = [
  { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' },
  { id: 'db-2', host: '10.0.0.2', port: 22, user: 'root', auth: 'key' },
];

/** Build an operator tree with `home/` and `state/`, like the node layout. */
function makeOperatorRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'be-tg-'));
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  return root;
}

function writeTarget(root: string, sessionId: string, value: unknown): string {
  const home = path.join(root, 'home');
  const file = targetFilePath(home, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return home;
}

describe('readSessionTarget', () => {
  it('resolves under the operator state tree, next to the helper socket', () => {
    const file = targetFilePath('/data/operators/brady/home', 's1');
    expect(file).toBe('/data/operators/brady/state/ssh/targets/s1.json');
  });

  it('returns null for a session that never bound a target', () => {
    const root = makeOperatorRoot();
    expect(readSessionTarget(path.join(root, 'home'), 's-none')).toBeNull();
    expect(readSessionTarget(path.join(root, 'home'), null)).toBeNull();
  });

  it('reads host and cwd', () => {
    const root = makeOperatorRoot();
    const home = writeTarget(root, 's1', { host: 'web-1', cwd: '/srv/app' });
    expect(readSessionTarget(home, 's1')).toEqual({ host: 'web-1', cwd: '/srv/app' });
  });

  it('treats a missing host or malformed file as unbound', () => {
    const root = makeOperatorRoot();
    const home = writeTarget(root, 'no-host', { cwd: '/srv/app' });
    expect(readSessionTarget(home, 'no-host')).toBeNull();
    writeTarget(root, 'broken', '{not json');
    expect(readSessionTarget(home, 'broken')).toBeNull();
  });

  it('picks up a retarget without restarting the session', () => {
    const root = makeOperatorRoot();
    const home = writeTarget(root, 's1', { host: 'web-1', cwd: '/srv/app' });
    expect(readSessionTarget(home, 's1')?.host).toBe('web-1');

    writeTarget(root, 's1', { host: 'db-2', cwd: '/var/lib/pg' });
    expect(readSessionTarget(home, 's1')).toEqual({ host: 'db-2', cwd: '/var/lib/pg' });
  });
});

describe('withWorkingDir', () => {
  it('leaves the command alone when no directory applies', () => {
    expect(withWorkingDir('ls', undefined)).toBe('ls');
  });

  it('quotes the directory so spaces and quotes stay literal', () => {
    expect(withWorkingDir('ls', "/srv/my app")).toBe("cd '/srv/my app' && ls");
    expect(withWorkingDir('ls', "/srv/it's")).toBe("cd '/srv/it'\\''s' && ls");
  });
});

describe('resolveHostOrTarget', () => {
  it('prefers an explicit host over the session target', () => {
    const res = resolveHostOrTarget(HOSTS, 'db-2', { host: 'web-1' });
    expect(res.ok && res.entry.id).toBe('db-2');
  });

  it('falls back to the session target when host is omitted', () => {
    const res = resolveHostOrTarget(HOSTS, undefined, { host: 'web-1', cwd: '/srv/app' });
    expect(res.ok && res.entry.id).toBe('web-1');
  });

  it('explains how to fix an unbound session instead of guessing a host', () => {
    const res = resolveHostOrTarget(HOSTS, undefined, null);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const text = (res.result.content[0] as { text: string }).text;
      expect(text).toContain('HOST_NOT_FOUND');
      expect(text).toContain('SSH 目标');
    }
  });
});

describe('ssh_exec working directory', () => {
  it('inherits the session cwd, but not onto a different machine', async () => {
    const calls: Array<{ host: string; command: string }> = [];
    vi.doMock('../src/ssh2/connect.js', async () => {
      const actual = await vi.importActual<typeof import('../src/ssh2/connect.js')>(
        '../src/ssh2/connect.js',
      );
      return {
        ...actual,
        execOnRemote: async (opts: { host: HostEntry; command: string }) => {
          calls.push({ host: opts.host.id, command: opts.command });
          return { stdout: '', stderr: '', exitCode: 0, truncated: false };
        },
      };
    });

    const { registerExecTool } = await import('../src/tools/exec.js');
    const { ToolRegistry } = await import('../src/tools/registry.js');

    const root = makeOperatorRoot();
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'hosts.json'), JSON.stringify(HOSTS));

    const registry = new ToolRegistry();
    const { SshPool } = await import('../src/ssh2/pool.js');
    registerExecTool(registry, {
      home,
      sessionId: 's1',
      target: () => ({ host: 'web-1', cwd: '/srv/app' }),
      pool: new SshPool({ home }),
    });

    await registry.call('ssh_exec', { command: 'ls' });
    expect(calls[0]).toEqual({ host: 'web-1', command: "cd '/srv/app' && ls" });

    // Explicitly targeting another host must not carry web-1's directory over.
    await registry.call('ssh_exec', { host: 'db-2', command: 'ls' });
    expect(calls[1]).toEqual({ host: 'db-2', command: 'ls' });

    vi.doUnmock('../src/ssh2/connect.js');
  });
});
