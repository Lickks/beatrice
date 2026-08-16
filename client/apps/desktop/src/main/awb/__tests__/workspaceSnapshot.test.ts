import { describe, expect, it } from 'vitest';

import {
  buildAwbWorkspaceUnifiedDiff,
  captureAwbWorkspaceSnapshotWithDeps,
  type AwbWorkspaceSnapshot,
} from '../workspaceSnapshot.js';
import type { AwbDirEntry } from '../fsBridge.js';

function snapshot(files: Record<string, string>): AwbWorkspaceSnapshot {
  const completeDirectoryEntries = new Map<string, Set<string>>();
  for (const relPath of Object.keys(files)) {
    const parts = relPath.split('/');
    for (let index = 0; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('/');
      const child = parts.slice(0, index + 1).join('/');
      const entries = completeDirectoryEntries.get(parent) ?? new Set<string>();
      entries.add(child);
      completeDirectoryEntries.set(parent, entries);
    }
  }
  if (!completeDirectoryEntries.has('')) completeDirectoryEntries.set('', new Set());
  return {
    files: new Map(Object.entries(files).map(([path, text]) => [path, { text }])),
    completeDirectoryEntries,
    incompleteReasons: new Set(),
    capturedBytes: Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
  };
}

describe('AWB workspace snapshots', () => {
  it('captures bounded text files while excluding sensitive and ignored paths', async () => {
    const tree = new Map<string, AwbDirEntry[]>([
      ['', [
        { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 0 },
        { name: '.env', relPath: '.env', type: 'file', size: 12, mtimeMs: 0 },
        { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 0 },
      ]],
      ['src', [
        { name: 'app.ts', relPath: 'src/app.ts', type: 'file', size: 7, mtimeMs: 0 },
      ]],
    ]);
    const result = await captureAwbWorkspaceSnapshotWithDeps('awb://demo', {
      ensureWorkspaceNamed: async () => undefined,
      listDir: async (_workdir, relPath = '') => tree.get(relPath) ?? [],
      readFile: async (_workdir, relPath) => ({ content: relPath === 'src/app.ts' ? 'before\n' : 'secret', size: 7 }),
    });

    expect([...result.files.keys()]).toEqual(['src/app.ts']);
    expect(result.incompleteReasons).toContain('sensitive-file');
  });

  it('builds a real unified diff for added, modified, and deleted files', () => {
    const result = buildAwbWorkspaceUnifiedDiff(
      snapshot({ 'src/edit.ts': 'old\n', 'src/delete.ts': 'gone\n' }),
      snapshot({ 'src/edit.ts': 'new\n', 'src/add.ts': 'added\n' }),
    );

    expect(result.unifiedDiff).toContain('diff --git a/src/add.ts b/src/add.ts');
    expect(result.unifiedDiff).toContain('new file mode 100644');
    expect(result.unifiedDiff).toContain('diff --git a/src/delete.ts b/src/delete.ts');
    expect(result.unifiedDiff).toContain('deleted file mode 100644');
    expect(result.unifiedDiff).toContain('-old');
    expect(result.unifiedDiff).toContain('+new');
  });

  it.each(['list', 'read', 'cap'] as const)(
    'never turns an incomplete after %s into a false deletion',
    async (failure) => {
      const entries: AwbDirEntry[] = [
        { name: 'keep.txt', relPath: 'keep.txt', type: 'file', size: 4, mtimeMs: 0 },
      ];
      const before = await captureAwbWorkspaceSnapshotWithDeps('awb://demo', {
        ensureWorkspaceNamed: async () => undefined,
        listDir: async () => entries,
        readFile: async () => ({ content: 'old\n', size: 4 }),
      });
      const after = await captureAwbWorkspaceSnapshotWithDeps('awb://demo', {
        ensureWorkspaceNamed: async () => undefined,
        listDir: async () => {
          if (failure === 'list') throw new Error('list failed');
          return failure === 'cap'
            ? [{ ...entries[0]!, size: 11 * 1024 * 1024 }]
            : entries;
        },
        readFile: async () => {
          throw new Error('read failed');
        },
      });

      const result = buildAwbWorkspaceUnifiedDiff(before, after);
      expect(result.unifiedDiff).not.toContain('deleted file mode');
      expect(result.unifiedDiff).not.toContain('diff --git a/keep.txt b/keep.txt');
      expect(result.incompleteReasons.length).toBeGreaterThan(0);
    },
  );

  it('still emits a deletion when the after listing proves the path absent', () => {
    const result = buildAwbWorkspaceUnifiedDiff(
      snapshot({ 'src/deleted.ts': 'gone\n' }),
      snapshot({}),
    );

    expect(result.unifiedDiff).toContain('deleted file mode 100644');
  });
});
