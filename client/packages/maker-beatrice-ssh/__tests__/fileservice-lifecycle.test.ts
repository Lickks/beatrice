/**
 * fileservice lifecycle: feature flag, pidfile orphan cleanup, no pkill.
 */

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildOrphanCleanupScript,
  buildUninstallScript,
  getFileServiceClient,
  isFileserviceEnabled,
  resetFileserviceState,
  setFileserviceEnabledForTests,
} from '../src/fileservice/lifecycle.js';
import type { HostEntry } from '../src/hoststore.js';
import type { SshPool } from '../src/ssh2/pool.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

afterEach(() => {
  setFileserviceEnabledForTests(null);
  resetFileserviceState();
});

describe('isFileserviceEnabled', () => {
  it('defaults to false when env is unset', () => {
    setFileserviceEnabledForTests(null);
    delete process.env.AWB_FILESERVICE_SSH_ENABLED;
    expect(isFileserviceEnabled()).toBe(false);
  });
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
    expect(script).toContain('file-service.pid');
    expect(script).toContain('kill -0');
  });

  it('never uses a process-name sweep', () => {
    expect(script).not.toMatch(/p[\u006B]ill/);
  });
});

describe('getFileServiceClient', () => {
  it('returns null without exec when the switch is off', async () => {
    setFileserviceEnabledForTests(false);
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

    expect(client).toBeNull();
    expect(exec).toBe(0);
    expect(execStream).toBe(0);
  });
});
