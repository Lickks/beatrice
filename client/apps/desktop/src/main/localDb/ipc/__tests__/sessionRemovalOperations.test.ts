import { describe, expect, it, vi } from 'vitest';

import { quiesceSessionBeforeWorktreeRecycle } from '../sessionRemovalOperations';

describe('quiesceSessionBeforeWorktreeRecycle', () => {
  it('revalidates removal around closing the Agent session', async () => {
    const order: string[] = [];
    const isSessionStillRemovable = vi.fn(async () => {
      order.push('check');
      return true;
    });
    const closeSession = vi.fn(async () => {
      order.push('close');
    });

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(true);
    expect(order).toEqual(['check', 'check', 'close', 'check', 'check']);
  });

  it('does not recycle a task restored before close settles', async () => {
    const isSessionStillRemovable = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const closeSession = vi.fn(async () => undefined);

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(false);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('does not recycle a task restored while Agent close settles', async () => {
    const isSessionStillRemovable = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const closeSession = vi.fn(async () => undefined);

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(false);
    expect(closeSession).toHaveBeenCalledWith('session-a');
  });

  it('does not recycle when Agent close fails', async () => {
    const closeError = new Error('agent session is still alive');
    const closeSession = vi.fn(async () => {
      throw closeError;
    });

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable: vi.fn(async () => true),
        closeSession,
      }),
    ).rejects.toBe(closeError);
    expect(closeSession).toHaveBeenCalledWith('session-a');
  });

  it('stops before each side effect when the captured owner changes', async () => {
    let current = true;
    const isSessionStillRemovable = vi.fn(async () => {
      current = false;
      return true;
    });
    const closeSession = vi.fn(async () => undefined);

    await expect(
      quiesceSessionBeforeWorktreeRecycle('shared-session-id', {
        isOwnerCurrent: () => current,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(false);
    expect(closeSession).not.toHaveBeenCalled();
  });
});
