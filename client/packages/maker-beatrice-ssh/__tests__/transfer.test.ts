import { describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';

import { registerDownloadTool, registerUploadTool } from '../src/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { readHosts } from '../src/hoststore.js';
import { readSessionTarget } from '../src/target.js';
import { resolveInsideWorkspace, type ToolContext } from '../src/tools/_shared.js';
import { SshPool } from '../src/ssh2/pool.js';

/** Tool context for a session with no bound SSH target. */
function ctxFor(home: string): ToolContext {
  return {
    home,
    sessionId: null,
    target: () => readSessionTarget(home, null),
    pool: new SshPool({ home }),
  };
}

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'be-tr-'));
  fs.mkdirSync(path.join(home, '.ssh', 'keys'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.ssh', 'hosts.json'),
    JSON.stringify([{ id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' }]),
  );
  return home;
}

describe('beatrice_ssh transfer tools', () => {
  it('registers ssh_download and ssh_upload', () => {
    const registry = new ToolRegistry();
    const home = makeHome();
    const ctx = ctxFor(home);
    registerDownloadTool(registry, ctx);
    registerUploadTool(registry, ctx);
    const names = registry.list().map((t) => t.name);
    expect(names).toContain('ssh_download');
    expect(names).toContain('ssh_upload');
  });

  it('rejects workspace-escaping local paths', async () => {
    const registry = new ToolRegistry();
    const home = makeHome();
    const ctx = ctxFor(home);
    registerDownloadTool(registry, ctx);
    registerUploadTool(registry, ctx);
    const cwd = process.cwd();
    // 上传与下载都强制本地路径留在工作区内。
    const res = await registry.call('ssh_download', {
      host: 'web-1',
      remotePath: '/etc/passwd',
      localPath: path.join(cwd, '..', 'escape.bin'),
    });
    expect((res.content[0] as { text: string }).text).toContain('stay inside the workspace');
    expect(readHosts(home)).toHaveLength(1);
  });

  it('ssh_upload also rejects `..` escapes', async () => {
    const registry = new ToolRegistry();
    const home = makeHome();
    const ctx = ctxFor(home);
    registerUploadTool(registry, ctx);
    const cwd = process.cwd();
    const outside = path.join(cwd, '..', `be-tr-outside-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(outside, 'secret');
    try {
      const res = await registry.call('ssh_upload', {
        host: 'web-1',
        localPath: path.join(cwd, '..', path.basename(outside)),
        remotePath: '/tmp/x',
      });
      expect((res.content[0] as { text: string }).text).toContain('stay inside the workspace');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  // C15/BF-002 — the workspace boundary must not be defeated by a symlink
  // that already lives inside the workspace but resolves outside it.
  describe('symlink workspace escapes are rejected', () => {
    /** A workspace-internal symlink (dir or file) pointing outside the workspace. */
    function makeEscape(kind: 'dir' | 'file'): { linkPath: string; externalRoot: string; cleanup: () => void } {
      const cwd = process.cwd();
      const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'be-tr-escape-'));
      const linkName = `be-tr-link-${crypto.randomUUID()}${kind === 'file' ? '.txt' : ''}`;
      const linkPath = path.join(cwd, linkName);
      if (kind === 'dir') {
        fs.symlinkSync(externalRoot, linkPath, 'dir');
      } else {
        const externalFile = path.join(externalRoot, 'secret.txt');
        fs.writeFileSync(externalFile, 'top secret');
        fs.symlinkSync(externalFile, linkPath, 'file');
      }
      return {
        linkPath,
        externalRoot,
        cleanup: () => {
          fs.rmSync(linkPath, { force: true });
          fs.rmSync(externalRoot, { recursive: true, force: true });
        },
      };
    }

    it('ssh_download rejects writing through a symlinked directory', async () => {
      const registry = new ToolRegistry();
      const home = makeHome();
      const ctx = ctxFor(home);
      registerDownloadTool(registry, ctx);
      const escape = makeEscape('dir');
      try {
        const res = await registry.call('ssh_download', {
          host: 'web-1',
          remotePath: '/etc/passwd',
          localPath: `${path.basename(escape.linkPath)}/out.txt`,
        });
        expect(res.isError).toBe(true);
        expect((res.content[0] as { text: string }).text).toContain('symlink');
        expect(fs.existsSync(path.join(escape.externalRoot, 'out.txt'))).toBe(false);
      } finally {
        escape.cleanup();
      }
    });

    it('ssh_download rejects a localPath that is itself a symlink', async () => {
      const registry = new ToolRegistry();
      const home = makeHome();
      const ctx = ctxFor(home);
      registerDownloadTool(registry, ctx);
      const escape = makeEscape('file');
      try {
        const res = await registry.call('ssh_download', {
          host: 'web-1',
          remotePath: '/etc/passwd',
          localPath: path.basename(escape.linkPath),
        });
        expect(res.isError).toBe(true);
        expect((res.content[0] as { text: string }).text).toContain('symlink');
        expect(fs.readFileSync(escape.linkPath, 'utf8')).toBe('top secret');
      } finally {
        escape.cleanup();
      }
    });

    it('ssh_upload rejects reading through a symlinked directory', async () => {
      const registry = new ToolRegistry();
      const home = makeHome();
      const ctx = ctxFor(home);
      registerUploadTool(registry, ctx);
      const escape = makeEscape('dir');
      const secretInExternalDir = path.join(escape.externalRoot, 'secret.txt');
      fs.writeFileSync(secretInExternalDir, 'top secret');
      try {
        const res = await registry.call('ssh_upload', {
          host: 'web-1',
          localPath: `${path.basename(escape.linkPath)}/secret.txt`,
          remotePath: '/tmp/x',
        });
        expect(res.isError).toBe(true);
        expect((res.content[0] as { text: string }).text).toContain('symlink');
      } finally {
        escape.cleanup();
      }
    });

    it('ssh_upload rejects a localPath that is itself a symlink to an outside file', async () => {
      const registry = new ToolRegistry();
      const home = makeHome();
      const ctx = ctxFor(home);
      registerUploadTool(registry, ctx);
      const escape = makeEscape('file');
      try {
        const res = await registry.call('ssh_upload', {
          host: 'web-1',
          localPath: path.basename(escape.linkPath),
          remotePath: '/tmp/x',
        });
        expect(res.isError).toBe(true);
        expect((res.content[0] as { text: string }).text).toContain('symlink');
      } finally {
        escape.cleanup();
      }
    });
  });

  describe('resolveInsideWorkspace still allows normal in-workspace paths', () => {
    it('accepts a plain relative path for a download target that does not exist yet', () => {
      const cwd = process.cwd();
      const rel = `be-tr-normal-${crypto.randomUUID()}.txt`;
      const resolved = resolveInsideWorkspace(rel, { forWrite: true });
      expect(resolved).toBe(path.join(cwd, rel));
    });

    it('accepts a plain relative path for an existing upload source', () => {
      const cwd = process.cwd();
      const rel = `be-tr-normal-${crypto.randomUUID()}.txt`;
      const abs = path.join(cwd, rel);
      fs.writeFileSync(abs, 'ok');
      try {
        const resolved = resolveInsideWorkspace(rel, { forWrite: false });
        expect(resolved).toBe(abs);
      } finally {
        fs.rmSync(abs, { force: true });
      }
    });

    it('still rejects `..` traversal', () => {
      expect(() => resolveInsideWorkspace('../escape.bin', { forWrite: true })).toThrow(
        'stay inside the workspace',
      );
    });
  });
});
