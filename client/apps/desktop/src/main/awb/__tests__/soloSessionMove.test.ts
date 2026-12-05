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

import { AwbHttpError } from '../httpClient';
import { finishPendingSoloSessionMove, moveSoloSessionProject } from '../soloSessionMove';

function fixture(target: string, legacy?: { agentKind: string; activeTurnStartedAt: number | null }) {
  const written: unknown[] = [];
  const row = {
    id: 'job', awbSessionId: legacy ? null : 'sess_1', sdkSessionId: legacy ? '11111111-2222-3333-4444-555555555555' : null,
    workingDir: 'awb://source', remoteHostId: 'awb', pendingProjectMove: legacy ? null : target,
    status: 'active', source: 'desktop', clearedAt: null, hiddenAt: null, awbQuotaResumeAt: null, ...legacy,
  };
  const db = {
    select: (columns?: unknown) => ({
      from: () => ({ where: () => ({ limit: async () => columns ? [] : [row] }) }),
    }),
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
    row,
    scope: { db, assertCurrent: () => {}, owner: null } as unknown as NonNullable<Parameters<typeof finishPendingSoloSessionMove>[1]>,
    written,
  };
}

describe('pending Solo project move', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([{ agentKind: 'cc', activeTurnStartedAt: 100 }, { agentKind: 'codex', activeTurnStartedAt: null }])(
    'recovers the binding and moves the existing $agentKind conversation',
    async legacy => {
      const { scope, written } = fixture('awb://target', legacy);
      h.rpc.mockResolvedValueOnce({ binding: { id: 'sess_1', idle: true } })
        .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' })
        .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'target' });
      const prepare = vi.fn(async () => {});

      await expect(moveSoloSessionProject('job', 'awb://source', 'awb://target', prepare, scope))
        .resolves.toMatchObject({ workingDir: 'awb://target' });
      expect(prepare).toHaveBeenCalledOnce();
      expect(written[0]).toMatchObject({ awbSessionId: 'sess_1', pendingProjectMove: 'awb://target' });
      expect(written[0]).not.toHaveProperty('lastTurnEndedAt');
      expect(h.rpc).toHaveBeenNthCalledWith(1, 'session_move_find_binding', {
        desktop_id: 'job', source: 'source', engine: legacy.agentKind === 'cc' ? 'claude' : 'codex', resume_id: '11111111-2222-3333-4444-555555555555',
      });
      expect(h.rpc).toHaveBeenLastCalledWith('session_move_workspace', {
        session_id: 'sess_1', source: 'source', target: 'target', observe_only: false, desktop_id: 'job', expected_resume_id: '11111111-2222-3333-4444-555555555555',
      });
    },
  );

  it.each([
    { binding: null, reason: 'bindingMissing' },
    { binding: { id: 'sess_1', idle: false }, reason: 'busy' },
  ])('stops safely before touching the original route when the lookup returns $reason', async ({ binding, reason }) => {
    const { scope, written } = fixture('awb://target', { agentKind: 'cc', activeTurnStartedAt: 100 });
    h.rpc.mockResolvedValueOnce({ binding });
    const prepare = vi.fn(async () => {});

    await expect(moveSoloSessionProject('job', 'awb://source', 'awb://target', prepare, scope))
      .rejects.toMatchObject({ reason });
    expect(prepare).not.toHaveBeenCalled();
    expect(written).toEqual([]);
  });

  it('abandons the move without dropping the proven AWB ID when the resume identity changed', async () => {
    const { row, scope, written } = fixture('awb://target');
    h.rpc.mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' })
      .mockRejectedValueOnce(new AwbHttpError('resume changed', 'session_move_identity_changed', 409))
      .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' });

    await expect(finishPendingSoloSessionMove({ ...row, sdkSessionId: '11111111-2222-3333-4444-555555555555' }, scope))
      .rejects.toMatchObject({ reason: 'bindingMissing' });
    expect(written).toEqual([{ pendingProjectMove: null }]);
  });

  it('commits a registered AWB target using the original Server binding', async () => {
    const { row, scope } = fixture('awb://target');
    h.rpc.mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'source' })
      .mockResolvedValueOnce({ id: 'sess_1', workspace_name: 'target' });

    await expect(finishPendingSoloSessionMove(row, scope)).resolves.toEqual({
      workingDir: 'awb://target', remoteHostId: 'awb',
    });
    expect(h.rpc).toHaveBeenLastCalledWith('session_move_workspace', {
      session_id: 'sess_1', source: 'source', target: 'target', observe_only: false, desktop_id: 'job', expected_resume_id: null,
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
      session_id: 'sess_1', source: 'source', target: 'default', observe_only: false, desktop_id: 'job', expected_resume_id: null,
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
      session_id: 'sess_1', source: 'source', target: 'ssh-host', observe_only: true, desktop_id: 'job', expected_resume_id: null,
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
