/**
 * AWB SSH directory-browser helpers.
 *
 * Settings can list remote dirs through `ssh_fs_list` (node helper) and turn
 * the current directory into a sidebar project. Path joining stays POSIX: AWB
 * SSH remotes are Linux/macOS hosts, never Windows.
 */

import { posixJoin, posixParent } from '@/components/new-chat/remoteBrowseAdapters';

export interface AwbSshBrowseEntry {
  name: string;
  kind: 'dir' | 'symlink';
  childPath: string;
}

export interface AwbSshListResult {
  path: string;
  entries: Array<{ name?: unknown; type?: unknown }>;
}

export function isHiddenName(name: string): boolean {
  return name.startsWith('.') && name !== '.' && name !== '..';
}

export function normalizeProjectDir(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

export { sshProjectBasename as defaultProjectName, sshProjectDisplayName as displayProjectName } from '../../../shared/awbProfile';

export function alreadyAdded(existing: readonly string[], path: string): boolean {
  const target = normalizeProjectDir(path);
  if (!target) return false;
  return existing.some((dir) => normalizeProjectDir(dir) === target);
}

export function parentOf(path: string): string | null {
  const current = normalizeProjectDir(path) || '/';
  if (current === '/') return null;
  const parent = posixParent(current);
  if (!parent || parent === current) return null;
  return parent;
}

export function filterBrowsableEntries(
  entries: ReadonlyArray<{ name?: unknown; type?: unknown }>,
  resolvedPath: string,
  showHidden: boolean,
): AwbSshBrowseEntry[] {
  const out: AwbSshBrowseEntry[] = [];
  for (const entry of entries) {
    const name = String(entry?.name ?? '').trim();
    if (!name || name === '.' || name === '..') continue;
    if (entry?.type !== 'dir' && entry?.type !== 'link') continue;
    if (!showHidden && isHiddenName(name)) continue;
    out.push({
      name,
      kind: entry.type === 'link' ? 'symlink' : 'dir',
      childPath: posixJoin(resolvedPath, name),
    });
  }
  return out;
}

export function parseSshListResult(raw: unknown, fallbackPath: string): AwbSshListResult {
  const rec = raw && typeof raw === 'object' ? (raw as { path?: unknown; entries?: unknown }) : {};
  return {
    path: String(rec.path ?? fallbackPath),
    entries: Array.isArray(rec.entries) ? (rec.entries as AwbSshListResult['entries']) : [],
  };
}
