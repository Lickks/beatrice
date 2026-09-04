// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

function catalog(model: string, source = 'gateway', authMode = 'gateway') {
  return {
    availableModels: [
      {
        id: model,
        displayName: model,
        contextWindow: 200_000,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      },
    ],
    defaultModel: model,
    source,
    auth_mode: authMode,
    effortLevels: [],
    permissionModes: [],
    hasFastMode: false,
  };
}

function setAwbRpc(
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
): void {
  (window as unknown as { electronAPI: { awb: { rpc: typeof rpc } } }).electronAPI = {
    awb: { rpc },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe('useAwbRemoteCatalog cache', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('deduplicates concurrent catalog requests', async () => {
    const pending = deferred<unknown>();
    const rpc = vi.fn(() => pending.promise);
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');

    const first = renderHook(() => useAwbRemoteCatalog('awb'));
    const second = renderHook(() => useAwbRemoteCatalog('awb'));
    expect(rpc).toHaveBeenCalledOnce();

    await act(async () => pending.resolve({ result: catalog('model-a') }));
    await waitFor(() => expect(first.result.current.startModel).toBe('model-a'));
    expect(second.result.current.startModel).toBe('model-a');
    first.unmount();
    second.unmount();
  });

  it('refreshes the cached catalog after 60 seconds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-18T00:00:00Z'));
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ result: catalog('model-a') })
      .mockResolvedValueOnce({ result: catalog('model-b') });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));
    await act(async () => Promise.resolve());
    expect(hook.result.current.startModel).toBe('model-a');

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(hook.result.current.startModel).toBe('model-b');
    hook.unmount();
  });

  it('falls back to model_list when agent_capabilities fails', async () => {
    const rpc = vi
      .fn()
      .mockRejectedValueOnce(new Error('unsupported'))
      .mockResolvedValueOnce({
        result: {
          models: [{ id: 'model-list', context_window: 128_000 }],
          default_model: 'model-list',
          source: 'gateway',
        },
      });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));

    await waitFor(() => expect(hook.result.current.startModel).toBe('model-list'));
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['agent_capabilities', 'model_list']);
    expect(hook.result.current.error).toBeNull();
    hook.unmount();
  });

  it('names no model when both RPC methods fail', async () => {
    // 够不着 Server 时不能编一个模型出来:它会进模型选择器、被新会话选中,
    // 而网关未必供得出来。目录空 + error,让用户看到失败并重试。
    const rpc = vi.fn().mockRejectedValue(new Error('offline'));
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));

    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.startModel).toBeNull();
    expect(hook.result.current.capabilities?.availableModels ?? []).toEqual([]);
    expect(hook.result.current.source).toBe('unavailable');
    expect(hook.result.current.error).toBe('offline');
    hook.unmount();
  });

  it('exposes authMode from the catalog payload', async () => {
    const rpc = vi.fn().mockResolvedValue({
      result: catalog('claude-sonnet-4-5', 'anthropic', 'claude_subscription'),
    });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));
    await waitFor(() => expect(hook.result.current.startModel).toBe('claude-sonnet-4-5'));
    expect(hook.result.current.authMode).toBe('claude_subscription');
    hook.unmount();
  });

  it('keeps a separate cache per agent so Codex never reuses Claude catalog', async () => {
    const rpc = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method !== 'agent_capabilities') return Promise.reject(new Error('unsupported'));
      const agent = params?.agent;
      return Promise.resolve({
        result: catalog(agent === 'codex' ? 'gpt-5.5-codex' : 'claude-sonnet-4-5'),
      });
    });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');

    const claude = renderHook(() => useAwbRemoteCatalog('awb', 'claude-code'));
    const codex = renderHook(() => useAwbRemoteCatalog('awb', 'codex'));

    await waitFor(() => expect(claude.result.current.startModel).toBe('claude-sonnet-4-5'));
    await waitFor(() => expect(codex.result.current.startModel).toBe('gpt-5.5-codex'));
    expect(rpc).toHaveBeenCalledWith('agent_capabilities', { agent: 'claude-code' });
    expect(rpc).toHaveBeenCalledWith('agent_capabilities', { agent: 'codex' });
    claude.unmount();
    codex.unmount();
  });

  it('refetches on remount so a mode switch does not keep the old list', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        result: catalog('claude-sonnet-4-5', 'anthropic', 'claude_subscription'),
      })
      .mockResolvedValueOnce({
        result: catalog('deepseek-v4-flash', 'gateway', 'gateway'),
      });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const first = renderHook(() => useAwbRemoteCatalog('awb'));
    await waitFor(() => expect(first.result.current.startModel).toBe('claude-sonnet-4-5'));
    first.unmount();

    const second = renderHook(() => useAwbRemoteCatalog('awb'));
    expect(second.result.current.startModel).toBe('claude-sonnet-4-5');
    await waitFor(() => expect(second.result.current.startModel).toBe('deepseek-v4-flash'));
    expect(second.result.current.authMode).toBe('gateway');
    second.unmount();
  });
});
