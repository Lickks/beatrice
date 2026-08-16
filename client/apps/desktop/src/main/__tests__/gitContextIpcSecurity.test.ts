import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const ipcSource = readFileSync(new URL('../git-context/ipc.ts', import.meta.url), 'utf8');

describe('git-context remote IPC security contract', () => {
  it('guards local SSH probes before any session lookup or host connection', () => {
    const guard = ipcSource.indexOf('assertTrustedAppRendererEvent(event);');
    const remoteLookup = ipcSource.indexOf('if (deviceLinkInvoke || requestedRemoteHostId)');

    expect(ipcSource).toContain("if (requestedRemoteHostId !== null && !deviceLinkInvoke)");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(remoteLookup).toBeGreaterThan(guard);
  });

  it('keeps device-link invokes on their async-context authorization path', () => {
    expect(ipcSource).toContain('if (requestedRemoteHostId !== null && !deviceLinkInvoke)');
    expect(ipcSource).toContain('const deviceLinkInvoke = isDeviceLinkInvoke();');
  });

  it('resolves AWB session git context via worktree_detect instead of returning empty', () => {
    expect(ipcSource).toContain('awbSessionGitContext');
    expect(ipcSource).toContain('AWB git context detect failed');
    expect(ipcSource).not.toMatch(
      /if \(isAwbRemoteHostId\(remoteHostId\)\) \{\s*return \{ workdir: null, head: null, source: null \};/,
    );
  });

  it('fails closed when device-link PR refs lookup is unavailable', () => {
    const lookup = ipcSource.indexOf('const refs = await listPrRefs(remoteSessionId);');
    const clear = ipcSource.indexOf('return [];', lookup);
    const statusQuery = ipcSource.indexOf('return prStatusService!.getStatuses(parsed);');

    expect(ipcSource).toContain("log.warn('remote PR refs lookup failed (fail closed)'");
    expect(lookup).toBeGreaterThanOrEqual(0);
    expect(clear).toBeGreaterThan(lookup);
    expect(statusQuery).toBeGreaterThan(clear);
  });
});
