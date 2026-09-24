// @vitest-environment jsdom
/**
 * useKnownAwbProjects 的取数纪律（E9a）：
 *
 *   1. 双 consumer 同轮挂载,一组恰好 workspace+ssh 两次 RPC(singleflight);
 *   2. TTL 内 remount 零 RPC;
 *   3. TTL 过期后挂载恰好再拉一轮(不 force 风暴);
 *   4. 变更入口 refreshKnownAwbProjects 显式 invalidate,绕过 TTL 立即重拉;
 *   5. awb:changed 广播让所有挂载实例丢缓存重拉。
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

type RpcFn = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

type ImportProgressPayload = { phase: string };

interface AwbBridge {
  awb: {
    rpc: RpcFn;
    onChanged: (cb: () => void) => () => void;
    onImportLocalFolderProgress?: (cb: (payload: ImportProgressPayload) => void) => () => void;
  };
}

function currentRpc(): ReturnType<typeof vi.fn> {
  return (window as unknown as { electronAPI: AwbBridge }).electronAPI.awb
    .rpc as unknown as ReturnType<typeof vi.fn>;
}

function setRpc(next: RpcFn): void {
  (window as unknown as { electronAPI: AwbBridge }).electronAPI.awb.rpc = next;
}

function installAwbBridge(rpc: RpcFn): {
  changedListeners: Array<() => void>;
  importProgressListeners: Array<(payload: ImportProgressPayload) => void>;
  bridge: AwbBridge;
} {
  const changedListeners: Array<() => void> = [];
  const importProgressListeners: Array<(payload: ImportProgressPayload) => void> = [];
  const bridge: AwbBridge = {
    awb: {
      rpc,
      onChanged: (cb: () => void) => {
        changedListeners.push(cb);
        return () => {
          const i = changedListeners.indexOf(cb);
          if (i >= 0) changedListeners.splice(i, 1);
        };
      },
      onImportLocalFolderProgress: (cb: (payload: ImportProgressPayload) => void) => {
        importProgressListeners.push(cb);
        return () => {
          const i = importProgressListeners.indexOf(cb);
          if (i >= 0) importProgressListeners.splice(i, 1);
        };
      },
    },
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = bridge;
  return { changedListeners, importProgressListeners, bridge };
}

function okRpc() {
  return vi.fn<RpcFn>(async (method) => {
    if (method === 'workspace_list') return { workspaces: [{ name: 'alpha' }, { name: 'beta' }] };
    if (method === 'ssh_host_list') return { hosts: [] };
    return null;
  });
}

describe('useKnownAwbProjects fetch discipline', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T00:00:00Z'));
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('双 consumer 同轮挂载, 一组恰好 workspace+ssh 两次 RPC', async () => {
    const rpc = okRpc();
    installAwbBridge(rpc);
    const { useKnownAwbProjects } = await import('../useKnownAwbProjects');

    const first = renderHook(() => useKnownAwbProjects());
    const second = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['workspace_list', 'ssh_host_list']);
    expect(first.result.current.map((p) => p.name)).toEqual(['alpha', 'beta']);
    expect(second.result.current.map((p) => p.name)).toEqual(['alpha', 'beta']);
    first.unmount();
    second.unmount();
  });

  it('TTL 内 remount 零 RPC, 拿同一份稳定快照', async () => {
    const rpc = okRpc();
    installAwbBridge(rpc);
    const { useKnownAwbProjects } = await import('../useKnownAwbProjects');

    const first = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(first.result.current.map((p) => p.name)).toEqual(['alpha', 'beta']);
    const snapshot = first.result.current;
    first.unmount();

    const second = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rpc).toHaveBeenCalledTimes(2); // 没有新增 RPC
    expect(second.result.current).toBe(snapshot); // 稳定引用
    second.unmount();
  });

  it('TTL 过期后挂载恰好再拉一轮', async () => {
    const rpc = okRpc();
    installAwbBridge(rpc);
    const { useKnownAwbProjects } = await import('../useKnownAwbProjects');

    const first = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    first.unmount();
    expect(rpc).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000); // 越过 TTL
    });
    const second = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rpc).toHaveBeenCalledTimes(4); // 恰好再来一轮双 RPC
    second.unmount();
  });

  it('变更入口 refreshKnownAwbProjects 显式 invalidate, 立即重拉', async () => {
    const rpc = okRpc();
    installAwbBridge(rpc);
    const { useKnownAwbProjects, refreshKnownAwbProjects } = await import(
      '../useKnownAwbProjects'
    );

    const hook = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.result.current.map((p) => p.name)).toEqual(['alpha', 'beta']);
    expect(rpc).toHaveBeenCalledTimes(2);

    await act(async () => {
      await refreshKnownAwbProjects(); // TTL 内也必须重拉
    });
    expect(rpc).toHaveBeenCalledTimes(4);
    hook.unmount();
  });

  it('awb:changed 广播让挂载中的实例丢缓存重拉并更新', async () => {
    const { changedListeners } = installAwbBridge(okRpc());
    const { useKnownAwbProjects } = await import('../useKnownAwbProjects');

    const hook = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.result.current.map((p) => p.name)).toEqual(['alpha', 'beta']);
    expect(currentRpc().mock.calls.length).toBe(2);

    // Server 侧删掉 beta 之后广播。
    const rpc2 = vi.fn(async (method: string) => {
      if (method === 'workspace_list') return { workspaces: [{ name: 'alpha' }] };
      if (method === 'ssh_host_list') return { hosts: [] };
      return null;
    });
    setRpc(rpc2);
    expect(changedListeners.length).toBe(1);
    await act(async () => {
      changedListeners.forEach((cb) => cb());
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.result.current.map((p) => p.name)).toEqual(['alpha']);
    expect(rpc2.mock.calls.length).toBe(2);
    hook.unmount();
  });

  it('导入本机文件夹完成(phase: done)后立即重拉,新工作区不必等 60s TTL', async () => {
    const { importProgressListeners } = installAwbBridge(okRpc());
    const { useKnownAwbProjects } = await import('../useKnownAwbProjects');

    const hook = renderHook(() => useKnownAwbProjects());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.result.current.map((p) => p.name)).toEqual(['alpha', 'beta']);
    expect(currentRpc().mock.calls.length).toBe(2);
    expect(importProgressListeners.length).toBe(1);

    // 导入过程中的中间阶段不该触发重拉。
    const rpc2 = vi.fn(async (method: string) => {
      if (method === 'workspace_list') {
        return { workspaces: [{ name: 'alpha' }, { name: 'beta' }, { name: 'imported' }] };
      }
      if (method === 'ssh_host_list') return { hosts: [] };
      return null;
    });
    setRpc(rpc2);
    await act(async () => {
      importProgressListeners.forEach((cb) => cb({ phase: 'uploading' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rpc2.mock.calls.length).toBe(0);

    // done 阶段:TTL 内也必须立即重拉,新工作区随之出现。
    await act(async () => {
      importProgressListeners.forEach((cb) => cb({ phase: 'done' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.result.current.map((p) => p.name)).toEqual(['alpha', 'beta', 'imported']);
    expect(rpc2.mock.calls.length).toBe(2);
    hook.unmount();
  });
});
