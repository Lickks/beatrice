/**
 * Session target: the binding that lets a user say "run this" without
 * re-stating which machine and which directory every time.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { readAllowedHosts, readSessionTarget, targetFilePath, withWorkingDir } from '../src/target.js';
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
    const calls: Array<{ host: string; command: string; cwd?: string }> = [];

    const { registerExecTool } = await import('../src/tools/exec.js');
    const { ToolRegistry } = await import('../src/tools/registry.js');

    const root = makeOperatorRoot();
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'hosts.json'), JSON.stringify(HOSTS));

    const registry = new ToolRegistry();
    const { SshPool } = await import('../src/ssh2/pool.js');
    const pool = new SshPool({ home });
    // ssh_exec runs in the host's long-lived shell, so the seam is pool.run,
    // and the directory travels as `cwd` rather than a `cd …&&` prefix.
    vi.spyOn(pool, 'run').mockImplementation(
      async (host: HostEntry, command: string, opts?: { cwd?: string }) => {
        calls.push({ host: host.id, command, cwd: opts?.cwd });
        return { stdout: '', stderr: '', exitCode: 0, truncated: false, shellReset: false };
      },
    );
    registerExecTool(registry, {
      home,
      sessionId: 's1',
      target: () => ({ host: 'web-1', cwd: '/srv/app' }),
      allowedHosts: () => null,
      pool,
    });

    await registry.call('ssh_exec', { command: 'ls' });
    expect(calls[0]).toEqual({ host: 'web-1', command: 'ls', cwd: '/srv/app' });

    // Explicitly targeting another host must not carry web-1's directory over.
    await registry.call('ssh_exec', { host: 'db-2', command: 'ls' });
    expect(calls[1]).toEqual({ host: 'db-2', command: 'ls', cwd: undefined });
  });
});

describe('goal SSH allowlist', () => {
  it('reads allowedHosts even when the target has no host', () => {
    const root = makeOperatorRoot();
    const home = writeTarget(root, 's1', { allowedHosts: ['web-1', ' '] });
    expect(readAllowedHosts(home, 's1')).toEqual(['web-1']);
    expect(readSessionTarget(home, 's1')).toBeNull();
  });

  it('is null without the field, an empty list stays empty', () => {
    const root = makeOperatorRoot();
    const home = writeTarget(root, 's1', { host: 'web-1' });
    expect(readAllowedHosts(home, 's1')).toBeNull();
    expect(readAllowedHosts(home, 'missing')).toBeNull();
    writeTarget(root, 's2', { allowedHosts: [] });
    expect(readAllowedHosts(home, 's2')).toEqual([]);
  });

  it('refuses hosts outside the list, explicit or bound', () => {
    const denied = resolveHostOrTarget(HOSTS, 'db-2', { host: 'web-1' }, ['web-1']);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      const text = (denied.result.content[0] as { text: string }).text;
      expect(text).toContain('Host \\"db-2\\" is not allowed for this goal. Allowed hosts: web-1.');
    }
    expect(resolveHostOrTarget(HOSTS, undefined, { host: 'db-2' }, ['web-1']).ok).toBe(false);
    expect(resolveHostOrTarget(HOSTS, 'web-1', null, ['web-1']).ok).toBe(true);
    // a hostname alias is checked by the id it resolves to
    expect(resolveHostOrTarget(HOSTS, '10.0.0.2', null, ['web-1']).ok).toBe(false);
    expect(resolveHostOrTarget(HOSTS, 'web-1', null, []).ok).toBe(false);
    expect(resolveHostOrTarget(HOSTS, 'db-2', null, null).ok).toBe(true);
  });

  it('ssh_list_hosts only lists allowed hosts', async () => {
    const { registerListHostsTool } = await import('../src/tools/list_hosts.js');
    const { ToolRegistry } = await import('../src/tools/registry.js');
    const root = makeOperatorRoot();
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'hosts.json'), JSON.stringify(HOSTS));
    const list = async (allowed: string[] | null) => {
      const registry = new ToolRegistry();
      registerListHostsTool(registry, {
        home,
        sessionId: 's1',
        target: () => null,
        allowedHosts: () => allowed,
        pool: {} as never,
      });
      const res = await registry.call('ssh_list_hosts', {});
      return (JSON.parse((res.content[0] as { text: string }).text).hosts as { id: string }[]).map((h) => h.id);
    };
    expect(await list(null)).toEqual(['web-1', 'db-2']);
    expect(await list(['db-2'])).toEqual(['db-2']);
    expect(await list([])).toEqual([]);
  });
});
