/**
 * File-tree git decorations: kind roll-up, ghost deleted rows, changes-only filter.
 */

import type { DirEntry } from '../hooks/useFileTree';
import { parentRelPath } from './fileMutationPaths';

export const GIT_DECORATION_KINDS = [
  'untracked',
  'added',
  'modified',
  'deleted',
  'renamed',
] as const;

export type GitDecorationKind = (typeof GIT_DECORATION_KINDS)[number];

export const GIT_KIND_PRIORITY: Record<GitDecorationKind, number> = {
  untracked: 5,
  added: 4,
  deleted: 3,
  renamed: 2,
  modified: 1,
};

export const GIT_KIND_LETTER: Record<GitDecorationKind, string> = {
  untracked: 'U',
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
};

export const GIT_KIND_CLASS: Record<GitDecorationKind, string> = {
  untracked: 'text-[var(--git-untracked)]',
  added: 'text-[var(--git-added)]',
  modified: 'text-[var(--git-modified)]',
  renamed: 'text-[var(--git-renamed)]',
  deleted: 'text-[var(--git-deleted)]',
};

// 字母徽章:ZCode 用 text-git-*/70(70% 透明)。
export const GIT_KIND_LETTER_CLASS: Record<GitDecorationKind, string> = {
  untracked: 'text-[var(--git-untracked)] opacity-70',
  added: 'text-[var(--git-added)] opacity-70',
  modified: 'text-[var(--git-modified)] opacity-70',
  renamed: 'text-[var(--git-renamed)] opacity-70',
  deleted: 'text-[var(--git-deleted)] opacity-70',
};

// 文件夹子项变更圆点:ZCode 用 bg-git-*/60(60% 透明)。
export const GIT_KIND_DOT_CLASS: Record<GitDecorationKind, string> = {
  untracked: 'bg-[var(--git-untracked)]',
  added: 'bg-[var(--git-added)]',
  modified: 'bg-[var(--git-modified)]',
  renamed: 'bg-[var(--git-renamed)]',
  deleted: 'bg-[var(--git-deleted)]',
};

export const GIT_KIND_I18N: Record<GitDecorationKind, string> = {
  untracked: 'ccAgent.workdirBrowse.gitStatus.untracked',
  added: 'ccAgent.workdirBrowse.gitStatus.added',
  modified: 'ccAgent.workdirBrowse.gitStatus.modified',
  deleted: 'ccAgent.workdirBrowse.gitStatus.deleted',
  renamed: 'ccAgent.workdirBrowse.gitStatus.renamed',
};

export function pickGitKind(left: GitDecorationKind, right: GitDecorationKind): GitDecorationKind {
  return GIT_KIND_PRIORITY[left] >= GIT_KIND_PRIORITY[right] ? left : right;
}

export function basenameRel(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash < 0 ? relPath : relPath.slice(slash + 1);
}

export function rollupFolderKinds(
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
): Map<string, GitDecorationKind> {
  const folder = new Map<string, GitDecorationKind>();
  for (const [path, kind] of statusByPath) {
    let cursor = parentRelPath(path);
    for (;;) {
      const prev = folder.get(cursor);
      folder.set(cursor, prev ? pickGitKind(prev, kind) : kind);
      if (cursor === '') break;
      cursor = parentRelPath(cursor);
    }
  }
  return folder;
}

function pathHasDirtyChild(
  relPath: string,
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
): boolean {
  const prefix = `${relPath}/`;
  for (const path of statusByPath.keys()) {
    if (path.startsWith(prefix)) return true;
  }
  return false;
}

export function mergeGhostEntries(
  parentRel: string,
  listed: readonly DirEntry[],
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
): DirEntry[] {
  if (statusByPath.size === 0) return listed.slice();
  const listedSet = new Set(listed.map((entry) => entry.relPath));
  const extra: DirEntry[] = [];
  for (const [path, kind] of statusByPath) {
    if (parentRelPath(path) !== parentRel) continue;
    if (listedSet.has(path)) continue;
    const isDir = kind === 'untracked' && pathHasDirtyChild(path, statusByPath);
    extra.push({
      name: basenameRel(path) || path,
      relPath: path,
      type: isDir ? 'directory' : 'file',
      size: 0,
      mtimeMs: 0,
    });
  }
  if (extra.length === 0) return listed.slice();
  const merged = listed.concat(extra);
  merged.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
  return merged;
}

export function shouldShowInChangesOnly(
  relPath: string,
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
  folderKinds: ReadonlyMap<string, GitDecorationKind>,
): boolean {
  return statusByPath.has(relPath) || folderKinds.has(relPath);
}

export function statusMapFromFiles(
  files: ReadonlyArray<{ path: string; kind: GitDecorationKind }>,
): Map<string, GitDecorationKind> {
  const map = new Map<string, GitDecorationKind>();
  for (const file of files) {
    const path = file.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!path) continue;
    const prev = map.get(path);
    map.set(path, prev ? pickGitKind(prev, file.kind) : file.kind);
  }
  synthesizeUntrackedFolders(map);
  return map;
}

/** Untracked files under an otherwise-clean folder → folder itself is U. */
export function synthesizeUntrackedFolders(statusByPath: Map<string, GitDecorationKind>): void {
  const dirtyFolders = new Set<string>();
  const mixedFolders = new Set<string>();
  for (const [path, kind] of statusByPath) {
    let cursor = parentRelPath(path);
    for (;;) {
      dirtyFolders.add(cursor);
      if (kind !== 'untracked') mixedFolders.add(cursor);
      if (cursor === '') break;
      cursor = parentRelPath(cursor);
    }
  }
  for (const folder of dirtyFolders) {
    if (!folder || statusByPath.has(folder) || mixedFolders.has(folder)) continue;
    statusByPath.set(folder, 'untracked');
  }
}
