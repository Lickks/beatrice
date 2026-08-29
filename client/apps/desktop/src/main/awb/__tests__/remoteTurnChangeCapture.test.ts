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

/** 当前登录身份(operator + node 的指纹)。换账号 = 换这个值,token 续期不动它。 */
const identity = vi.hoisted(() => ({ current: 'awb:test' }));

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
    captureAwbCredentialsContext: () => ({
      credentials,
      endpointId: identity.current,
      generation: 1,
    }),
    isAwbCredentialsIdentityCurrent: (context: { endpointId: string }) =>
      context.endpointId === identity.current,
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
    identity.current = 'awb:test';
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

  // node token TTL 15 分钟,续期只 bump credentialsGeneration、不换身份。以前
  // finalize 按 generation 判,跨越一次续期的长回合整轮被静默丢掉 —— 用户看到
  // "明明编辑了,消息末尾的改动文件列表却没有它"。
  it('keeps the turn across a mid-turn node token refresh', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
    });
    awbReadFile
      .mockResolvedValueOnce({ content: 'old\n', size: 4 })
      .mockResolvedValueOnce({ content: 'new\n', size: 4 });
    await noteAwbRemoteToolIntent('sess-1', 'Edit', { file_path: 'src/main.go' });

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    expect(ingestRemoteTurnChangeSet).toHaveBeenCalledTimes(1);
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      unifiedDiff: string;
    };
    expect(ingested.unifiedDiff).toContain('src/main.go');
  });

  // 换账号必须丢:AWB 的 workspace 路径随身份变,after 读到的会是另一个账号
  // 同名 workspace 的内容,不能落进旧会话的卡片。
  it('drops the turn when the logged-in operator changed mid-turn', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
    });
    awbReadFile
      .mockResolvedValueOnce({ content: 'old\n', size: 4 })
      .mockResolvedValueOnce({ content: 'new\n', size: 4 });
    await noteAwbRemoteToolIntent('sess-1', 'Edit', { file_path: 'src/main.go' });

    identity.current = 'awb:someone-else';
    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    expect(ingestRemoteTurnChangeSet).not.toHaveBeenCalled();
  });
});
