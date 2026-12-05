import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  ensureWorkspace: vi.fn(),
  broadcast: vi.fn(),
}));

vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc: h.rpc }) }));
vi.mock('../fsBridge.js', () => ({ awbEnsureWorkspaceNamed: h.ensureWorkspace }));
vi.mock('../chatTransport.js', () => ({
  decodeAwbSdkSessionId: () => null,
  clearAwbSessionMap: async () => {},
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: h.broadcast }));
vi.mock('../../localDb/agentIslandSessionPatch.js', () => ({ notifyAgentIslandSessionPatch: () => {} }));
vi.mock('../../appSessionState.js', () => ({ isAppSessionBoundaryPending: () => false }));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => null,
  isDataOwnerBroadcastScopeCurrent: () => true,
}));

import { finishPendingSoloSessionMove } from '../soloSessionMove';

function fixture(target: string) {
  const written: unknown[] = [];
  const db = {
    update: () => ({
      set: (patch: unknown) => {
        written.push(patch);
        return { where: () => ({
          returning: async () => [{ projectFileHistory: [] }],
          run: async () => ({ changes: 1 }),
        }) };
      },
    }),
  };
  return {
    row: {
      id: 'job', awbSessionId: 'sess_1', sdkSessionId: null,
      workingDir: 'awb://source', remoteHostId: 'awb', pendingProjectMove: target,
    },
    scope: { db, assertCurrent: () => {}, owner: null } as unknown as NonNullable<Parameters<typeof finishPendingSoloSessionMove>[1]>,
    written,
  };
}

describe('pending Solo project move', () => {
  beforeEach(() => vi.clearAllMocks());

  it('commits a registered AWB target using the original Server binding', async () => {
    const { row, scope } = fixture('awb://target');
    h.rpc.mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' })
      .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'target' });

    await expect(finishPendingSoloSessionMove(row, scope)).resolves.toEqual({
      workingDir: 'awb://target', remoteHostId: 'awb',
    });
    expect(h.rpc).toHaveBeenLastCalledWith('session_move_workspace', {
      session_id: 'sess_1', source: 'source', target: 'target', observe_only: false,
    });
  });

  it('ensures the default workspace and resumes the same binding when moving into Chat', async () => {
    const { row, scope } = fixture('awb://default');
    h.rpc.mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' })
      .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'default' });

    await expect(finishPendingSoloSessionMove(row, scope)).resolves.toEqual({
      workingDir: 'awb://default', remoteHostId: 'awb',
    });
    expect(h.ensureWorkspace).toHaveBeenCalledWith('default', { createIfMissing: true });
    expect(h.rpc).toHaveBeenLastCalledWith('session_move_workspace', {
      session_id: 'sess_1', source: 'source', target: 'default', observe_only: false,
    });
  });

  it('clears the intent when the SSH project was removed while still in the source project', async () => {
    const { row, scope, written } = fixture('ssh://host/');
    h.rpc.mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' })
      .mockResolvedValueOnce({ hosts: [] })
      .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' });

    await expect(finishPendingSoloSessionMove(row, scope)).rejects.toMatchObject({ reason: 'unavailable' });
    expect(written).toEqual([{ pendingProjectMove: null }]);
    expect(h.rpc).toHaveBeenLastCalledWith('session_move_workspace', {
      session_id: 'sess_1', source: 'source', target: 'ssh-host', observe_only: true,
    });
    expect(h.ensureWorkspace).not.toHaveBeenCalled();
  });

  it('preserves a committed route when its reply was lost and the SSH catalog changed', async () => {
    const { row, scope, written } = fixture('ssh://host/');
    h.rpc.mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' })
      .mockResolvedValueOnce({ hosts: [] })
      .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'ssh-host' });

    await expect(finishPendingSoloSessionMove(row, scope)).resolves.toMatchObject({ workingDir: 'ssh://host/' });
    expect(written).toEqual([expect.objectContaining({ projectMoved: true })]);
  });

  it('finalizes a lost successful SSH root move with no duplicate RPC', async () => {
    const { row, scope } = fixture('ssh://host/');
    h.rpc.mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'ssh-host' });

    await expect(finishPendingSoloSessionMove(row, scope)).resolves.toEqual({
      workingDir: 'ssh://host/', remoteHostId: 'host',
    });
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });
});
