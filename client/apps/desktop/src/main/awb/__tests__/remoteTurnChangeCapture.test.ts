import { beforeEach, describe, expect, it, vi } from 'vitest';

const awbReadFile = vi.fn();
const ingestRemoteTurnChangeSet = vi.fn(async (..._args: unknown[]) => undefined);
const beginLogicalWorkspace = vi.fn((..._args: unknown[]) => ({
  finish: () => [] as string[],
}));

vi.mock('../../turn-change-set/store.js', () => ({
  beginLogicalTurnChangeSetWorkspace: (...args: unknown[]) => beginLogicalWorkspace(...args),
  ingestRemoteTurnChangeSet: (...args: unknown[]) => ingestRemoteTurnChangeSet(...args),
}));

vi.mock('../fsBridge.js', () => ({
  parseAwbWorkdir: (workdir: string | null | undefined) => {
    const raw = (workdir ?? '').trim();
    if (raw.startsWith('awb://')) {
      return raw.slice('awb://'.length).split('/')[0] || 'default';
    }
    return raw || 'default';
  },
  awbReadFile: (...args: unknown[]) => awbReadFile(...args),
}));

vi.mock('../store.js', () => {
  const credentials = {
    user: 'user-bob',
    operator: 'bob',
    displayName: 'Bob',
    controlAccessToken: 'control-token',
    controlExpiresAt: 4_102_444_800_000,
    nodeId: 'node-b',
    nodeUrl: 'https://node-b.example',
    nodeAccessToken: 'node-token',
    nodeExpiresAt: 4_102_444_800_000,
  };
  return {
    readAwbSessionCredentials: () => credentials,
    captureAwbCredentialsContext: () => ({ credentials, endpointId: 'awb:test', generation: 1 }),
    isAwbCredentialsContextCurrent: () => true,
  };
});

vi.mock('../../security/sensitivePath.js', () => ({
  detectSensitivePath: () => false,
}));

import {
  beginAwbRemoteTurnChangeCapture,
  clearAwbRemoteTurnChangeCapture,
  finalizeAwbRemoteTurnChangeCapture,
  noteAwbRemoteToolIntent,
} from '../remoteTurnChangeCapture.js';

describe('remoteTurnChangeCapture (per-path, original semantics)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAwbRemoteTurnChangeCapture('sess-1');
  });

  it('begin does not read any workspace files', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
    });
    expect(awbReadFile).not.toHaveBeenCalled();
    expect(beginLogicalWorkspace).toHaveBeenCalled();
  });

  it('Write tool intent captures only that path, finalize diffs after', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
    });

    awbReadFile
      .mockResolvedValueOnce({ content: 'old\n', size: 4 }) // before
      .mockResolvedValueOnce({ content: 'new\n', size: 4 }); // after

    await noteAwbRemoteToolIntent('sess-1', 'Write', { file_path: 'src/main.go' });
    expect(awbReadFile).toHaveBeenCalledTimes(1);
    expect(awbReadFile).toHaveBeenCalledWith('awb://agentim-recon-3', 'src/main.go');

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', 'turn-1');
    expect(awbReadFile).toHaveBeenCalledTimes(2);
    expect(ingestRemoteTurnChangeSet).toHaveBeenCalledTimes(1);
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      unifiedDiff: string;
      terminalState: string;
    };
    expect(ingested.terminalState).toBe('complete');
    expect(ingested.unifiedDiff).toContain('src/main.go');
    expect(ingested.unifiedDiff).toContain('old');
    expect(ingested.unifiedDiff).toContain('new');
  });

  it('Bash marks opaque without reading files', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
    });
    noteAwbRemoteToolIntent('sess-1', 'Bash', { command: 'rm -rf .' });
    expect(awbReadFile).not.toHaveBeenCalled();
    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);
    expect(ingestRemoteTurnChangeSet).toHaveBeenCalled();
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      incompleteReasons: string[];
    };
    expect(ingested.incompleteReasons).toContain('opaque-tool');
  });
});
