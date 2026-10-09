/**
 * AWB workspace BFS scan for ChatInput `@` / `+` palette.
 * Injects listDir — no HTTP / session credentials required.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  awbScanWorkspaceResourcesWithDeps,
  clearAwbScanResultCache,
  scanResourcesWithCache,
  type AwbDirEntry,
} from '../fsBridge.js';

function entry(name: string, relPath: string, type: 'file' | 'directory'): AwbDirEntry {
  return { name, relPath, type, size: 0, mtimeMs: 0 };
}

describe('awbScanWorkspaceResourcesWithDeps', () => {
  it('BFS walks nested dirs and returns files + dirs', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === '') {
        return [
          entry('src', 'src', 'directory'),
          entry('README.md', 'README.md', 'file'),
          entry('node_modules', 'node_modules', 'directory'),
        ];
      }
      if (relPath === 'src') {
        return [
          entry('index.ts', 'src/index.ts', 'file'),
          entry('lib', 'src/lib', 'directory'),
        ];
      }
      if (relPath === 'src/lib') {
        return [entry('util.ts', 'src/lib/util.ts', 'file')];
      }
      return [];
    });

    const result = await awbScanWorkspaceResourcesWithDeps('awb://demo', 2000, undefined, {
      listDir,
    });
    expect(result.truncated).toBe(false);
    const paths = result.items.map((i) => `${i.type}:${i.relPath}`).sort();
    expect(paths).toEqual(
      [
        'dir:src',
        'dir:src/lib',
        'file:README.md',
        'file:src/index.ts',
        'file:src/lib/util.ts',
      ].sort(),
    );
    // node_modules ignored — never listed as dir item and never descended
    expect(listDir).not.toHaveBeenCalledWith('awb://demo', 'node_modules');
  });

  it('shows .claude / .codex / .agents but hides other dot dirs', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === '') {
        return [
          entry('.claude', '.claude', 'directory'),
          entry('.codex', '.codex', 'directory'),
          entry('.agents', '.agents', 'directory'),
          entry('.git', '.git', 'directory'),
          entry('.env', '.env', 'file'),
        ];
      }
      return [];
    });

    const result = await awbScanWorkspaceResourcesWithDeps('awb://demo', 2000, undefined, {
      listDir,
    });
    const paths = result.items.map((i) => i.relPath).sort();
    expect(paths).toEqual(['.agents', '.claude', '.codex']);
    // .git 是忽略目录(不显示也不下钻),.env 是普通隐藏文件 —— 都不该出现。
    expect(listDir).not.toHaveBeenCalledWith('awb://demo', '.git');
  });

  it('filters by query (name / path / fuzzy)', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === '') {
        return [
          entry('alpha.ts', 'alpha.ts', 'file'),
          entry('beta.md', 'beta.md', 'file'),
          entry('src', 'src', 'directory'),
        ];
      }
      if (relPath === 'src') {
        return [entry('alpha-helper.ts', 'src/alpha-helper.ts', 'file')];
      }
      return [];
    });

    const result = await awbScanWorkspaceResourcesWithDeps(
      'awb://demo',
      2000,
      { query: 'alpha' },
      { listDir },
    );
    const names = result.items.map((i) => i.name).sort();
    expect(names).toEqual(['alpha-helper.ts', 'alpha.ts'].sort());
  });

  it('path prefix src/ scopes listDir and lists all children', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === '') {
        return [entry('src', 'src', 'directory'), entry('README.md', 'README.md', 'file')];
      }
      if (relPath === 'src') {
        return [
          entry('index.ts', 'src/index.ts', 'file'),
          entry('lib', 'src/lib', 'directory'),
          entry('hidden.ts', 'src/hidden.ts', 'file'),
        ];
      }
      if (relPath === 'src/lib') {
        return [entry('util.ts', 'src/lib/util.ts', 'file')];
      }
      return [];
    });

    const result = await awbScanWorkspaceResourcesWithDeps(
      'awb://demo',
      2000,
      { query: 'src/' },
      { listDir },
    );
    // Should start at src/, not re-list root.
    expect(listDir).toHaveBeenCalledWith('awb://demo', 'src');
    expect(listDir).not.toHaveBeenCalledWith('awb://demo', '');
    const paths = result.items.map((i) => i.relPath).sort();
    expect(paths).toEqual(
      ['src/hidden.ts', 'src/index.ts', 'src/lib', 'src/lib/util.ts'].sort(),
    );
  });

  it('path prefix src/ut filters under scope', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === 'src') {
        return [
          entry('index.ts', 'src/index.ts', 'file'),
          entry('lib', 'src/lib', 'directory'),
        ];
      }
      if (relPath === 'src/lib') {
        return [
          entry('util.ts', 'src/lib/util.ts', 'file'),
          entry('other.ts', 'src/lib/other.ts', 'file'),
        ];
      }
      return [];
    });

    const result = await awbScanWorkspaceResourcesWithDeps(
      'awb://demo',
      2000,
      { query: 'src/ut' },
      { listDir },
    );
    expect(listDir).toHaveBeenCalledWith('awb://demo', 'src');
    expect(result.items.map((i) => i.relPath)).toEqual(['src/lib/util.ts']);
  });

  it('respects cap and marks truncated', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === '') {
        return Array.from({ length: 20 }, (_, i) => entry(`f${i}.ts`, `f${i}.ts`, 'file'));
      }
      return [];
    });

    const result = await awbScanWorkspaceResourcesWithDeps('awb://demo', 5, undefined, {
      listDir,
    });
    expect(result.items).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });

  it('swallows only not-found directories and propagates transport/auth failures', async () => {
    const notFound = Object.assign(new Error('gone'), { code: 'NOT_FOUND' });
    const missing = await awbScanWorkspaceResourcesWithDeps('awb://demo', 2000, undefined, {
      listDir: vi.fn(async () => { throw notFound; }),
    });
    expect(missing.items).toEqual([]);

    for (const error of [
      Object.assign(new Error('unauthorized'), { status: 401, code: 'AUTH' }),
      Object.assign(new Error('rate limited'), { status: 429, code: 'RATE_LIMITED' }),
      new TypeError('fetch failed'),
    ]) {
      await expect(awbScanWorkspaceResourcesWithDeps('awb://demo', 2000, undefined, {
        listDir: vi.fn(async () => { throw error; }),
      })).rejects.toBe(error);
    }
  });

  it('awbListAllFiles shape: files only via deps scan', async () => {
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === '') {
        return [entry('a.ts', 'a.ts', 'file'), entry('d', 'd', 'directory')];
      }
      if (relPath === 'd') {
        return [entry('b.ts', 'd/b.ts', 'file')];
      }
      return [];
    });

    const scanned = await awbScanWorkspaceResourcesWithDeps('awb://demo', 2000, undefined, {
      listDir,
    });
    const files = scanned.items.filter((i) => i.type === 'file').map((i) => i.relPath);
    expect(files.sort()).toEqual(['a.ts', 'd/b.ts'].sort());
  });

  it('lists sibling directories concurrently within a BFS wave', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const listDir = vi.fn(async (_workdir: string, relPath = '') => {
      if (relPath === '') {
        return [
          entry('a', 'a', 'directory'),
          entry('b', 'b', 'directory'),
          entry('c', 'c', 'directory'),
          entry('d', 'd', 'directory'),
        ];
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return [entry(`${relPath}.ts`, `${relPath}/${relPath}.ts`, 'file')];
    });

    const result = await awbScanWorkspaceResourcesWithDeps('awb://demo', 2000, undefined, {
      listDir,
    });
    expect(result.items.some((i) => i.relPath === 'a/a.ts')).toBe(true);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('cap 0 returns empty without listDir (empty-@ fast path)', async () => {
    const listDir = vi.fn(async () => {
      throw new Error('should not list');
    });
    const result = await awbScanWorkspaceResourcesWithDeps('awb://demo', 0, undefined, {
      listDir,
    });
    expect(result).toEqual({ items: [], truncated: true });
    expect(listDir).not.toHaveBeenCalled();
  });
});

/** SSH `@` scan reuses this wrapper with `ssh_fs_tree` as the tree source. */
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
