import { describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import { registerDownloadTool, registerUploadTool } from '../src/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { readHosts } from '../src/hoststore.js';
import { readSessionTarget } from '../src/target.js';
import type { ToolContext } from '../src/tools/_shared.js';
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
});
