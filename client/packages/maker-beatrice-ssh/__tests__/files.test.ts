/**
 * Remote file tools. The risky parts are not the happy paths — they are
 * refusing an ambiguous edit and resolving relative paths, both of which
 * silently corrupt a live machine's config when they go wrong.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostEntry } from '../src/hoststore.js';
import type { ToolContext } from '../src/tools/_shared.js';

const HOSTS: HostEntry[] = [
  { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' },
  { id: 'db-2', host: '10.0.0.2', port: 22, user: 'root', auth: 'key' },
];

/** Remote files, keyed by absolute path — the fake machine's disk. */
let remoteFiles: Record<string, string> = {};
let reads: string[] = [];
let writes: Array<{ path: string; content: string }> = [];

vi.mock('../src/ssh2/remotefs.js', async () => {
  const actual = await vi.importActual<typeof import('../src/ssh2/remotefs.js')>(
    '../src/ssh2/remotefs.js',
  );
  return {
    ...actual,
    readFile: async (_pool: unknown, _host: HostEntry, p: string) => {
      reads.push(p);
      if (!(p in remoteFiles)) throw new Error(`no such file: ${p}`);
      const content = remoteFiles[p];
      return { path: p, content, size: content.length, truncated: false };
    },
    writeFile: async (_pool: unknown, _host: HostEntry, p: string, content: string) => {
      writes.push({ path: p, content });
      remoteFiles[p] = content;
      return { path: p, bytes: content.length };
    },
    listDir: async (_pool: unknown, _host: HostEntry, p: string) => ({ path: p, entries: [] }),
  };
});

function makeCtx(target: { host: string; cwd?: string } | null): ToolContext {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'be-ft-'));
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'hosts.json'), JSON.stringify(HOSTS));
  return {
    home,
    sessionId: 's1',
    target: () => target,
    pool: {} as ToolContext['pool'],
  };
}

async function registryFor(target: { host: string; cwd?: string } | null) {
  const { ToolRegistry } = await import('../src/tools/registry.js');
  const { registerFileTools } = await import('../src/tools/files.js');
  const registry = new ToolRegistry();
  registerFileTools(registry, makeCtx(target));
  return registry;
}

function payload(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

beforeEach(() => {
  remoteFiles = {};
  reads = [];
  writes = [];
});

describe('ssh_edit', () => {
  it('replaces a unique occurrence', async () => {
    remoteFiles['/srv/app/nginx.conf'] = 'listen 80;\nroot /var/www;\n';
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 80;',
      newString: 'listen 8080;',
    });

    expect(payload(res)).toMatchObject({ ok: true, replaced: 1 });
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('listen 8080;\nroot /var/www;\n');
  });

  it('refuses an ambiguous edit instead of changing the first match', async () => {
    remoteFiles['/srv/app/nginx.conf'] = 'listen 80;\nlisten 80;\n';
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 80;',
      newString: 'listen 8080;',
    });

    expect(res.content[0].text).toContain('出现 2 次');
    expect(writes).toHaveLength(0);
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('listen 80;\nlisten 80;\n');
  });

  it('reports a missing oldString rather than writing anything', async () => {
    remoteFiles['/srv/app/nginx.conf'] = 'listen 80;\n';
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 443;',
      newString: 'x',
    });

    expect(res.content[0].text).toContain('不存在');
    expect(writes).toHaveLength(0);
  });

  it('changes every occurrence when replaceAll is asked for', async () => {
    remoteFiles['/srv/app/nginx.conf'] = 'listen 80;\nlisten 80;\n';
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 80;',
      newString: 'listen 8080;',
      replaceAll: true,
    });

    expect(payload(res)).toMatchObject({ ok: true, replaced: 2 });
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('listen 8080;\nlisten 8080;\n');
  });

  it('applies a batch of edits in one read-modify-write', async () => {
    remoteFiles['/srv/app/nginx.conf'] = 'listen 80;\nroot /var/www;\nserver_name old;\n';
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      edits: [
        { oldString: 'listen 80;', newString: 'listen 8080;' },
        { oldString: 'server_name old;', newString: 'server_name new;' },
      ],
    });

    expect(payload(res)).toMatchObject({ ok: true, replaced: 2, edits: 2 });
    expect(remoteFiles['/srv/app/nginx.conf']).toBe(
      'listen 8080;\nroot /var/www;\nserver_name new;\n',
    );
    // The point of batching: one round trip each way, not one per edit.
    expect(reads).toHaveLength(1);
    expect(writes).toHaveLength(1);
  });

  it('abandons the whole batch when one edit fails, leaving the file untouched', async () => {
    const original = 'listen 80;\nroot /var/www;\n';
    remoteFiles['/srv/app/nginx.conf'] = original;
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      edits: [
        { oldString: 'listen 80;', newString: 'listen 8080;' },
        { oldString: 'nowhere in the file', newString: 'x' },
      ],
    });

    expect(res.content[0].text).toContain('edits[1]');
    expect(writes).toHaveLength(0);
    expect(remoteFiles['/srv/app/nginx.conf']).toBe(original);
  });
});

describe('path resolution', () => {
  it('resolves a relative path against the session working directory', async () => {
    remoteFiles['/srv/app/conf/nginx.conf'] = 'a';
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    await registry.call('ssh_read', { path: 'conf/nginx.conf' });

    expect(reads).toEqual(['/srv/app/conf/nginx.conf']);
  });

  it('leaves an absolute path alone', async () => {
    remoteFiles['/etc/hosts'] = 'a';
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    await registry.call('ssh_read', { path: '/etc/hosts' });

    expect(reads).toEqual(['/etc/hosts']);
  });

  it('will not guess a base directory for an unbound session', async () => {
    const registry = await registryFor(null);

    const res = await registry.call('ssh_read', { host: 'web-1', path: 'conf/nginx.conf' });

    expect(res.content[0].text).toContain('需要工作目录');
    expect(reads).toHaveLength(0);
  });

  it('does not carry the session directory onto a different machine', async () => {
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_read', { host: 'db-2', path: 'conf/nginx.conf' });

    expect(res.content[0].text).toContain('需要工作目录');
    expect(reads).toHaveLength(0);
  });
});

describe('tool surface', () => {
  it('registers the five remote file tools plus the tree walk', async () => {
    const registry = await registryFor({ host: 'web-1' });
    const names = registry.list().map((t) => t.name);
    for (const name of ['ssh_list', 'ssh_tree', 'ssh_read', 'ssh_write', 'ssh_edit', 'ssh_grep']) {
      expect(names).toContain(name);
    }
  });
});
