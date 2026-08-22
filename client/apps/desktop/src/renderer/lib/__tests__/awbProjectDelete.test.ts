import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';

const workspaceDelete = vi.fn();
const list = vi.fn();
const patchMeta = vi.fn();
const patchLocal = vi.fn();
const closeSessionQuery = vi.fn();
const purgeSession = vi.fn();

vi.mock('@/lib/sessionService', () => ({
  list: (...args: unknown[]) => list(...args),
  patchMeta: (...args: unknown[]) => patchMeta(...args),
}));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: { patchLocal: (...args: unknown[]) => patchLocal(...args) },
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    closeSessionQuery: (...args: unknown[]) => closeSessionQuery(...args),
    purgeSession: (...args: unknown[]) => purgeSession(...args),
  },
}));
vi.mock('@/lib/composerDraftStore', () => ({ discardDraft: vi.fn() }));
vi.mock('@/lib/sessionLayoutPrefs', () => ({ cleanupSessionLayoutPrefs: vi.fn() }));

function session(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    status: 'active',
    workingDir: 'awb://demo',
    remoteHostId: 'awb',
    ...patch,
  } as Session;
}

beforeEach(() => {
  vi.clearAllMocks();
  patchMeta.mockResolvedValue(undefined);
  (globalThis as unknown as { window: unknown }).window = {
    electronAPI: { awb: { workspaceDelete } },
  };
});

describe('awbWorkspaceNameFromWorkingDir', () => {
  it('reads the workspace name and ignores sub paths', async () => {
    const { awbWorkspaceNameFromWorkingDir } = await import('../awbProjectDelete');
    expect(awbWorkspaceNameFromWorkingDir('awb://demo')).toBe('demo');
    expect(awbWorkspaceNameFromWorkingDir('awb://demo/sub/dir')).toBe('demo');
    expect(awbWorkspaceNameFromWorkingDir('/home/alice/demo')).toBe('');
    expect(awbWorkspaceNameFromWorkingDir(null)).toBe('');
  });
});

describe('isAwbWorkspaceDeletable', () => {
  it('protects the default workspace and empty names', async () => {
    const { isAwbWorkspaceDeletable } = await import('../awbProjectDelete');
    expect(isAwbWorkspaceDeletable('demo')).toBe(true);
    expect(isAwbWorkspaceDeletable('default')).toBe(false);
    expect(isAwbWorkspaceDeletable('')).toBe(false);
  });
});

describe('selectAwbWorkspaceSessions', () => {
  it('takes only live AWB sessions of that workspace', async () => {
    const { selectAwbWorkspaceSessions } = await import('../awbProjectDelete');
    const rows = [
      session('a'),
      session('b', { workingDir: 'awb://demo/sub' }),
      session('c', { workingDir: 'awb://other' }),
      session('d', { status: 'deleted' }),
      session('e', { remoteHostId: null, workingDir: '/local/demo' }),
    ];
    expect(selectAwbWorkspaceSessions(rows, 'demo').map((s) => s.id)).toEqual(['a', 'b']);
  });
});

describe('deleteAwbProject', () => {
  it('passes confirmName and soft-deletes bound sessions', async () => {
    list.mockResolvedValue([session('a'), session('c', { workingDir: 'awb://other' })]);
    workspaceDelete.mockResolvedValue({ deleted: true, name: 'demo' });

    const { deleteAwbProject } = await import('../awbProjectDelete');
    const result = await deleteAwbProject('demo');

    expect(workspaceDelete).toHaveBeenCalledWith({ name: 'demo', confirmName: 'demo' });
    expect(patchMeta).toHaveBeenCalledTimes(1);
    expect(patchMeta).toHaveBeenCalledWith('a', { status: 'deleted' });
    expect(patchLocal).toHaveBeenCalledWith('a', { status: 'deleted' });
    expect(purgeSession).toHaveBeenCalledWith('a');
    expect(result.removedSessionIds).toEqual(['a']);
  });

  it('refuses the protected default workspace without calling the server', async () => {
    const { deleteAwbProject } = await import('../awbProjectDelete');
    await expect(deleteAwbProject('default')).rejects.toThrow();
    expect(workspaceDelete).not.toHaveBeenCalled();
  });

  it('keeps local sessions when the server delete fails', async () => {
    list.mockResolvedValue([session('a')]);
    workspaceDelete.mockRejectedValue(new Error('forbidden'));

    const { deleteAwbProject } = await import('../awbProjectDelete');
    await expect(deleteAwbProject('demo')).rejects.toThrow('forbidden');
    expect(patchMeta).not.toHaveBeenCalled();
  });
});
