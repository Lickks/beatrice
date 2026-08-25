import { describe, expect, it } from 'vitest';

import {
  inheritUntrackedKind,
  mergeGhostEntries,
  resolveRowGitKind,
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
  it('does not synthesize a tracked parent folder as untracked', () => {
    const map = statusMapFromFiles([
      { path: 'docs/开发手册-本地启动.md', kind: 'untracked' },
      { path: 'README.md', kind: 'modified' },
    ]);
    expect(map.has('docs')).toBe(false);
    expect(map.get('README.md')).toBe('modified');
    expect(inheritUntrackedKind('docs/开发手册-本地启动.md', map)).toBe('untracked');
    const folders = rollupFolderKinds(map);
    expect(folders.get('docs')).toBe('untracked');
  });

  it('inherits U onto children of an untracked folder', () => {
    const map = statusMapFromFiles([{ path: 'desktop-deploy-test', kind: 'untracked' }]);
    expect(map.get('desktop-deploy-test')).toBe('untracked');
    expect(inheritUntrackedKind('desktop-deploy-test/x.py', map)).toBe('untracked');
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

  it('prefers porcelain over ignored, ignored over inherited U', () => {
    const status = statusMapFromFiles([
      { path: 'scratch', kind: 'untracked' },
      { path: 'tracked.log', kind: 'modified' },
    ]);
    const ignored = new Set(['build', 'scratch/tmp.log', 'tracked.log']);
    expect(resolveRowGitKind('tracked.log', status, ignored)).toBe('modified');
    expect(resolveRowGitKind('build', status, ignored)).toBe('ignored');
    expect(resolveRowGitKind('scratch/tmp.log', status, ignored)).toBe('ignored');
    expect(resolveRowGitKind('scratch/keep.py', status, ignored)).toBe('untracked');
    expect(shouldShowInChangesOnly('build', status, rollupFolderKinds(status))).toBe(false);
  });
});
