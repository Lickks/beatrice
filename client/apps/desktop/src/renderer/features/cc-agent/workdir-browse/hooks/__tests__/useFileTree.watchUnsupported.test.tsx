// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listDir: vi.fn(),
  startWatch: vi.fn(),
  stopWatch: vi.fn(),
  eventHandler: { current: null as ((event: unknown) => void) | null },
}));

vi.mock('@/lib/fileBrowserTransport', () => ({
  AWB_WATCH_UNSUPPORTED_CODE: 'UNSUPPORTED',
  fileBrowserApiFor: () => ({ listDir: mocks.listDir }),
  onFileTreeEventFor: (_deviceId: unknown, cb: (event: unknown) => void) => {
    mocks.eventHandler.current = cb;
    return () => {
      mocks.eventHandler.current = null;
    };
  },
  startWatchFor: mocks.startWatch,
  stopWatchFor: mocks.stopWatch,
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

import { useFileTree } from '../useFileTree';

function entry(name: string): { name: string; relPath: string; type: 'file'; size: number; mtimeMs: number } {
  return { name, relPath: name, type: 'file', size: 1, mtimeMs: 1 };
}

describe('useFileTree watch unsupported', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventHandler.current = null;
    mocks.startWatch.mockResolvedValue(undefined);
    mocks.stopWatch.mockResolvedValue(undefined);
    mocks.listDir.mockResolvedValue([entry('README.md')]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 挂载 hook 并等首个 root listDir 落地。 */
  async function mount(workdir: string) {
    const rendered = renderHook(() => useFileTree({ workdir, remoteHostId: 'awb' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return rendered;
  }

  it('flags watchUnsupported and keeps the initial tree when start-watch returns UNSUPPORTED', async () => {
    // main 对旧节点返回 {ok:false, code:'UNSUPPORTED'}(resolved,不是 reject)。
    mocks.startWatch.mockResolvedValue({ ok: false, code: 'UNSUPPORTED' });
    const { result } = await mount('awb://unsupported-1');

    // 能力缺失是可观察状态,UI 据此渲染手动刷新占位。
    expect(result.current.watchUnsupported).toBe(true);
    // 初始树保留:root listDir 的结果不被清空。
    expect(result.current.entries.get('')).toHaveLength(1);
    expect(result.current.initialLoading).toBe(false);
    expect(result.current.loadError).toBeNull();
    // 手动刷新仍触发 listDir(结构断言:refresh 走 fs_list)。
    const callsBefore = mocks.listDir.mock.calls.length;
    await act(async () => {
      await result.current.refresh();
    });
    expect(mocks.listDir.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it('stays watchUnsupported=false when startWatch succeeds', async () => {
    mocks.startWatch.mockResolvedValue({ ok: true });
    const { result } = await mount('awb://supported-1');
    expect(result.current.watchUnsupported).toBe(false);
  });

  it('treats a startWatch failure without the UNSUPPORTED code as a silent enhancement gap, not unsupported', async () => {
    // 网络瞬断等一般失败不是能力缺失:不点亮 UNSUPPORTED 占位。
    mocks.startWatch.mockRejectedValue(new Error('connect timeout'));
    const { result } = await mount('awb://transient-1');
    expect(result.current.watchUnsupported).toBe(false);
    expect(result.current.entries.get('')).toHaveLength(1);
  });
});
