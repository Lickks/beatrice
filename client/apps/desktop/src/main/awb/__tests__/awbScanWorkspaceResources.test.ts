/** AWB workspace scan cache for ChatInput `@` / `+` palette. */
import { describe, expect, it, vi } from 'vitest';

import { clearAwbScanResultCache, scanResourcesWithCache } from '../fsBridge.js';

describe('scanResourcesWithCache', () => {
  const tree = {
    items: [
      { type: 'dir' as const, name: 'src', relPath: 'src' },
      { type: 'file' as const, name: 'index.ts', relPath: 'src/index.ts' },
      { type: 'file' as const, name: 'README.md', relPath: 'README.md' },
    ],
    truncated: false,
  };

  it('fetches the tree once per workdir and filters each query locally', async () => {
    clearAwbScanResultCache();
    const fetchFullTree = vi.fn(async () => tree);
    const workdir = 'ssh://web-1/srv/app';

    const first = await scanResourcesWithCache(workdir, 2000, { query: 'index' }, fetchFullTree);
    expect(first.items.map((i) => i.relPath)).toEqual(['src/index.ts']);

    // `src/` lists that directory's children; still no second round trip.
    const scoped = await scanResourcesWithCache(workdir, 2000, { query: 'src/' }, fetchFullTree);
    expect(scoped.items.map((i) => i.relPath)).toEqual(['src', 'src/index.ts']);
    expect(fetchFullTree).toHaveBeenCalledTimes(1);
  });

  it('walks the full tree whatever the caller cap, so @ and the finder share one snapshot', async () => {
    clearAwbScanResultCache();
    const fetchFullTree = vi.fn(async () => tree);
    const workdir = 'awb://demo';

    const small = await scanResourcesWithCache(workdir, 1, { query: 'i' }, fetchFullTree);
    expect(small.items).toHaveLength(1);
    expect(small.truncated).toBe(true);
    expect(fetchFullTree).toHaveBeenCalledWith(20_000);

    const all = await scanResourcesWithCache(workdir, undefined, undefined, fetchFullTree);
    expect(all.items).toHaveLength(3);
    expect(fetchFullTree).toHaveBeenCalledTimes(1);
  });

  it('keystrokes during the first walk share one fetch', async () => {
    clearAwbScanResultCache();
    let release!: (v: typeof tree) => void;
    const fetchFullTree = vi.fn(() => new Promise<typeof tree>((r) => { release = r; }));
    const workdir = 'awb://demo';

    const a = scanResourcesWithCache(workdir, 2000, { query: 'i' }, fetchFullTree);
    const b = scanResourcesWithCache(workdir, 2000, { query: 'in' }, fetchFullTree);
    release(tree);
    expect((await a).items.map((i) => i.relPath)).toEqual(['src/index.ts']);
    expect((await b).items.map((i) => i.relPath)).toEqual(['src/index.ts']);
    expect(fetchFullTree).toHaveBeenCalledTimes(1);
  });

  it('serves a stale snapshot at once and refreshes it in the background', async () => {
    clearAwbScanResultCache();
    vi.useFakeTimers();
    try {
      const workdir = 'awb://demo';
      const fresh = {
        items: [...tree.items, { type: 'file' as const, name: 'new.ts', relPath: 'new.ts' }],
        truncated: false,
      };
      let release!: (v: typeof tree) => void;
      const fetchFullTree = vi
        .fn<(max: number) => Promise<typeof tree>>()
        .mockResolvedValueOnce(tree)
        .mockImplementationOnce(() => new Promise((r) => { release = r; }));

      await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
      vi.advanceTimersByTime(31_000);

      // Past the TTL: answered from the old snapshot while the re-walk is pending.
      const stale = await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
      expect(stale.items).toHaveLength(3);
      expect(fetchFullTree).toHaveBeenCalledTimes(2);

      release(fresh);
      await vi.waitFor(async () => {
        const next = await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
        expect(next.items).toHaveLength(4);
      });
      expect(fetchFullTree).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cap 0 skips the network (empty-@ fast path)', async () => {
    clearAwbScanResultCache();
    const fetchFullTree = vi.fn(async () => tree);
    const result = await scanResourcesWithCache('ssh://web-1/srv/app', 0, undefined, fetchFullTree);
    expect(result).toEqual({ items: [], truncated: false });
    expect(fetchFullTree).not.toHaveBeenCalled();
  });
});
