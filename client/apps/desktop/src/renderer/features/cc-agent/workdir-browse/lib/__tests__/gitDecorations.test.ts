import { describe, expect, it } from 'vitest';

import {
  mergeGhostEntries,
  rollupFolderKinds,
  shouldShowInChangesOnly,
  statusMapFromFiles,
} from '../gitDecorations';
import type { DirEntry } from '../../hooks/useFileTree';

function file(relPath: string): DirEntry {
  const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  return { name, relPath, type: 'file', size: 1, mtimeMs: 1 };
}

function dir(relPath: string): DirEntry {
  const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  return { name, relPath, type: 'directory', size: 0, mtimeMs: 1 };
}

describe('gitDecorations', () => {
  it('synthesizes untracked folders from nested untracked files', () => {
    const map = statusMapFromFiles([
      { path: 'desktop-deploy-test/x.py', kind: 'untracked' },
      { path: 'README.md', kind: 'modified' },
    ]);
    expect(map.get('desktop-deploy-test')).toBe('untracked');
    expect(map.get('README.md')).toBe('modified');
    expect(map.has('')).toBe(false);
  });

  it('does not mark a folder untracked when a descendant is modified', () => {
    const map = statusMapFromFiles([
      { path: 'src/a.ts', kind: 'untracked' },
      { path: 'src/b.ts', kind: 'modified' },
    ]);
    expect(map.has('src')).toBe(false);
    const folders = rollupFolderKinds(map);
    expect(folders.get('src')).toBe('untracked');
  });

  it('injects deleted files missing from the listing', () => {
    const listed = [file('keep.ts')];
    const status = statusMapFromFiles([{ path: 'gone.ts', kind: 'deleted' }]);
    const merged = mergeGhostEntries('', listed, status);
    expect(merged.map((e) => e.relPath).sort()).toEqual(['gone.ts', 'keep.ts']);
    expect(merged.find((e) => e.relPath === 'gone.ts')?.type).toBe('file');
  });

  it('filters to changed files and their ancestor folders', () => {
    const status = statusMapFromFiles([{ path: 'src/app.ts', kind: 'modified' }]);
    const folders = rollupFolderKinds(status);
    expect(shouldShowInChangesOnly('src', status, folders)).toBe(true);
    expect(shouldShowInChangesOnly('src/app.ts', status, folders)).toBe(true);
    expect(shouldShowInChangesOnly('docs', status, folders)).toBe(false);
    expect(shouldShowInChangesOnly('src/other.ts', status, folders)).toBe(false);
  });

  it('keeps untracked folders in the listing when filtering changes', () => {
    const listed = [dir('desktop-deploy-test'), file('README.md'), file('AGENTS.md')];
    const status = statusMapFromFiles([{ path: 'desktop-deploy-test/x.py', kind: 'untracked' }]);
    const folders = rollupFolderKinds(status);
    const merged = mergeGhostEntries('', listed, status).filter((entry) =>
      shouldShowInChangesOnly(entry.relPath, status, folders),
    );
    expect(merged.map((e) => e.relPath)).toEqual(['desktop-deploy-test']);
  });
});
