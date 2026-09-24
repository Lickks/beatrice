/**
 * fileservice lifecycle: pidfile orphan cleanup, no pkill, no feature gate.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildOrphanCleanupScript,
  buildUninstallScript,
  getFileServiceClient,
  ownedPidfilePath,
  resetFileserviceState,
} from '../src/fileservice/lifecycle.js';
import type { HostEntry } from '../src/hoststore.js';
import type { SshPool } from '../src/ssh2/pool.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

afterEach(() => {
  resetFileserviceState();
});

describe('buildOrphanCleanupScript', () => {
  const script = buildOrphanCleanupScript({
    pidfilePath: '/home/deploy/.beatrice-fs/0.1.0/file-service.pid',
    identityNeedle: 'file-service.mjs',
  });

  it('confirms the pid is still alive before killing', () => {
    expect(script).toContain('kill -0');
  });

  it('identifies the process via ps or /proc cmdline', () => {
    expect(script.includes('/proc/') || script.includes('ps -p')).toBe(true);
  });

  it('requires the file-service.mjs identity needle', () => {
    expect(script).toContain('file-service.mjs');
  });

  it('never uses a process-name sweep', () => {
    expect(script).not.toMatch(/p[\u006B]ill/);
  });

  it('uses break, not exit, so it can be inlined', () => {
    expect(script).toContain('break');
    expect(script).not.toMatch(/\bexit\b/);
  });
});

describe('buildUninstallScript', () => {
  const script = buildUninstallScript();

  it('cleans every version pid then removes the install tree', () => {
    expect(script).toContain('rm -rf');
    expect(script).toContain('.beatrice-fs');
    // 各进程的 file-service.<token>.pid 和旧版无 token 的 file-service.pid 都要清。
    expect(script).toContain('file-service*.pid');
    expect(script).toContain('kill -0');
  });

  it('never uses a process-name sweep', () => {
    expect(script).not.toMatch(/p[\u006B]ill/);
  });
});

describe('ownedPidfilePath', () => {
  it('gives each process its own pidfile so they never reap each other', async () => {
    const base = '$HOME/.beatrice-fs/v1/file-service.pid';
    const mine = ownedPidfilePath(base);
    expect(mine).toMatch(/^\$HOME\/\.beatrice-fs\/v1\/file-service\.[0-9a-f]{12}\.pid$/);
    expect(ownedPidfilePath(base)).toBe(mine);

    // 另一个进程（helper daemon 与会话 MCP 各自加载一份模块）拿到的是另一个 pidfile。
    vi.resetModules();
    const other = await import('../src/fileservice/lifecycle.js');
    expect(other.ownedPidfilePath(base)).not.toBe(mine);
    expect(buildOrphanCleanupScript({ pidfilePath: mine, identityNeedle: 'x' })).not.toContain(
      other.ownedPidfilePath(base),
    );
  });
});

describe('getFileServiceClient', () => {
  it('attempts install with no feature gate (probes the host)', async () => {
    let exec = 0;
    let execStream = 0;
    const pool = {
      exec: async () => {
        exec += 1;
        return { stdout: '', stderr: '', exitCode: 0, truncated: false };
      },
      execStream: async () => {
        execStream += 1;
        throw new Error('should not start a stream');
      },
    } as unknown as SshPool;

    const client = await getFileServiceClient(pool, HOST, { bundleBytes: Buffer.from('noop') });

    // Probe runs and fails (empty probe output → home not writable), so no client;
    // the point is that nothing short-circuits before touching the host.
    expect(client).toBeNull();
    expect(exec).toBeGreaterThan(0);
    expect(execStream).toBe(0);
  });
});
