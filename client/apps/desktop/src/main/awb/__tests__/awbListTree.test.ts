import { describe, expect, it, vi } from 'vitest';

import { awbListTreeWithContext, type BoundAwbFsContext } from '../fsBridge.js';

function context(rpc: BoundAwbFsContext['client']['rpc']): BoundAwbFsContext {
  return {
    credentials: {
      user: 'u',
      operator: 'op',
      displayName: 'Op',
      controlAccessToken: 'c',
      controlExpiresAt: Date.now() + 60_000,
      nodeId: 'node_a',
      nodeUrl: 'http://127.0.0.1:8789',
      nodeAccessToken: 'n',
      nodeExpiresAt: Date.now() + 60_000,
    },
    endpointId: 'awb:test',
    generation: 0,
    client: { rpc } as BoundAwbFsContext['client'],
  };
}

describe('awbListTreeWithContext', () => {
  it('maps one fs_tree RPC into DirEntry snapshots with unix-second mtime', async () => {
    const rpc = vi.fn(async () => ({
      items: [
        { type: 'dir', name: 'src', relPath: 'src', size: 0, mtime: 1_700_000_000 },
        { type: 'file', name: 'README.md', relPath: 'README.md', size: 12, mtime: 1_700_000_001 },
        { type: 'file', name: 'index.ts', relPath: 'src/index.ts', size: 4, mtime: 1_700_000_002 },
      ],
    }));

    const entries = await awbListTreeWithContext(context(rpc), 'awb://demo');

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('fs_tree', { workspace: 'demo', path: '' });
    expect(entries).toEqual([
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1_700_000_000_000 },
      { name: 'index.ts', relPath: 'src/index.ts', type: 'file', size: 4, mtimeMs: 1_700_000_002_000 },
      { name: 'README.md', relPath: 'README.md', type: 'file', size: 12, mtimeMs: 1_700_000_001_000 },
    ]);
  });

  it('prefixes worktree path on the RPC and strips it from returned relPaths', async () => {
    const rpc = vi.fn(async () => ({
      items: [
        {
          type: 'file',
          name: 'main.ts',
          relPath: '.cindy-worktrees/pensive-lederberg/src/main.ts',
          size: 8,
          mtime: 1_700_000_010,
        },
      ],
    }));

    const entries = await awbListTreeWithContext(
      context(rpc),
      'awb://ws/.cindy-worktrees/pensive-lederberg',
    );

    expect(rpc).toHaveBeenCalledWith('fs_tree', {
      workspace: 'ws',
      path: '.cindy-worktrees/pensive-lederberg',
    });
    expect(entries).toEqual([
      {
        name: 'main.ts',
        relPath: 'src/main.ts',
        type: 'file',
        size: 8,
        mtimeMs: 1_700_000_010_000,
      },
    ]);
  });
});
